// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio/driver"
import { Guard, Relay } from "@xrio/engine"
import { Duration, Effect, FileSystem, Layer, Schema, Stream } from "effect"
import { promises as dns } from "node:dns"
import { readFileSync } from "node:fs"
import { windowsSession } from "../persona/Sessions.ts"
import { start } from "../reference/Browsers.ts"
import { serveProxy } from "../reference/UpstreamProxy.ts"
import {
  addresses,
  addressesIn,
  addressLines,
  type EchoRequest,
  machineAddresses,
  serveEcho,
  serveStun
} from "./Fixtures.ts"

const screen = { width: 1920, height: 1080 }

/** The names pages use, each resolved by the exit alone, from its table. */
const names = {
  page: "page.leak.test",
  echo: "echo.leak.test",
  stun: "stun.leak.test",
  prefetch: "prefetch.leak.test",
  preconnect: "preconnect.leak.test",
  image: "image.leak.test",
  navigation: "navigation.leak.test",
  /** Another site, whose prefetch Chromium makes in an isolated network context of its own. */
  crossSitePrefetch: "prefetch.other.test"
}

/** The name the namespace's resolvers must see once, from the test itself, so the DNS check can fail. */
const controlName = "control.leak.test"

/**
 * The names the browser may resolve on the machine for now, each with its
 * reason. Each must be seen, so the list never outlives its reasons.
 */
const allowedLookups: ReadonlyArray<{ readonly name: string; readonly reason: string }> = [{
  name: "accounts.google.com",
  reason: "The browser's own account check, which its regular profile makes outside every Session and its proxy, " +
    "until the request is removed"
}]

/** The search domains `/etc/resolv.conf` names, which the resolver appends to a name it is refused. */
const searchDomains = readFileSync("/etc/resolv.conf", "utf8").split("\n")
  .map((line) => line.trim().split(/\s+/))
  .filter(([keyword]) => keyword === "search" || keyword === "domain")
  .flatMap(([, ...domains]) => domains.map((domain) => domain.toLowerCase().replace(/\.$/, "")))

/** The allowed lookup `name` is: the allowed name itself, or it with one of the resolver's search domains. */
const allowance = (name: string | null) =>
  allowedLookups.find((allowed) =>
    name === allowed.name || searchDomains.some((domain) => name === `${allowed.name}.${domain}`)
  )

/**
 * The leak page for `session`, served by the echo server on `port`. With
 * `withNames`, it hints, prefetches and loads by name, which only the exit may
 * resolve; without, it uses addresses alone, for a route that resolves on the
 * machine.
 */
const leakPage = (port: number, session: string, withNames: boolean) => {
  const query = `session=${session}`
  const echo = [
    ...(withNames ? [`https://${names.echo}:${port}/echo?${query}&via=name`] : []),
    `https://${addresses.echo.v4}:${port}/echo?${query}&via=v4`,
    `https://[${addresses.echo.v6}]:${port}/echo?${query}&via=v6`
  ]
  const stun = [
    ...(withNames ? [`stun:${names.stun}:3478`] : []),
    `stun:${addresses.stun.v4}:3478`,
    `stun:[${addresses.stun.v6}]:3478`
  ]
  const prefetch = {
    prefetch: [{
      source: "list",
      urls: [`/prefetched?${query}`, `https://${names.crossSitePrefetch}:${port}/prefetched-cross?${query}`]
    }]
  }
  const hints = withNames
    ? `<link rel="dns-prefetch" href="//${names.prefetch}">
<link rel="preconnect" href="https://${names.preconnect}:${port}">
<img src="https://${names.image}:${port}/image?${query}">
<script type="speculationrules">${JSON.stringify(prefetch)}</script>`
    : ""
  return `<!doctype html>${hints}<script>
window.leaks = async () => {
  for (const url of ${JSON.stringify(echo)}) await fetch(url, { mode: "no-cors" }).catch(() => undefined)
  const peer = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(stun)} }] })
  peer.createDataChannel("leak")
  const candidates = []
  peer.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.candidate) }
  const gathered = new Promise((resolve) => peer.addEventListener("icegatheringstatechange", () => {
    if (peer.iceGatheringState === "complete") resolve()
  }))
  await peer.setLocalDescription(await peer.createOffer())
  await Promise.race([gathered, new Promise((resolve) => setTimeout(resolve, 10000))])
  // A few more seconds for STUN packets a browser might still send.
  await new Promise((resolve) => setTimeout(resolve, 3000))
  const result = { candidates, sdp: peer.localDescription.sdp, state: peer.iceGatheringState }
  peer.close()
  return result
}
</script>`
}

const WebRtcReading = Schema.Struct({
  candidates: Schema.Array(Schema.String),
  sdp: Schema.String,
  state: Schema.String
})

const Query = Schema.Struct({ name: Schema.NullOr(Schema.String) })

/** Every query the namespace's resolvers recorded, from the log `network.sh` names. */
const resolverQueries = () => {
  const log = process.env["XRIO_LEAK_DNS_LOG"]
  assert.isDefined(log, "The leak tests run in tests/leaks/network.sh, which names the DNS log")
  return readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("{"))
    .map((line) => Schema.decodeUnknownSync(Query)(JSON.parse(line)))
}

