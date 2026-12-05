// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The names a page's WebRTC is given, under the Engine's policy, in a Session
 * through a Proxy Source: a peer's name goes to the Session's proxy as a name
 * request, which the Relay answers with the user's name resolver through the
 * source, and a TURN server's name is looked up nowhere. Peers reached so
 * connect, a page closed while its name request is open leaves the browser
 * working, and the machine's resolvers see none of these names.
 *
 * On Linux in a network namespace from `network.sh`; on macOS on the Mac's
 * own network, alone on it, with `Machine.ts`'s witnesses and their limits.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Guard, Relay } from "@xrio-dev/engine"
import { Effect, Record, Schema } from "effect"
import { createServer } from "node:https"
import { serveProxy } from "../reference/UpstreamProxy.ts"
import { withAddressesShown } from "./Addresses.ts"
import {
  addresses,
  controlName,
  evaluate,
  listenOn,
  makeCertificate,
  serveEcho,
  startAsTheEngine,
  until
} from "./Fixtures.ts"
import { serveIceLitePeer, serveTurnServer } from "./IceServers.ts"
import { machineHere, machineRunsHere } from "./Machine.ts"
import { asFindings, scopedPolling } from "./Poll.ts"
import { answered, question } from "./resolver.ts"

/** The names the page gives its peer connections, which the exit reaches from its table. */
const names = {
  /** An ICE-lite peer, reached over TCP. */
  tcpPeer: "tcp-peer.leak.test",
  /** A peer reached through the TURN server. */
  relayedPeer: "relayed-peer.leak.test",
  /** A peer whose name the name resolver never answers. */
  pendingPeer: "pending-peer.leak.test",
  turn: "turn.leak.test",
  /** The name resolver the Relay is given. */
  resolver: "resolver.leak.test"
}

/** What the page's scripts give back: ICE states, or candidates. */
const Strings = Schema.Array(Schema.String)

/** What the name resolver answers for the peers' names: an address the page never reaches itself. */
const peerAddress = "93.184.215.14"

/** The ICE-lite peer's credentials. */
const icePeer = { ufrag: "leakpeer", password: "leak-peer-password-0123" }

/** The TURN server's user, and the relayed address it grants. */
const turnUser = { username: "leak", password: "leak-turn-password" }
const relayedAddress = { address: "93.184.215.99", port: 49152 }

/**
 * A DNS-over-HTTPS server for `names.resolver`, with the leak tests'
 * certificate, which gives every name in `answers` its addresses, never
 * answers for `names.pendingPeer`, and gives any other name none. It records
 * the names it was asked for, and the names whose held request was closed
 * by its client.
 */
const serveNameResolver = Effect.fn("WebRtcNames.serveNameResolver")(function*(
  answers: ReadonlyMap<string, ReadonlyArray<string>>
) {
  const certificate = yield* makeCertificate()
  const asked: Array<string> = []
  const dropped: Array<string> = []
  const server = createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    const message = Buffer.from(new URL(req.url ?? "/", "https://resolver").searchParams.get("dns") ?? "", "base64url")
    const name = question(message)?.name
    if (name !== undefined) asked.push(name)
    // Held open until the client closes it or the scope closes.
    if (name === names.pendingPeer) {
      res.once("close", () => dropped.push(name))
      return
    }
    const answer = answered(message, answers.get(name ?? "") ?? [])
    if (answer === undefined) {
      res.writeHead(400).end()
      return
    }
    res.writeHead(200, { "content-type": "application/dns-message" }).end(answer)
  })
  const port = yield* listenOn(server, addresses.echo.v4, "The name resolver")
  return { port, asked, dropped, certificate: certificate.cert.toString("utf8") }
})

/** The network service's process type, as `processType` names it. */
const networkService = "utility network.mojom.NetworkService"

