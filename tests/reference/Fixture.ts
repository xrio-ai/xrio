// SPDX-License-Identifier: AGPL-3.0-only
import { Duration, Effect, Schedule, Schema } from "effect"
import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import type { Duplex } from "node:stream"
import { installableIcon, installableManifest } from "../Installable.ts"
import { type Ends, endsOf, key, ownedHere } from "./Connection.ts"
import { detectorFiles, type DetectorName, detectorPaths } from "./Detectors.ts"
import * as Probe from "./Probe.ts"
import { ReferenceSetupError } from "./Setup.ts"
import type { ClientHello, Http2Start } from "./Tls.ts"
import { type Evidence, serveTls } from "./TlsServer.ts"
import { serveProxy } from "./UpstreamProxy.ts"

/**
 * Who made a connection: a browser, the harness's own process, as the Relay
 * does, or the upstream proxy, which runs in that process too.
 */
export type From = "browser" | "harness" | "proxy"

/** A request the fixture received: its method, target and raw headers, in order, normalized. */
export interface RecordedRequest {
  readonly method: string
  /** Its host, `site`, `cross-site` or `fresh-site`, then its path. */
  readonly target: string
  readonly headers: ReadonlyArray<readonly [name: string, value: string]>
  /** Who made its connection. */
  readonly from: From
}