/** How a control's browser differs from the Engine's. */
interface Control {
  readonly webRtcPolicy: Browser.WebRtcPolicy
  /** Whether Chromium hides local addresses behind `.local` names, as it does by default. */
  readonly hideLocalIps: boolean
}

const asTheEngine: Control = { webRtcPolicy: "disable_non_proxied_udp", hideLocalIps: true }

/**
 * Runs the leak page in one Session of a browser started as the Engine starts
 * it, or as `control` says: through the exit as a Proxy Source, with a Windows
 * Persona, or on the Direct route. Returns what WebRTC gathered and how
 * Chromium handled the page's prefetch.
 */
const visit = Effect.fn("Leaks.visit")(
  function*(
    session: string,
    route: "ProxySource" | "Direct",
    echo: { readonly port: number; readonly pin: string },
    proxyPort: number,
    control: Control = asTheEngine
  ) {
    const executablePath = process.env["XRIO_BROWSER_PATH"]
    assert.isDefined(executablePath, "XRIO_BROWSER_PATH names the build of Xrio Browser to test")
    const options: Browser.LaunchOptions = {
      executablePath,
      headless: true,
      screen,
      webRtcPolicy: control.webRtcPolicy,
      environment: Browser.environmentFrom(process.env)
    }
    // The Engine's switches and request settings, the switch that trusts the
    // echo server's certificate and no other, and for a control that shows
    // local addresses, Chromium's hiding of them turned off.
    const settings: Browser.RequestSettings = control.hideLocalIps ? Browser.requestSettings : {
      ...Browser.requestSettings,
      disabledFeatures: [...Browser.requestSettings.disabledFeatures, "WebRtcHideLocalIpsWithMdns"]
    }
    const userDataDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "xrio-leaks-" })
    const { connection, version } = yield* start(
      executablePath,
      [
        `--ignore-certificate-errors-spki-list=${echo.pin}`,
        ...Browser.requestSwitches(settings),
        ...Browser.switches(options, userDataDir)
      ],
      options.environment
    )
    const relay = yield* Relay.Relay
    const { proxyServer } = yield* relay.open(
      route === "Direct"
        ? { _tag: "Direct" }
        : { _tag: "ProxySource", url: `http://user-session-${session}:secret@127.0.0.1:${proxyPort}` }
    )
    const page = yield* Page.open(
      yield* BrowserContext.make(connection, {
        proxyServer,
        ...(route === "ProxySource" ? { session: windowsSession(version) } : {})
      })
    )
    const prefetches: Array<{ readonly url: string; readonly status: string; readonly detail: string | null }> = []
    const statuses = yield* page.listen("Preload.prefetchStatusUpdated")
    yield* Stream.runForEach(
      statuses,
      (event) =>
        Effect.sync(() =>
          prefetches.push({ url: event.prefetchUrl, status: event.status, detail: event.prefetchStatus ?? null })
        )
    ).pipe(Effect.forkScoped)
    yield* page.send("Preload.enable")
    const host = route === "ProxySource" ? names.page : addresses.echo.v4
    const withNames = route === "ProxySource" ? "" : "&names=0"
    yield* Page.navigate(page, `https://${host}:${echo.port}/page?session=${session}${withNames}`, {
      maxWait: Duration.seconds(30),
      until: "load"
    })
    const evaluated = yield* page.send("Runtime.evaluate", {
      expression: "window.leaks()",
      awaitPromise: true,
      returnByValue: true
    })
    assert.isUndefined(evaluated.exceptionDetails, `${session}: the leak page failed`)
    const webRtc = yield* Schema.decodeUnknownEffect(WebRtcReading)(evaluated.result.value)
    if (route === "ProxySource") {
      // The cross-site prefetch's last word, before the page that asked for it goes.
      yield* Effect.sleep(Duration.millis(200)).pipe(
        Effect.repeat({
          until: () =>
            prefetches.some((update) => update.url.includes(names.crossSitePrefetch) && settled(update.status)),
          times: 50
        })
      )
      yield* Page.navigate(page, `https://${names.navigation}:${echo.port}/landed?session=${session}`, {
        maxWait: Duration.seconds(30),
        until: "load"
      })
    }
    return { ...webRtc, prefetches }
  },
  Effect.scoped
)

/** Whether a prefetch status is final. */
const settled = (status: string) => ["Ready", "Success", "Failure", "NotSupported"].includes(status)

const isExit = (request: EchoRequest) => request.peer === addresses.exit.v4 || request.peer === addresses.exit.v6

/** The machine's addresses among what WebRTC gathered: its candidates and its SDP's candidate and connection lines. */
const revealedBy = (gathered: { readonly candidates: ReadonlyArray<string>; readonly sdp: string }) => {
  const machine = machineAddresses()
  return addressesIn([...gathered.candidates, ...addressLines(gathered.sdp)].join("\n"))
    .filter((address) => machine.has(address))
}