/** An offer from the ICE-lite peer, with one passive TCP candidate at `name` and `port`. */
const icePeerOffer = (name: string, port: number) =>
  [
    "v=0",
    "o=- 1 1 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=ice-lite",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    `a=ice-ufrag:${icePeer.ufrag}`,
    `a=ice-pwd:${icePeer.password}`,
    `a=fingerprint:sha-256 ${Array(32).fill("AB").join(":")}`,
    "a=setup:actpass",
    "a=mid:0",
    "a=sctp-port:5000",
    `a=candidate:1 1 tcp 2105458943 ${name} ${port} typ host tcptype passive`,
    ""
  ].join("\r\n")

/** Answers `offer`, and returns at once, leaving the peer connection to resolve its candidates. */
const answerOffer = (offer: string) =>
  `(async () => {
  window.peer = new RTCPeerConnection()
  await window.peer.setRemoteDescription({ type: "offer", sdp: ${JSON.stringify(offer)} })
  await window.peer.setLocalDescription(await window.peer.createAnswer())
})()`

/** Connects to the ICE-lite peer's offer, and gives the ICE states the page saw, once connected or after 10 s. */
const connectToIcePeer = (offer: string) =>
  `(async () => {
  const peer = new RTCPeerConnection()
  const states = []
  const connected = new Promise((resolve) => peer.addEventListener("iceconnectionstatechange", () => {
    states.push(peer.iceConnectionState)
    if (peer.iceConnectionState === "connected") resolve()
  }))
  await peer.setRemoteDescription({ type: "offer", sdp: ${JSON.stringify(offer)} })
  await peer.setLocalDescription(await peer.createAnswer())
  await Promise.race([connected, new Promise((resolve) => setTimeout(resolve, 10000))])
  peer.close()
  return states
})()`

/**
 * Gathers through the TURN server, then gives the peer connection a remote
 * candidate by `name`, and waits for the TURN server to be asked to let that
 * peer through. Gives the candidates gathered.
 */
const reachThroughTurn = (turnUrl: string, name: string) =>
  `(async () => {
  const peer = new RTCPeerConnection({
    iceServers: [{ urls: ${JSON.stringify(turnUrl)}, username: ${JSON.stringify(turnUser.username)}, credential: ${
    JSON.stringify(turnUser.password)
  } }]
  })
  peer.createDataChannel("relayed")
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
  await peer.addIceCandidate({ candidate: "candidate:1 1 udp 2122260223 ${name} 9999 typ host", sdpMid: "0", sdpMLineIndex: 0 })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  peer.close()
  answerer.close()
  return candidates
})()`

