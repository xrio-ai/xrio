// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Guard, Relay, SessionPool } from "@xrio-dev/engine"
import { Duration, Effect, type FileSystem, Layer, Schema, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { windowsSession } from "../persona/Sessions.ts"
import { serveProxy } from "../reference/UpstreamProxy.ts"
import { addressesIn, shownAddress, withAddressesShown } from "./Addresses.ts"
import {
  addresses,
  addressLines,
  controlName,
  machineAddresses,
  readUntil,
  serveEcho,
  serveStun,
  startAsTheEngine,
  typed
} from "./Fixtures.ts"
import {
  type Machine,
  machineHere,
  machineRunsHere,
  webRtcControlsRunHere,
  withoutHostWebRtc,
  type WitnessError
} from "./Machine.ts"
import { asFindings, scopedPolling, type StartPolls } from "./Poll.ts"
import { described } from "./Sockets.ts"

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
 * local network: on Linux from the machine's own addresses, and on macOS
 * through the system's browse for them, which mDNSResponder makes for the
 * browser. Once its peer connection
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
 * machine's checks to guard discovery.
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
  readonly evidence?: (
    pid: number
  ) => Effect.Effect<boolean, WitnessError, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>
}

const asTheEngine: Control = { webRtcPolicy: "disable_non_proxied_udp", hideLocalIps: true }

/** How a visit's Session reaches its pages: through the exit on `exitPort` as a Proxy Source, or on the Direct route. */
type Route = { readonly _tag: "ProxySource"; readonly exitPort: number } | { readonly _tag: "Direct" }

/**
 * What `visit` does in the browser, with `startPolls` to poll its sockets
 * from the moment its process exists through its scope's close: all but
 * the readings of those sockets.
 */
