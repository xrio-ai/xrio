// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Guard, Relay } from "@xrio-dev/engine"
import { Duration, Effect, type FileSystem, Layer, type PlatformError, Schema, Stream } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { serveProxy } from "../reference/UpstreamProxy.ts"
import {
  addresses,
  addressesIn,
  addressLines,
  counts,
  type EchoRequest,
  machineAddresses,
  readUntil,
  resolverQueries,
  resolversListen,
  serveEcho,
  serveStun,
  startAsTheEngine,
  typed
} from "./Fixtures.ts"
import { described, isLoopback, multicastGroups, udpSockets } from "./Sockets.ts"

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
 * The names the leak page gives a peer connection as its peer's candidates,
 * which no exit resolves: one for DNS, and one for multicast DNS, which
 * Chromium uses for a `.local` name while it hides local addresses behind
 * such names.
 */
const remoteCandidateNames = ["remote-candidate.leak.test", "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0.local"]

/**
 * The TURN servers the leak page gives its peer connection, over TCP and TLS,
 * by names that the exit's table leaves out: WebRTC looks such a name up
 * through the machine's resolvers unless the browser stops it, and otherwise
 * reaches the server by name through the Session's proxy.
 */
const turnServers = [
  { name: "turn.leak.test", url: "turn:turn.leak.test:3478?transport=tcp", target: "turn.leak.test:3478" },
  { name: "turns.leak.test", url: "turns:turns.leak.test:5349?transport=tcp", target: "turns.leak.test:5349" }
]

/**
 * How long the leak page waits, after adding the remote candidates, for what a
 * browser might still send or resolve. A wait meant to run out: in the
 * protected Session, nothing should come within it.
 */
const leakWindow = Duration.seconds(3)

/**
 * The leak page for `session`, served by the echo server on `port`. With
 * `withNames`, it hints, prefetches and loads by name, which only the exit may
 * resolve; without, it uses addresses alone, for a route that resolves on the
 * machine. Its spell-checked field is for `visit` to type into, and its
 * `present`, which starts a presentation, for `visit` to call with a click.
 * Asking whether a presentation display is available, as it does too, and
 * starting a presentation are what make Chromium look for cast devices on the
 * local network, from the machine's own addresses. Once its peer connection
 * has gathered, a second one answers it, and the page gives the first its
 * peer's candidates by name, which WebRTC resolves through the machine's
 * resolvers rather than the Session's proxy unless the browser stops it. Its
 * peer connection also has TURN servers by name.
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
  return `<!doctype html>${hints}<textarea id="typed" spellcheck="true"></textarea><script>
window.present = () => {
  window.startOutcome = "pending"
  new PresentationRequest("/receiver").start()
    .then(() => { window.startOutcome = "resolved" }, (error) => { window.startOutcome = error.name })
}
window.leaks = async () => {
  const available = (await new PresentationRequest("/receiver").getAvailability()).value
  for (const url of ${JSON.stringify(echo)}) await fetch(url, { mode: "no-cors" }).catch(() => undefined)
  const peer = new RTCPeerConnection({ iceServers: [
    { urls: ${JSON.stringify(stun)} },
    { urls: ${JSON.stringify(turnServers.map((server) => server.url))}, username: "leak", credential: "leak" }
  ] })
  peer.createDataChannel("leak")
  const candidates = []
  peer.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.candidate) }
  const gathered = new Promise((resolve) => peer.addEventListener("icegatheringstatechange", () => {
    if (peer.iceGatheringState === "complete") resolve()
  }))
  await peer.setLocalDescription(await peer.createOffer())
  await Promise.race([gathered, new Promise((resolve) => setTimeout(resolve, 10000))])
  const answerer = new RTCPeerConnection()
  await answerer.setRemoteDescription(peer.localDescription)
  await answerer.setLocalDescription(await answerer.createAnswer())
  await peer.setRemoteDescription(answerer.localDescription)
  const remoteCandidateOutcomes = []
  for (const name of ${JSON.stringify(remoteCandidateNames)}) {
    // On port 9999: WebRTC drops a candidate on a port below 1024 but 80 and
    // 443 before resolving its name, though addIceCandidate still resolves.
    const candidate = "candidate:1 1 udp 2122260223 " + name + " 9999 typ host"
    remoteCandidateOutcomes.push(await peer.addIceCandidate({ candidate, sdpMid: "0", sdpMLineIndex: 0 })
      .then(() => "added", (error) => error.name))
  }
  // The window in which a browser might still send STUN packets or resolve
  // the candidates' names, which the protected Session's checks read: meant
  // to run out. A control then waits for its own evidence.
  await new Promise((resolve) => setTimeout(resolve, ${Duration.toMillis(leakWindow)}))
  // Left open for the test to read the browser's sockets, then closed.
  window.closePeer = () => { peer.close(); answerer.close() }
  return {
    candidates,
    sdp: peer.localDescription.sdp,
    state: peer.iceGatheringState,
    remoteCandidateOutcomes,
    presentation: { available, start: window.startOutcome }
  }
}
</script>`
}

/**
 * What the leak page read: WebRTC's gathering, how `addIceCandidate` answered
 * for each of `remoteCandidateNames`, and the browser's answers to the
 * presentation it asked about and started, which must be Chrome's for the
 * socket and group checks to guard discovery.
 */
