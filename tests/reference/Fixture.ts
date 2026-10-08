// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Schedule, Schema } from "effect"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Duplex } from "node:stream"
import * as Probe from "./Probe.ts"
import { ReferenceSetupError } from "./Setup.ts"
import type { ClientHello, Http2Start } from "./Tls.ts"
import { type Evidence, serveTls } from "./TlsServer.ts"

/** A request the fixture received: its method, target and raw headers, in order, normalized. */
export interface RecordedRequest {
  readonly method: string
  /** Its host, `site`, `cross-site` or `fresh-site`, then its path. */
  readonly target: string
  readonly headers: ReadonlyArray<readonly [name: string, value: string]>
  /** Whether the harness's own process made the connection, as the Relay does, rather than a browser. */
  readonly relayed: boolean
}

/**
 * Whether the loopback TCP connection whose local port is `port` belongs to
 * this process: the Relay's, which runs here, rather than a browser's. Linux
 * keeps each socket's local port in `/proc/net/tcp` and its owner's open
 * sockets in `/proc/<pid>/fd`.
 */
const ownedHere = (port: number): boolean => {
  const hex = `:${port.toString(16).toUpperCase().padStart(4, "0")}`
  const inodes = new Set<string>()
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/)
      if (fields[1]?.endsWith(hex) === true && fields[9] !== undefined) inodes.add(fields[9])
    }
  }
  return readdirSync("/proc/self/fd").some((fd) => {
    try {
      const target = readlinkSync(`/proc/self/fd/${fd}`)
      return target.startsWith("socket:[") && inodes.has(target.slice(8, -1))
    } catch {
      // The descriptor closed while this read the others.
      return false
    }
  })
}

/** What every run's pages request, at least once each. */
const expectedTargets = [
  "site/",
  "site/style.css",
  "site/script.js",
  "site/image.svg",
  "site/font.woff2",
  "site/frame",
  "site/worker.js",
  "site/shared.js",
  "site/sw.js",
  "site/fetch",
  "site/xhr",
  "site/socket",
  "site/report",
  "cross-site/frame",
  "cross-site/style.css",
  "cross-site/script.js",
  "cross-site/image.svg",
  "cross-site/font.woff2",
  "cross-site/fetch",
  "cross-site/xhr",
  "fresh-site/critical",
  "tls-site/tls"
]

/** The value of an HTTP/2 pseudo-header, such as `:path`, in a request's raw headers. */
const pseudo = (raw: ReadonlyArray<string>, name: string) => raw[raw.indexOf(name) + 1] ?? ""

/** What a run's TLS connections showed: each ClientHello and each HTTP/2 connection's first frames, with their routes. */
export interface Network {
  readonly hellos: ReadonlyArray<{
    readonly hello: ClientHello | { readonly error: string }
    readonly relayed: boolean
    /** The raw records and wire order, for a reader of the report; never compared. */
    readonly evidence: Evidence
  }>
  readonly http2: ReadonlyArray<{ readonly start: Http2Start | { readonly error: string }; readonly relayed: boolean }>
}

/** What one scope of a probe page read: each section the probe reads, all present. */
const ScopeReading = Schema.Struct({
  identity: Schema.Record(Schema.String, Schema.Unknown),
  surface: Schema.Struct({
    global: Schema.Array(Schema.String),
    prototypes: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    chrome: Schema.NullOr(Schema.Array(Schema.String))
  }),
  locale: Schema.Record(Schema.String, Schema.Unknown),
  native: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  stack: Schema.NullOr(Schema.Array(Schema.String)),
  geometry: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))
})

/** What a probe page reports: every scope's reading, or the error that stopped it. */
const ProbeReport = Schema.Union([
  Schema.Struct({
    results: Schema.Struct({
      main: ScopeReading,
      sameSiteFrame: ScopeReading,
      crossSiteFrame: ScopeReading,
      dedicatedWorker: ScopeReading,
      sharedWorker: ScopeReading,
      serviceWorker: ScopeReading
    })
  }),
  Schema.Struct({ error: Schema.String })
])
type ProbeReport = typeof ProbeReport.Type