layer(NodeServices.layer, { excludeTestServices: true })("WebRtcNames", (it) => {
  it.effect.skipIf(!machineRunsHere)(
    "a Session's peers by name connect through its proxy, its TURN server is reached by name, and the machine resolves none of them",
    () =>
      Effect.gen(function*() {
        const machine = yield* machineHere()
        yield* machine.controls(controlName)
        const echo = yield* serveEcho(() => "<!doctype html>")
        const peer = yield* serveIceLitePeer(addresses.echo.v4, icePeer)
        const turn = yield* serveTurnServer(addresses.echo.v4, turnUser, relayedAddress)
        const resolver = yield* serveNameResolver(
          new Map([[names.tcpPeer, [peerAddress]], [names.relayedPeer, [peerAddress]]])
        )
        const targets: Array<string> = []
        const exit = yield* serveProxy((request) => targets.push(request.target), {
          names: new Map(Object.values(names).map((name) => [name, addresses.echo.v4] as const)),
          sourceV4: addresses.exit.v4,
          sourceV6: addresses.exit.v6
        })
        const relay = yield* Relay.make({
          nameResolver: yield* Schema.decodeEffect(Relay.NameResolverUrl)(
            `https://${names.resolver}:${resolver.port}/dns-query`
          ),
          nameResolverCertificates: resolver.certificate
        }).pipe(Effect.provide(Guard.layer({ allow: [] })))
        const watch = yield* machine.watch
        // The browser in a scope of its own, so that the machine is watched
        // until it has closed its Sessions and exited, and its sockets that
        // listen off the loopback, and those connected to a host off it, read
        // every 250 milliseconds from the moment its process exists until it
        // has exited.
        const sockets = { listening: machine.listening, connected: machine.connected }
        const { readings } = yield* scopedPolling(sockets, (startPolls) =>
          Effect.gen(function*() {
            const { connection, pid } = yield* startAsTheEngine({ pin: echo.pin }, startPolls)
            const { proxyServer } = yield* relay.open({
              _tag: "ProxySource",
              url: `http://user-session-names:secret@127.0.0.1:${exit.port}`
            })
            const context = yield* BrowserContext.make(connection, { proxyServer })
            const networkServiceBefore = yield* machine.processesOfType(pid, networkService)
            assert.lengthOf(networkServiceBefore, 1, "The browser runs no network service process of its own")

            // A page closed while its name request is open: the network service
            // drops the request with the frame's P2P socket manager, which closes
            // the Relay's request to the name resolver, well before the Relay's
            // own time limit of 30 s. The same network service process must still
            // run at the end: Chromium replaces one that crashed with another.
            yield* Effect.scoped(Effect.gen(function*() {
              const closing = yield* Page.open(context)
              yield* evaluate(closing, answerOffer(icePeerOffer(names.pendingPeer, peer.port)))
              yield* until(
                () => resolver.asked.includes(names.pendingPeer),
                "the name resolver asked for the pending peer"
              )
            }))
            yield* until(
              () => resolver.dropped.includes(names.pendingPeer),
              "the browser dropped the pending peer's name request"
            )

            const page = yield* Page.open(context)

            // A passive TCP candidate by name: looked up through the proxy, then
            // connected to by its name, through the proxy.
            const states = yield* Schema.decodeUnknownEffect(Strings)(
              yield* evaluate(page, connectToIcePeer(icePeerOffer(names.tcpPeer, peer.port)))
            )
            assert.include(states, "connected", `The TCP peer by name did not connect: ${JSON.stringify(states)}`)
            assert.isAbove(peer.answered.requests, 0, "The TCP peer answered no binding request")
            assert.include(
              targets,
              `${names.tcpPeer}:${peer.port}`,
              "The TCP peer was not reached by name through the exit"
            )

            // A candidate by name through a TURN server, itself by name: the
            // server reached by name, with no lookup, and the candidate's name
            // looked up through the proxy, for the permission the server grants.
            const gathered = yield* Schema.decodeUnknownEffect(Strings)(
              yield* evaluate(
                page,
                reachThroughTurn(`turn:${names.turn}:${turn.port}?transport=tcp`, names.relayedPeer)
              )
            )
            assert.isTrue(
              gathered.some((candidate) => candidate.includes(" typ relay ")),
              `No relay candidate was gathered: ${withAddressesShown(JSON.stringify(gathered))}`
            )
            assert.isAbove(turn.seen.allocations, 0, "The TURN server granted no allocation")
            assert.include(
              targets,
              `${names.turn}:${turn.port}`,
              "The TURN server was not reached by name through the exit"
            )
            assert.deepInclude(turn.seen.permissions, { address: peerAddress, port: 9999 })

            // Only the user's name resolver was asked, for the peers alone, never the machine.
            assert.sameMembers([...new Set(resolver.asked)], [names.pendingPeer, names.tcpPeer, names.relayedPeer])
            assert.deepStrictEqual(
              yield* machine.processesOfType(pid, networkService),
              networkServiceBefore,
              "The network service process changed: the one that ran the closed page's request crashed"
            )
          }))
        assert.deepStrictEqual(
          Record.map(readings, asFindings),
          { listening: [], connected: [] },
          "The browser's sockets reached off the loopback"
        )
        // The machine looked up none of the names, sent nothing, and joined
        // no group, from before the browser started until it had exited, but
        // for the test's own control lookup.
        assert.deepStrictEqual(
          yield* watch.stop([controlName]),
          machine.quiet,
          "The machine's witnesses saw the browser"
        )
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )
})