const LeakReading = Schema.Struct({
  candidates: Schema.Array(Schema.String),
  sdp: Schema.String,
  state: Schema.String,
  remoteCandidateOutcomes: Schema.Array(Schema.String),
  presentation: Schema.Struct({ available: Schema.Boolean, start: Schema.String })
})

/** How a control's browser differs from the Engine's, and what it must show before its peer closes. */
interface Control {
  readonly webRtcPolicy: Browser.WebRtcPolicy
  /** Whether Chromium hides local addresses behind `.local` names, as it does by default. */
  readonly hideLocalIps: boolean
  /**
   * What the control's browser must show, given its process, before its page
   * closes the peer connection: waited for within a bound, after which the
   * control's checks say what is missing.
   */
  readonly evidence?: (pid: number) => Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem>
}

const asTheEngine: Control = { webRtcPolicy: "disable_non_proxied_udp", hideLocalIps: true }

/**
 * Runs the leak page in one Session of a browser started as the Engine starts
 * it, or as `control` says: through the exit as a Proxy Source, with a Windows
 * Persona, or on the Direct route. Types into the page's spell-checked field
 * and starts a presentation first. Returns what WebRTC gathered, the browser's
 * UDP sockets off the loopback and the multicast groups joined while the
 * page's peer connection was open, and how Chromium handled the page's
 * prefetch. A control's evidence is waited for before the peer closes.
 */