/** A request as the upstream proxy received it, without the credentials it carried, which it records apart. */
export interface ProxiedRequest extends RecordedRequest {
  /** Whether it carried Proxy-Authorization, which the Relay adds for its Proxy Source and a browser sends unasked for none. */
  readonly credentials: boolean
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

/**
 * What a request to the upstream proxy names: its host and port, its path and
 * its run, for plain HTTP's absolute URL. CONNECT names only an authority,
 * which a URL parser would take for a scheme, and no run.
 */
export const proxyTarget = (method: string, target: string) => {
  const url = method === "CONNECT" ? null : URL.parse(target)
  return url === null
    ? { host: target, path: undefined, run: undefined }
    : { host: url.host, path: url.pathname, run: url.searchParams.get("run") ?? undefined }
}

/** The value of an HTTP/2 pseudo-header, such as `:path`, in a request's raw headers. */
const pseudo = (raw: ReadonlyArray<string>, name: string) => raw[raw.indexOf(name) + 1] ?? ""

/** What a run's TLS connections showed: each ClientHello and each HTTP/2 connection's first frames, with their routes. */
export interface Network {
  readonly hellos: ReadonlyArray<{
    readonly hello: ClientHello | { readonly error: string }
    readonly from: From
    /** The raw records and wire order, for a reader of the report; never compared. */
    readonly evidence: Evidence
  }>
  readonly http2: ReadonlyArray<{ readonly start: Http2Start | { readonly error: string }; readonly from: From }>
  /** Connections the browser closed before sending anything over TLS, with when: evidence, never compared. */
  readonly abandoned: ReadonlyArray<string>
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
  geometry: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  values: Schema.Struct({
    fonts: Schema.Record(Schema.String, Schema.Unknown),
    elementFonts: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    graphics: Schema.Record(Schema.String, Schema.Unknown),
    accentColor: Schema.NullOr(Schema.String),
    render: Schema.Struct({ canvas: Schema.String, webgl: Schema.NullOr(Schema.String) }),
    media: Schema.Record(Schema.String, Schema.Unknown),
    userMedia: Schema.NullOr(Schema.Struct({ audio: Schema.String, video: Schema.String })),
    onDeviceModel: Schema.NullOr(Schema.Record(
      Schema.String,
      Schema.NullOr(Schema.Struct({ availability: Schema.String, create: Schema.String }))
    )),
    keySystems: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    sound: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    permissions: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    notification: Schema.NullOr(Schema.String),
    features: Schema.NullOr(Schema.Record(Schema.String, Schema.Boolean)),
    battery: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    connection: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    unload: Schema.NullOr(Schema.Boolean),
    xslt: Schema.NullOr(Schema.String),
    limits: Schema.Struct({
      array: Schema.Int,
      parentheses: Schema.Int,
      object: Schema.Int,
      functionBodies: Schema.Int,
      template: Schema.Int,
      unary: Schema.Int,
      arrayInParentheses: Schema.Int,
      regexpGroups: Schema.Int,
      structuredClone: Schema.Int
    })
  })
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
      serviceWorker: ScopeReading,
      profile: Schema.Struct({
        notification: Schema.Struct({ answer: Schema.String, when: Schema.String }),
        quota: Schema.Number,
        persisted: Schema.Boolean,
        push: Schema.String,
        cache: Schema.Record(Schema.String, Schema.Boolean),
        storage: Schema.Struct({ cacheStorage: Schema.Number, indexedDb: Schema.Number }),
        opfs: Schema.Struct({ writesWithin5ms: Schema.Boolean, readsWithin1ms: Schema.Boolean }),
        installPrompt: Schema.String
      })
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
  /** The page of the fingerprinting library `name`, for `run`. */
  readonly detectorUrl: (run: string, name: DetectorName) => string
  /** What the library `name`'s page posted for `run`, once it has. */
  readonly detector: (run: string, name: DetectorName) => Effect.Effect<unknown, ReferenceSetupError>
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
  /** The recording upstream proxy, an http: URL without credentials, which forwards to the fixtures. */
  readonly proxyUrl: string
  /** Every request the upstream proxy received for `run` to the fixtures, in order. */
  readonly proxied: (run: string) => ReadonlyArray<ProxiedRequest>
  /**
   * What the upstream proxy was asked for elsewhere during `run`, as
   * `method target`: a browser's own background requests, which a browser
   * configured with the proxy sends through it and the network namespace
   * stops. Evidence for the report, never compared: they belong to the
   * browser, not to the Session's pages.
   */
  readonly elsewhere: (run: string) => ReadonlyArray<string>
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

const files: Readonly<Record<string, readonly [type: string, body: (run: string) => string | Buffer]>> = {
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
  "/manifest.json": ["application/manifest+json", (run) => installableManifest(`/icon.png?run=${run}`)],
  "/icon.png": ["image/png", () => installableIcon],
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
) => {
  const sockets = new Set<Socket>()
  return Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, ReferenceSetupError>((resume) => {
      const started = createServer(handle)
      started.on("connection", (socket: Socket) => {
        sockets.add(socket)
        socket.once("close", () => sockets.delete(socket))
      })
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
        // Closing waits for open connections. closeAllConnections leaves out
        // those upgraded to WebSocket, as the probe page's is, and a client
        // that never closes one would hold the close forever.
        for (const socket of sockets) socket.destroy()
        started.close(() => resume(Effect.void))
      })
  )
}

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
  const detectorPosts = new Map<string, PromiseWithResolvers<string>>()
  const detectorFor = (run: string, name: string) => {
    const existing = detectorPosts.get(`${run} ${name}`)
    if (existing !== undefined) return existing
    const created = Promise.withResolvers<string>()
    detectorPosts.set(`${run} ${name}`, created)
    return created
  }
  let port = 0
  let tlsPort = 0
  // How many cacheable responses the fixture has served.
  let served = 0
  let active = "none"
  const networks = new Map<
    string,
    { hellos: Array<Network["hellos"][number]>; http2: Array<Network["http2"][number]>; abandoned: Array<string> }
  >()
  const networkOf = (run: string) => {
    const existing = networks.get(run)
    if (existing !== undefined) return existing
    const created = { hellos: [], http2: [], abandoned: [] }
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

  const proxied = new Map<string, Array<ProxiedRequest>>()
  const elsewhere = new Map<string, Array<string>>()
  const proxy = yield* serveProxy((request) => {
    const { host, path, run: named } = proxyTarget(request.method, request.target)
    const run = named ?? active
    const label = hosts().find(([name]) => name === host)?.[1]
    if (label === undefined) {
      elsewhere.set(run, [...(elsewhere.get(run) ?? []), `${request.method} ${request.target}`])
      return
    }
    const headers: Array<readonly [string, string]> = []
    let credentials = false
    for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index] ?? ""
      if (name.toLowerCase() === "proxy-authorization") {
        credentials = true
        continue
      }
      // The report's length follows the readings it carries, which the comparison has already.
      const ownLength = path === "/report" && name.toLowerCase() === "content-length"
      headers.push([
        name,
        varying.has(name.toLowerCase())
          ? "VARIES"
          : ownLength
          ? "REPORT"
          : normalize(request.rawHeaders[index + 1] ?? "", run)
      ])
    }
    const recorded = proxied.get(run) ?? []
    recorded.push({
      method: request.method,
      target: path === undefined ? label : `${label}${normalize(path, run)}`,
      headers,
      from: from(request.peer),
      credentials
    })
    proxied.set(run, recorded)
  })

  /**
   * Who made the connection `ends`, as it is open: the proxy's are in its
   * own record, and this process's others are the Relay's.
   */
  const from = (ends: Ends): From => proxy.outbound.has(key(ends)) ? "proxy" : ownedHere(ends) ? "harness" : "browser"

  /**
   * Records a request with its raw headers, in order, and who made its
   * connection, from the connection's ends. Returns its address and run.
   */
  const recordRaw = (method: string, target: string, host: string, raw: ReadonlyArray<string>, peer: Ends) => {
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
    recorded.push({ method, target: `${label}${normalize(url.pathname, run)}`, headers, from: from(peer) })
    requests.set(run, recorded)
    return { url, run }
  }
  const record = (request: IncomingMessage) =>
    recordRaw(
      request.method ?? "",
      request.url ?? "/",
      request.headers.host ?? "",
      request.rawHeaders,
      endsOf(request.socket, "server")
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
    // The fingerprinting libraries' own requests are not what the harness
    // compares, and not every pass loads them, so they are served unrecorded.
    const parsed = new URL(request.url ?? "/", "http://fixture")
    const forDetector = parsed.pathname === "/detectors" ||
      Object.values(detectorPaths).some((path) => parsed.pathname.startsWith(path))
    const { run, url } = forDetector ? { run: parsed.searchParams.get("run") ?? active, url: parsed } : record(request)
    if (request.method === "POST" && url.pathname === "/detectors") {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        detectorFor(run, url.searchParams.get("detector") ?? "").resolve(Buffer.concat(chunks).toString("utf8"))
        response.writeHead(204).end()
      })
      return
    }
    const detectorFile = detectorFiles[url.pathname]
    if (detectorFile !== undefined) {
      const [type, body] = detectorFile
      response.writeHead(200, {
        "content-type": type,
        "cache-control": "no-store",
        // fpscanner reads the Summarizer API as unavailable rather than downloading its model.
        ...(url.pathname.startsWith(detectorPaths.fpscanner) ? { "permissions-policy": "summarizer=()" } : {})
      }).end(body)
      return
    }
    if (request.method === "POST" && url.pathname === "/report") {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        reportFor(run).resolve(Buffer.concat(chunks).toString("utf8"))
        response.writeHead(204).end()
      })
      return
    }
    // A cacheable response of the size its path names, in MiB, numbered, so
    // that a page tells a second load the cache answered from one this did.
    const cacheable = /^\/cache\/(\d+)$/.exec(url.pathname)
    if (cacheable !== null) {
      served += 1
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "max-age=3600",
        "x-serial": String(served)
      }).end(Buffer.alloc(Number(cacheable[1]) * 1024 * 1024, 120))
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
  // Who made each TLS connection, as told at its ClientHello, while it was
  // open: a connection may close before its last event.
  const tlsFrom = new WeakMap<Ends, From>()
  const fromOnce = (peer: Ends) => {
    const known = tlsFrom.get(peer)
    if (known !== undefined) return known
    const found = from(peer)
    tlsFrom.set(peer, found)
    return found
  }
  // The TLS site answers each ClientHello a quarter second after it
  // arrives, as a distant server would, rather than at once over loopback.
  // A regular profile's loading predictor preconnects a second socket to the
  // origin a page is navigating to, a few milliseconds after the
  // navigation's own; at loopback speed, it raced the first connection's
  // HTTP/2 session, and opened only in some runs. With the delay it opens in
  // every run, and usually makes a full handshake of its own, since the first
  // has no session yet for it to resume. On a busy host it can start after
  // the first's handshake has ended and resume instead, which the comparison
  // allows for.
  const tls = yield* serveTls({
    hello: (hello, peer, evidence) => networkOf(active).hellos.push({ hello, from: fromOnce(peer), evidence }),
    http2Start: (start, peer) => networkOf(active).http2.push({ start, from: fromOnce(peer) }),
    abandoned: (when) => networkOf(active).abandoned.push(when),
    request: ({ peer, rawHeaders }) => {
      recordRaw(
        pseudo(rawHeaders, ":method"),
        pseudo(rawHeaders, ":path"),
        pseudo(rawHeaders, ":authority"),
        rawHeaders,
        peer
      )
    }
  }, Duration.millis(250))
  tlsPort = tls.port

  const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(ProbeReport))
  const fixture: Fixture = {
    begin: (run) => {
      active = run
    },
    url: (run) => `http://127.0.0.1:${port}/?run=${run}`,
    criticalUrl: (run) => `http://${freshAddress}:${port}/critical?run=${run}`,
    // Another origin than the probe page's, outside its service worker's scope, which navigating within would update.
    detectorUrl: (run, name) => `http://${freshAddress}:${port}${detectorPaths[name]}?run=${run}`,
    detector: (run, name) =>
      Effect.promise(() => detectorFor(run, name).promise).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(90),
          orElse: () =>
            Effect.fail(new ReferenceSetupError({ message: `The ${name} page of ${run} posted nothing in 90 seconds` }))
        }),
        Effect.map((text): unknown => {
          try {
            return JSON.parse(text)
          } catch {
            return { error: `${name} posted no JSON` }
          }
        })
      ),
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
    proxyUrl: `http://127.0.0.1:${proxy.port}`,
    proxied: (run) => proxied.get(run) ?? [],
    elsewhere: (run) => elsewhere.get(run) ?? [],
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