const visitPage = Effect.fn("Leaks.visitPage")(
  function*(
    machine: Machine,
    session: string,
    route: Route,
    echo: { readonly port: number; readonly pin: string },
    startPolls: StartPolls<number, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>,
    control: Control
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
    }, startPolls)
    const relay = yield* Relay.Relay
    const { proxyServer } = yield* relay.open(
      route._tag === "Direct"
        ? { _tag: "Direct" }
        : { _tag: "ProxySource", url: `http://user-session-${session}:secret@127.0.0.1:${route.exitPort}` }
    )
    const presentsPersona = route._tag === "ProxySource" && SessionPool.presentsPersonasOn(process.platform)
    const page = yield* Page.open(
      yield* BrowserContext.make(connection, {
        proxyServer,
        ...(presentsPersona ? { session: windowsSession(version) } : {})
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
    const host = route._tag === "ProxySource" ? names.page : addresses.echo.v4
    const withNames = route._tag === "ProxySource" ? "" : "&names=0"
    yield* Page.navigate(page, `https://${host}:${echo.port}/page?session=${session}${withNames}`, {
      maxWait: Duration.seconds(30),
      until: "load"
    })
    // Typing into a spell-checked field asks the browser to check its words.
    // On Linux, Chromium checks them with the dictionaries of the profile's
    // spelling languages, and downloads one the profile lacks through the
    // regular profile's network, not the Session's. On macOS it asks the
    // system's spell checker instead, and has no dictionary to download
    // (`use_browser_spellchecker`, in Chromium's
    // components/spellcheck/spellcheck_build_features.gni): the typing still
    // runs there, and what the system's checker does is the system's.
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
    // A socket off the loopback listens on the machine's network: with no
    // firewall, on a public address too.
    const udp = yield* machine.udpSockets(pid)
    yield* page.send("Runtime.evaluate", { expression: "window.closePeer()" })
    if (route._tag === "ProxySource") {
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
    return { ...reading, udp, prefetches }
  }
)

/**
 * Runs the leak page in one Session of a browser started as the Engine starts
 * it, or as `control` says, on `route`: through the exit as a Proxy Source,
 * made as the Engine makes a Session there, with a Windows Persona where the
 * browser presents Personas and otherwise with none, or on the Direct route.
 * Types into the page's spell-checked field and starts a presentation first.
 * Returns what WebRTC gathered, the browser's UDP sockets off the loopback
 * while the page's peer connection was open, as `machine` reads them, how
 * Chromium handled the page's prefetch, and its sockets that listened off the
 * loopback or were connected to a host off it at any reading from the moment
 * its process existed until it had exited (`scopedPolling`). A control's
 * evidence is waited for before the peer closes.
 */
const visit = Effect.fn("Leaks.visit")(
  function*(
    machine: Machine,
    session: string,
    route: Route,
    echo: { readonly port: number; readonly pin: string },
    control: Control = asTheEngine
  ) {
    // Its sockets that listen off the loopback, and those connected to a
    // host off it, read every 250 milliseconds from the moment its process
    // exists until it has exited.
    const { used, readings } = yield* scopedPolling(
      { listening: machine.listening, connected: machine.connected },
      (startPolls) => visitPage(machine, session, route, echo, startPolls, control)
    )
    return { ...used, listened: asFindings(readings.listening), connected: asFindings(readings.connected) }
  }
)

/** Whether a prefetch status is final. */
const settled = (status: string) => ["Ready", "Success", "Failure", "NotSupported"].includes(status)

/**
 * The machine's addresses among what WebRTC gathered: its candidates and its
 * SDP's candidate and connection lines, each as `shownAddress` writes it, so
 * that a failure names no address of the machine's own network.
 */
const revealedBy = (gathered: { readonly candidates: ReadonlyArray<string>; readonly sdp: string }) => {
  const machine = machineAddresses()
  return addressesIn([...gathered.candidates, ...addressLines(gathered.sdp)].join("\n"))
    .filter((address) => machine.has(address))
    .map((address) => shownAddress(address))
}

/**
 * The exit, which resolves the page's names from its table, connects from
 * its own source addresses, and records each target it is asked for.
 */
const serveExit = Effect.fn("Leaks.serveExit")(function*() {
  const targets: Array<string> = []
  const proxy = yield* serveProxy((request) => targets.push(request.target), {
    names: new Map([
      ...Object.values(names).filter((name) => name !== names.stun).map((name) => [name, addresses.echo.v4] as const),
      [names.stun, addresses.stun.v4]
    ]),
    sourceV4: addresses.exit.v4,
    sourceV6: addresses.exit.v6
  })
  return { ...proxy, targets }
})

/** The port of multicast DNS, on which Chromium's responder for the `.local` names it gives local addresses listens. */
const mdnsPort = 5353

/**
 * The leak tests: a Session as the Engine makes one lets nothing out, and
 * each control shows that a check fails where something does leak.
 *
 * On Linux the browsers run in a network namespace from `network.sh`, whose
 * resolvers record every query and whose devices lead nowhere. On macOS
 * they run on the Mac's own network, alone on it, and `Machine.ts`'s
 * witnesses read the whole Mac, with its limits: among them, the browser is
 * not cut off, so a request it makes leaves the Mac, and a lookup or a
 * browse another service makes for it is read only as far as the system log
 * names the browser. Every server listens on the loopback there, the exit's
 * connections come from the loopback's addresses as well, and the echo
 * server tells them by their ends, not their address.
 */
layer(
  Relay.layer().pipe(
    Layer.provide(Guard.layer({
      allow: [addresses.echo.v4, addresses.echo.v6, addresses.stun.v4, addresses.stun.v6]
    })),
    Layer.provideMerge(NodeServices.layer)
  ),
  { excludeTestServices: true }
)("Leaks", (it) => {
  it.effect.skipIf(!machineRunsHere)(
    "a Session through a Proxy Source lets nothing out but through the exit, and the Direct route does not go through it",
    () =>
      Effect.gen(function*() {
        const machine = yield* machineHere()
        yield* machine.controls(controlName)
        const exit = yield* serveExit()
        const echo = yield* serveEcho(leakPage, exit)
        const stun = yield* serveStun()

        const watch = yield* machine.watch
        const proxied = yield* visit(machine, "proxied", { _tag: "ProxySource", exitPort: exit.port }, echo)
        const seen = yield* watch.stop([controlName])
        // The TURN servers, given by name, reached by that name through the Session's proxy.
        assert.includeMembers(
          exit.targets,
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
          proxiedRequests.filter((request) => !request.throughExit),
          [],
          "A request came from outside the exit"
        )
        assert.deepStrictEqual(stun, { v4: 0, v6: 0 }, "WebRTC sent STUN packets outside the proxy")
        assert.strictEqual(proxied.state, "complete", "ICE gathering did not complete")
        assert.deepStrictEqual(
          proxied.candidates.map((text) => withAddressesShown(text)),
          [],
          "WebRTC gathered candidates"
        )
        assert.deepStrictEqual(
          addressLines(proxied.sdp).map((text) => withAddressesShown(text)),
          ["c=IN IP4 0.0.0.0"],
          "The SDP holds other addresses"
        )
        assert.deepStrictEqual(revealedBy(proxied), [], "WebRTC revealed the machine's addresses")
        // The browser answered the page's availability request, and the Media
        // Router's device picker still holds its presentation, as Chrome's does.
        assert.deepStrictEqual(
          proxied.presentation,
          { available: false, start: "pending" },
          "The browser did not answer the page's presentation requests as Chrome does"
        )
        yield* Effect.logInfo(`The page's candidates by name: ${JSON.stringify(proxied.remoteCandidateOutcomes)}`)
        assert.deepStrictEqual(proxied.udp.map(described), [], "The browser held UDP sockets off the loopback")
        assert.deepStrictEqual(
          { listened: proxied.listened, connected: proxied.connected },
          { listened: [], connected: [] },
          "The browser's sockets reached off the loopback"
        )
        // No name resolved on the machine, no packet sent from it, and no
        // multicast group joined, as discovery of cast devices would do, but
        // the test's own control lookup. On macOS also: no browse for cast
        // devices made for the browser, no packet to a port on the loopback
        // where no server of the test's listens, and no background download.
        assert.deepStrictEqual(seen, machine.quiet, "The machine's witnesses saw the Session's browser")

        // The Direct route's requests come from the Relay, not the exit, so
        // that the check above can tell a request that went around the exit.
        yield* visit(machine, "direct", { _tag: "Direct" }, echo)
        const direct = echo.requests.filter((request) => request.session === "direct" && request.path === "/echo")
        assert.lengthOf(direct, 2)
        assert.isTrue(
          direct.every((request) => !request.throughExit),
          "The Direct control's requests came through the exit"
        )
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )

  it.effect.skipIf(!machineRunsHere)(
    "a browser without the WebRTC policy sends STUN, resolves a peer's names on the machine, reveals its addresses and listens off the loopback",
    (test) =>
      Effect.gen(function*() {
        test.skip(!webRtcControlsRunHere, withoutHostWebRtc)
        const machine = yield* machineHere()
        yield* machine.controls(controlName)
        const echo = yield* serveEcho(leakPage)
        const stun = yield* serveStun()
        const resolvable = [...remoteCandidateNames, ...turnServers.map((server) => server.name)]

        const { unprotected, lookedUp } = yield* Effect.scoped(Effect.gen(function*() {
          const watch = yield* machine.watch
          const allLookedUp = Effect.map(
            Effect.forEach(resolvable, (name) => watch.lookedUp(name)),
            (each) => each.every(Boolean)
          )
          const visited = yield* visit(machine, "unprotected", { _tag: "Direct" }, echo, {
            webRtcPolicy: "default",
            hideLocalIps: false,
            evidence: () =>
              Effect.map(
                allLookedUp,
                (looked) => looked && stun.v4 > 0 && (!machine.gathersOverIpv6 || stun.v6 > 0)
              )
          })
          return {
            unprotected: visited,
            lookedUp: yield* Effect.forEach(resolvable, (name) =>
              Effect.map(watch.lookedUp(name), (found) => [name, found] as const))
          }
        }))
        // The page's candidates by name are ones WebRTC resolves where nothing
        // stops it: without its hiding of local addresses, by DNS alone.
        assert.deepStrictEqual(
          unprotected.remoteCandidateOutcomes,
          ["added", "added"],
          "The control did not add the candidates"
        )
        assert.deepStrictEqual(
          lookedUp,
          resolvable.map((name) =>
            [name, true] as const
          ),
          "The control without the WebRTC policy did not resolve the candidates' and TURN servers' names"
        )
        assert.isAbove(stun.v4, 0, "The control without the WebRTC policy sent no IPv4 STUN packet")
        if (machine.gathersOverIpv6) {
          assert.isAbove(stun.v6, 0, "The control without the WebRTC policy sent no IPv6 STUN packet")
        }
        assert.isNotEmpty(revealedBy(unprotected), `The control that shows local addresses revealed none`)
        yield* Effect.logInfo(
          `The unprotected control's UDP sockets: ${JSON.stringify(unprotected.udp.map(described))}`
        )
        assert.isNotEmpty(unprotected.udp, "The control without the WebRTC policy held no UDP socket off the loopback")

        // Chromium's mDNS responder, which names the local addresses it hides:
        // where the machine lists every join of a group, by the group it
        // joins, and otherwise, as on macOS, where mDNSResponder already holds
        // that group, by the socket it listens on.
        const { hidden, joined } = yield* Effect.scoped(Effect.gen(function*() {
          const watch = yield* machine.watch
          const visited = yield* visit(machine, "hidden", { _tag: "Direct" }, echo, {
            webRtcPolicy: "default",
            hideLocalIps: true,
            evidence: (pid) =>
              machine.seesEveryJoin
                ? Effect.map(watch.joined, ({ found }) => found.length > 0)
                : Effect.map(machine.udpSockets(pid), (sockets) => sockets.some(({ local }) => local.port === mdnsPort))
          })
          return { hidden: visited, joined: yield* watch.joined }
        }))
        yield* Effect.logInfo(`The hidden control's multicast groups: ${JSON.stringify(joined)}`)
        yield* Effect.logInfo(`The hidden control's UDP sockets: ${JSON.stringify(hidden.udp.map(described))}`)
        if (machine.seesEveryJoin) {
          assert.isNotEmpty(
            joined.found,
            `The control that hides local addresses behind names joined no multicast group; failed readings: ${
              JSON.stringify(joined.failed)
            }`
          )
        } else {
          assert.isTrue(
            hidden.udp.some(({ local }) => local.port === mdnsPort),
            "The control that hides local addresses behind names listened on no mDNS socket"
          )
        }
        // The controls joined groups, whose leave the kernel reports again
        // after their browsers have exited: sent before the next file's watch.
        yield* machine.settled
      }).pipe(Effect.scoped),
    { timeout: 180_000 }
  )
})