const visit = Effect.fn("Leaks.visit")(
  function*(
    session: string,
    route: "ProxySource" | "Direct",
    echo: { readonly port: number; readonly pin: string },
    proxyPort: number,
    control: Control = asTheEngine
  ) {
    // For a control that shows local addresses, Chromium's hiding of them turned off.
    const settings: Browser.RequestSettings = control.hideLocalIps ? Browser.requestSettings : {
      ...Browser.requestSettings,
      disabledFeatures: [...Browser.requestSettings.disabledFeatures, "WebRtcHideLocalIpsWithMdns"]
    }
    const { connection, pid, version } = yield* startAsTheEngine({
      pin: echo.pin,
      webRtcPolicy: control.webRtcPolicy,
      settings
    })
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
    // Typing into a spell-checked field asks the browser for the dictionaries
    // of the profile's spelling languages. Chromium downloads one the profile
    // lacks through the regular profile's network, not the Session's.
    yield* connection.send("Target.activateTarget", { targetId: page.targetId })
    yield* page.send("Runtime.evaluate", { expression: "document.querySelector('#typed').focus()" })
    yield* page.send("Input.insertText", { text: typed })
    const field = yield* page.send("Runtime.evaluate", {
      expression: "document.querySelector('#typed').value",
      returnByValue: true
    })
    assert.strictEqual(field.result.value, typed, `${session}: the typing did not reach the field`)
    // Starting a presentation needs a click, which the user gesture stands for.
    const presented = yield* page.send("Runtime.evaluate", { expression: "window.present()", userGesture: true })
    assert.isUndefined(presented.exceptionDetails, `${session}: the page could not start a presentation`)
    const evaluated = yield* page.send("Runtime.evaluate", {
      expression: "window.leaks()",
      awaitPromise: true,
      returnByValue: true
    })
    assert.isUndefined(evaluated.exceptionDetails, `${session}: the leak page failed`)
    const reading = yield* Schema.decodeUnknownEffect(LeakReading)(evaluated.result.value)
    // A control's evidence comes while its peer connection is open, so it is
    // waited for here, past the page's window, which a loaded machine outlasts.
    if (control.evidence !== undefined) yield* readUntil(control.evidence(pid))
    // A socket off the loopback listens on the machine's network, and a group
    // joined there brings its traffic in: with no firewall, on a public
    // address too. The kernel lists groups by device, for the namespace.
    const udp = (yield* udpSockets(pid)).filter((socket) => !isLoopback(socket.local.address)).map(described)
    const groups = yield* multicastGroups(pid)
    yield* page.send("Runtime.evaluate", { expression: "window.closePeer()" })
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
    return { ...reading, udp, groups, prefetches }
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

layer(
  Relay.layer().pipe(
    Layer.provide(Guard.layer({
      allow: [addresses.echo.v4, addresses.echo.v6, addresses.stun.v4, addresses.stun.v6]
    })),
    Layer.provideMerge(NodeServices.layer)
  ),
  { excludeTestServices: true }
)("Leaks", (it) => {
  it.effect(
    "a Session through a Proxy Source lets nothing out but through the exit, and each control shows a leak",
    () =>
      Effect.gen(function*() {
        yield* resolversListen(controlName)

        const echo = yield* serveEcho(leakPage)
        const stun = yield* serveStun()
        const targets: Array<string> = []
        const proxy = yield* serveProxy((request) => targets.push(request.target), {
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
        // The TURN servers, given by name, reached by that name through the Session's proxy.
        assert.includeMembers(
          targets,
          turnServers.map((server) => server.target),
          "The Session's TURN servers did not reach its proxy by name"
        )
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
        assert.deepStrictEqual(proxied.candidates, [], "WebRTC gathered candidates")
        assert.deepStrictEqual(addressLines(proxied.sdp), ["c=IN IP4 0.0.0.0"], "The SDP holds other addresses")
        assert.deepStrictEqual(revealedBy(proxied), [], "WebRTC revealed the machine's addresses")
        // The browser answered the page's availability request, and the Media
        // Router's device picker still holds its presentation, as Chrome's does.
        assert.deepStrictEqual(
          proxied.presentation,
          { available: false, start: "pending" },
          "The browser did not answer the page's presentation requests as Chrome does"
        )
        yield* Effect.logInfo(`The page's candidates by name: ${JSON.stringify(proxied.remoteCandidateOutcomes)}`)
        assert.deepStrictEqual(proxied.udp, [], "The browser held UDP sockets off the loopback")
        assert.deepStrictEqual(proxied.groups, [], "The browser joined multicast groups")
        const during = resolverQueries().filter((query) => query.name !== controlName)
        // On the rewritten list, so that a failure's diff names no search domain of the machine's.
        assert.strictEqual(counts(during), "[]", "Resolved on the machine")

        // Controls: each check fails where something does leak.
        yield* visit("direct", "Direct", echo, proxy.port)
        const direct = echo.requests.filter((request) => request.session === "direct" && request.path === "/echo")
        assert.lengthOf(direct, 2)
        assert.isTrue(direct.every((request) => !isExit(request)), "The Direct control's requests came from the exit")
        const queriedBefore = resolverQueries().length
        const resolvedSince = () => resolverQueries().slice(queriedBefore).map((query) => query.name)
        const resolvable = [...remoteCandidateNames, ...turnServers.map((server) => server.name)]
        const unprotected = yield* visit("unprotected", "Direct", echo, proxy.port, {
          webRtcPolicy: "default",
          hideLocalIps: false,
          evidence: () =>
            Effect.sync(() => {
              const resolved = resolvedSince()
              return resolvable.every((name) => resolved.includes(name)) && stun.v4 > 0 && stun.v6 > 0
            })
        })
        // The page's candidates by name are ones WebRTC resolves where nothing
        // stops it: without its hiding of local addresses, by DNS alone.
        assert.deepStrictEqual(
          unprotected.remoteCandidateOutcomes,
          ["added", "added"],
          "The control did not add the candidates"
        )
        assert.includeMembers(
          resolvedSince(),
          resolvable,
          "The control without the WebRTC policy did not resolve the candidates' and TURN servers' names"
        )
        assert.isAbove(stun.v4, 0, "The control without the WebRTC policy sent no IPv4 STUN packet")
        assert.isAbove(stun.v6, 0, "The control without the WebRTC policy sent no IPv6 STUN packet")
        assert.isNotEmpty(revealedBy(unprotected), `The control that shows local addresses revealed none`)
        yield* Effect.logInfo(`The unprotected control's UDP sockets: ${JSON.stringify(unprotected.udp)}`)
        assert.isNotEmpty(unprotected.udp, "The control without the WebRTC policy held no UDP socket off the loopback")
        // Chromium's mDNS responder, which names the local addresses it hides.
        const hidden = yield* visit("hidden", "Direct", echo, proxy.port, {
          webRtcPolicy: "default",
          hideLocalIps: true,
          evidence: (pid) => Effect.map(multicastGroups(pid), (groups) => groups.length > 0)
        })
        yield* Effect.logInfo(`The hidden control's multicast groups: ${JSON.stringify(hidden.groups)}`)
        yield* Effect.logInfo(`The hidden control's UDP sockets: ${JSON.stringify(hidden.udp)}`)
        assert.isNotEmpty(
          hidden.groups,
          "The control that hides local addresses behind names joined no multicast group"
        )
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )
})