/** The probe site, serving each run's pages and keeping what they report. */
export interface Fixture {
  /**
   * Starts a run: a request that names no run, such as the favicon a browser
   * asks for itself, belongs to the run started last. Runs follow each other.
   */
  readonly begin: (run: string) => void
  /** The probe page of the run `run`, on 127.0.0.1. */
  readonly url: (run: string) => string
  /**
   * A page whose response asks for critical client hints, on 127.0.0.2, an
   * origin no other page has asked them for, so the browser retries it.
   */
  readonly criticalUrl: (run: string) => string
  /** What the probe page of `run` reported, all its scopes' readings. */
  readonly report: (run: string) => Effect.Effect<ProbeReport, ReferenceSetupError>
  /** Waits until `run` has made `count` requests to `target`. */
  readonly awaitRequests: (run: string, target: string, count: number) => Effect.Effect<void, ReferenceSetupError>
  /**
   * Waits until `run` has made no request for half a second, so that one a
   * browser makes on its own a moment later, such as a favicon, is counted.
   */
  readonly settle: (run: string) => Effect.Effect<void, ReferenceSetupError>
  /** Every request a run made, in the order received. */
  readonly requests: (run: string) => ReadonlyArray<RecordedRequest>
  /** The requests every run's pages make that `run` has not made. */
  readonly missing: (run: string) => ReadonlyArray<string>
  /** A page on the HTTPS fixture, at localhost, served over HTTP/2. */
  readonly tlsUrl: (run: string) => string
  /** The base64 SHA-256 of the HTTPS fixture's public key, which browsers trust it by. */
  readonly spkiPin: string
  /** What `run`'s TLS connections showed, as captured so far. */
  readonly network: (run: string) => Network
  /** Waits until every TLS connection has closed, so that none can still add to a capture. */
  readonly awaitClosed: Effect.Effect<void, ReferenceSetupError>
}

// The client hints the probe page asks for, low and high entropy alike.
const acceptClientHints = [
  "Sec-CH-UA-Arch",
  "Sec-CH-UA-Bitness",
  "Sec-CH-UA-Form-Factors",
  "Sec-CH-UA-Full-Version",
  "Sec-CH-UA-Full-Version-List",
  "Sec-CH-UA-Model",
  "Sec-CH-UA-Platform-Version",
  "Sec-CH-UA-WoW64",
  "Sec-CH-Device-Memory",
  "Device-Memory",
  "Sec-CH-DPR",
  "DPR",
  "Sec-CH-Viewport-Width",
  "Sec-CH-Viewport-Height",
  "Viewport-Width",
  "Sec-CH-Width",
  "Sec-CH-Prefers-Color-Scheme",
  "Sec-CH-Prefers-Reduced-Motion",
  "Sec-CH-Prefers-Reduced-Transparency",
  "ECT",
  "RTT",
  "Downlink",
  "Save-Data"
].join(", ")

// Values that differ from run to run: the network estimates, and a
// WebSocket handshake's random key.
const varying = new Set(["ect", "rtt", "downlink", "sec-websocket-key"])

const files: Readonly<Record<string, readonly [type: string, body: (run: string) => string]>> = {
  "/": ["text/html", Probe.page],
  "/frame": ["text/html", Probe.frame],
  "/critical": ["text/html", () => Probe.critical],
  "/worker.js": ["text/javascript", () => Probe.dedicatedWorker],
  "/shared.js": ["text/javascript", () => Probe.sharedWorker],
  "/sw.js": ["text/javascript", () => Probe.serviceWorker],
  "/script.js": ["text/javascript", () => ""],
  "/style.css": [
    "text/css",
    (run) =>
      `@font-face { font-family: Probe; src: url("/font.woff2?run=${run}") } p { font-family: Probe, sans-serif }`
  ],
  "/font.woff2": ["font/woff2", () => ""],
  "/image.svg": ["image/svg+xml", () => `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`],
  "/fetch": ["text/plain", () => ""],
  "/xhr": ["text/plain", () => ""]
}

// The fresh origin, an address of loopback that Linux answers on as on 127.0.0.1.
const freshAddress = "127.0.0.2"