/** Each name's number of queries, for a failure's message. */
const counts = (queries: ReadonlyArray<{ readonly name: string | null }>) => {
  const byName = new Map<string, number>()
  for (const { name } of queries) byName.set(name ?? "?", (byName.get(name ?? "?") ?? 0) + 1)
  return JSON.stringify([...byName])
}

layer(
  Layer.mergeAll(
    NodeServices.layer,
    Relay.layer().pipe(Layer.provide(Guard.layer({
      allow: [addresses.echo.v4, addresses.echo.v6, addresses.stun.v4, addresses.stun.v6]
    })))
  ),
  { excludeTestServices: true }
)("Leaks", (it) => {
  it.effect(
    "a Session through a Proxy Source lets nothing out but through the exit, and each control shows a leak",
    () =>
      Effect.gen(function*() {
        // The resolvers must be listening, or no query could ever show.
        yield* Effect.promise(() => new dns.Resolver().resolve4(controlName).catch(() => undefined))
        assert.isTrue(
          resolverQueries().some((query) => query.name === controlName),
          "The resolvers did not see the control query"
        )

        const echo = yield* serveEcho(leakPage)
        const stun = yield* serveStun()
        const proxy = yield* serveProxy(() => undefined, {
          names: new Map([
            ...Object.values(names).filter((name) => name !== names.stun).map((name) =>
              [name, addresses.echo.v4] as const
            ),
            [names.stun, addresses.stun.v4]
          ]),
          sourceV4: addresses.exit.v4,
          sourceV6: addresses.exit.v6
        })

        const proxied = yield* visit("proxied", "ProxySource", echo, proxy.port)
        const proxiedRequests = echo.requests.filter((request) => request.session === "proxied")
        // Every request the page makes must have arrived, or no peer check means anything.
        const arrived = new Set(
          proxiedRequests.map((request) => `${request.path}${request.via === null ? "" : ` ${request.via}`}`)
        )
        for (const expected of ["/page", "/echo name", "/echo v4", "/echo v6", "/image", "/landed"]) {
          assert.isTrue(
            arrived.has(expected),
            `The request ${expected} did not arrive: ${JSON.stringify(proxiedRequests)}`
          )
        }
        assert.isTrue(
          proxiedRequests.some((request) => request.path === "/prefetched" && request.purpose === "prefetch"),
          `Chromium did not prefetch the page's speculation rule: ${JSON.stringify(proxied.prefetches)}`
        )
        // The cross-site prefetch, which Chromium would make in an isolated network context of its own, without
        // the Session's proxy: refused, as Chromium refuses it while a proxy is configured
        // (PrefetchNotEligibleExistingProxy), and never fetched. The same-origin prefetch above is its control.
        const crossSite = proxied.prefetches.filter((update) => update.url.includes(names.crossSitePrefetch))
        yield* Effect.logInfo(`The cross-site prefetch: ${JSON.stringify(crossSite)}`)
        assert.deepInclude(
          crossSite.at(-1),
          { status: "Failure", detail: "PrefetchNotEligibleExistingProxy" },
          `The cross-site prefetch was not refused for the Session's proxy: ${JSON.stringify(crossSite)}`
        )
        assert.isFalse(
          proxiedRequests.some((request) => request.path === "/prefetched-cross"),
          "The refused cross-site prefetch arrived"
        )
        assert.deepStrictEqual(
          proxiedRequests.filter((request) => !isExit(request)),
          [],
          "A request came from outside the exit"
        )
        assert.deepStrictEqual(stun, { v4: 0, v6: 0 }, "WebRTC sent STUN packets outside the proxy")
        assert.strictEqual(proxied.state, "complete", "ICE gathering did not complete")
        assert.deepStrictEqual(revealedBy(proxied), [], "WebRTC revealed the machine's addresses")
        const during = resolverQueries().filter((query) => query.name !== controlName)
        assert.deepStrictEqual(
          during.filter((query) => allowance(query.name) === undefined),
          [],
          `Resolved on the machine: ${counts(during)}`
        )
        for (const allowed of allowedLookups) {
          assert.isTrue(
            during.some((query) => allowance(query.name) === allowed),
            `The allowed lookup of ${allowed.name} no longer happens: remove it from the list`
          )
        }

        // Controls: each check fails where something does leak.
        yield* visit("direct", "Direct", echo, proxy.port)
        const direct = echo.requests.filter((request) => request.session === "direct" && request.path === "/echo")
        assert.lengthOf(direct, 2)
        assert.isTrue(direct.every((request) => !isExit(request)), "The Direct control's requests came from the exit")
        const unprotected = yield* visit("unprotected", "Direct", echo, proxy.port, {
          webRtcPolicy: "default",
          hideLocalIps: false
        })
        assert.isAbove(stun.v4, 0, "The control without the WebRTC policy sent no IPv4 STUN packet")
        assert.isAbove(stun.v6, 0, "The control without the WebRTC policy sent no IPv6 STUN packet")
        assert.isNotEmpty(revealedBy(unprotected), `The control that shows local addresses revealed none`)
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )
})