/**
 * Listens with `handle`, and `upgrade` for WebSocket handshakes, on `address`,
 * on `port` or a free one, until the scope closes.
 */
const listen = (
  handle: (request: IncomingMessage, response: ServerResponse) => void,
  upgrade: (request: IncomingMessage, socket: Duplex) => void,
  address: string,
  port = 0
) =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, ReferenceSetupError>((resume) => {
      const started = createServer(handle)
      started.on("upgrade", upgrade)
      started.once(
        "error",
        (error) =>
          resume(Effect.fail(new ReferenceSetupError({ message: `The probe site on ${address}: ${error.message}` })))
      )
      started.listen(port, address, () => resume(Effect.succeed(started)))
    }),
    (started) =>
      Effect.callback<void>((resume) => {
        started.closeAllConnections()
        started.close(() => resume(Effect.void))
      })
  )

/**
 * Serves the probe site on a free port of 127.0.0.1 while the scope is open,
 * on localhost for the cross-site frame, and on 127.0.0.2 for the
 * critical-hints page.
 */
export const serve = Effect.fn("Fixture.serve")(function*() {
  const requests = new Map<string, Array<RecordedRequest>>()
  const reports = new Map<string, PromiseWithResolvers<string>>()
  const reportFor = (run: string) => {
    const existing = reports.get(run)
    if (existing !== undefined) return existing
    const created = Promise.withResolvers<string>()
    reports.set(run, created)
    return created
  }
  let port = 0
  let tlsPort = 0
  let active = "none"
  const networks = new Map<
    string,
    { hellos: Array<Network["hellos"][number]>; http2: Array<Network["http2"][number]> }
  >()
  const networkOf = (run: string) => {
    const existing = networks.get(run)
    if (existing !== undefined) return existing
    const created = { hellos: [], http2: [] }
    networks.set(run, created)
    return created
  }

  const hosts = () =>
    [
      [`127.0.0.1:${port}`, "site"],
      [`localhost:${port}`, "cross-site"],
      [`${freshAddress}:${port}`, "fresh-site"],
      [`localhost:${tlsPort}`, "tls-site"]
    ] as const
  const normalize = (value: string, run: string) =>
    hosts().reduce((text, [host, label]) => text.replaceAll(host, label), value).replaceAll(`run=${run}`, "run=RUN")

  /**
   * Records a request with its raw headers, in order, and whether this
   * process made its connection, from the connection's peer port. Returns its
   * address and run.
   */
  const recordRaw = (method: string, target: string, host: string, raw: ReadonlyArray<string>, peerPort: number) => {
    const url = new URL(target, "http://fixture")
    const run = url.searchParams.get("run") ?? active
    const label = hosts().find(([name]) => name === host)?.[1] ?? "unknown"
    const headers: Array<readonly [string, string]> = []
    for (let index = 0; index + 1 < raw.length; index += 2) {
      const name = raw[index] ?? ""
      // The report's length follows the readings it carries, which the comparison has already.
      const ownLength = url.pathname === "/report" && name.toLowerCase() === "content-length"
      headers.push([
        name,
        varying.has(name.toLowerCase()) ? "VARIES" : ownLength ? "REPORT" : normalize(raw[index + 1] ?? "", run)
      ])
    }
    const recorded = requests.get(run) ?? []
    recorded.push({ method, target: `${label}${normalize(url.pathname, run)}`, headers, relayed: ownedHere(peerPort) })
    requests.set(run, recorded)
    return { url, run }
  }
  const record = (request: IncomingMessage) =>
    recordRaw(
      request.method ?? "",
      request.url ?? "/",
      request.headers.host ?? "",
      request.rawHeaders,
      request.socket.remotePort ?? 0
    )

  // Accepts the WebSocket handshake and closes the connection: only its request is of interest.
  const upgrade = (request: IncomingMessage, socket: Duplex) => {
    record(request)
    const accept = createHash("sha1").update(
      `${request.headers["sec-websocket-key"] ?? ""}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
    )
      .digest("base64")
    socket.end(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
  }

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const { run, url } = record(request)
    if (request.method === "POST" && url.pathname === "/report") {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        reportFor(run).resolve(Buffer.concat(chunks).toString("utf8"))
        response.writeHead(204).end()
      })
      return
    }
    const file = files[url.pathname]
    if (file === undefined) {
      response.writeHead(404).end()
      return
    }
    const [type, body] = file
    response.writeHead(200, {
      "content-type": type,
      "cache-control": "no-store",
      ...(url.pathname === "/" || url.pathname === "/critical" ? { "accept-ch": acceptClientHints } : {}),
      ...(url.pathname === "/critical"
        ? { "critical-ch": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version" }
        : {})
    }).end(body(run))
  }

  const server = yield* listen(handle, upgrade, "127.0.0.1")
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* new ReferenceSetupError({ message: "The probe site has no port" })
  }
  port = address.port
  yield* listen(handle, upgrade, freshAddress, port)
  const tls = yield* serveTls({
    hello: (hello, peerPort, evidence) =>
      networkOf(active).hellos.push({ hello, relayed: ownedHere(peerPort), evidence }),
    http2Start: (start, peerPort) => networkOf(active).http2.push({ start, relayed: ownedHere(peerPort) }),
    request: ({ peerPort, rawHeaders }) => {
      recordRaw(
        pseudo(rawHeaders, ":method"),
        pseudo(rawHeaders, ":path"),
        pseudo(rawHeaders, ":authority"),
        rawHeaders,
        peerPort
      )
    }
  })
  tlsPort = tls.port

  const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(ProbeReport))
  const fixture: Fixture = {
    begin: (run) => {
      active = run
    },
    url: (run) => `http://127.0.0.1:${port}/?run=${run}`,
    criticalUrl: (run) => `http://${freshAddress}:${port}/critical?run=${run}`,
    report: (run) =>
      Effect.promise(() => reportFor(run).promise).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(60),
          orElse: () =>
            Effect.fail(new ReferenceSetupError({ message: `The probe page of ${run} reported nothing in a minute` }))
        }),
        Effect.flatMap((text) =>
          decodeReport(text).pipe(
            Effect.mapError((error) =>
              new ReferenceSetupError({
                message: `The probe page of ${run} reported readings with parts missing: ${error.message}`
              })
            )
          )
        ),
        Effect.flatMap((report) =>
          "error" in report
            ? Effect.fail(new ReferenceSetupError({ message: `The probe page of ${run} failed: ${report.error}` }))
            : Effect.succeed(report)
        )
      ),
    awaitRequests: (run, target, count) =>
      Effect.sync(() => (requests.get(run) ?? []).filter((request) => request.target === target).length).pipe(
        Effect.repeat({ until: (seen) => seen >= count, schedule: Schedule.spaced("50 millis") }),
        Effect.asVoid,
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () =>
            Effect.fail(
              new ReferenceSetupError({
                message: `${run} made fewer than ${count} requests to ${target} in 30 seconds`
              })
            )
        })
      ),
    settle: (run) =>
      Effect.gen(function*() {
        let seen = -1
        while (seen !== (requests.get(run) ?? []).length) {
          seen = (requests.get(run) ?? []).length
          yield* Effect.sleep("500 millis")
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(10),
          orElse: () => Effect.fail(new ReferenceSetupError({ message: `${run} kept making requests for ten seconds` }))
        })
      ),
    requests: (run) => requests.get(run) ?? [],
    missing: (run) => {
      const seen = new Set((requests.get(run) ?? []).map((request) => request.target))
      return expectedTargets.filter((target) => !seen.has(target))
    },
    tlsUrl: (run) => `https://localhost:${tlsPort}/tls?run=${run}`,
    spkiPin: tls.pin,
    network: (run) => networkOf(run),
    awaitClosed: Effect.sync(tls.open).pipe(
      Effect.repeat({ until: (open) => open === 0, schedule: Schedule.spaced("50 millis") }),
      Effect.asVoid,
      Effect.timeoutOrElse({
        duration: Duration.seconds(10),
        orElse: () =>
          Effect.fail(
            new ReferenceSetupError({ message: "TLS connections stayed open ten seconds after their browser closed" })
          )
      })
    )
  }
  return fixture
})
