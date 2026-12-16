// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A Session whose Proxy Source carries UDP, under the Engine's policy: its
 * page's WebRTC UDP goes through the source, so STUN sees the exit's address
 * alone, and the page reads a host candidate behind a `.local` name and a
 * server-reflexive candidate with the exit's address, with no address of the
 * machine in any candidate, its SDP or its statistics, and no socket of the
 * browser's off the loopback. A Session whose source carries no UDP reads no
 * candidate, as before. And once a proxy has reset a Session's WebRTC UDP,
 * the browser still answers for its network service and loads another
 * Session's page.
 *
 * On Linux in a network namespace from `network.sh`; on macOS on the Mac's
 * own network, alone on it, with `Machine.ts`'s witnesses and their limits.
 * Each Session is made as the Engine makes it, by the command that makes a
 * Session's context and tells the browser whether its proxy carries UDP: with
 * a Persona where the browser presents Personas, and with none where it
 * presents the machine, as on macOS.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-ai/driver"
import { Guard, Relay } from "@xrio-ai/engine"
import { personasHere } from "@xrio-ai/engine/test/Presenting"
import { makeFakeProxy, makeTextSite } from "@xrio-ai/engine/test/Servers"
import { Duration, Effect, Option, Record, Schema } from "effect"
import { createSocket } from "node:dgram"
import { windowsSession } from "../persona/Sessions.ts"
import { canonicalAddress, withAddressesShown } from "./Addresses.ts"
import { fieldsOf, machineAddressesShown } from "./Candidates.ts"
import {
  addresses,
  addressLines,
  controlName,
  evaluate,
  LeakSetupError,
  machineAddresses,
  makeCertificate,
  startAsTheEngine,
  type Started,
  until
} from "./Fixtures.ts"
import { type Machine, machineHere, machineRunsHere } from "./Machine.ts"
import { asFindings, scopedPolling } from "./Poll.ts"
import { described } from "./Sockets.ts"
import { notForwarded, type Sender, serveSocks5Exit } from "./Socks5Exit.ts"
import { attributeTypes, messageTypes, readMessage, writeMessage, xorAddress } from "./Stun.ts"

/** A port of the leak tests' STUN addresses that the other tests leave free. */
const stunPort = 3479

/**
 * A STUN server on both STUN addresses that answers each binding request
 * with the address it came from, as a public one does, and records where
 * each datagram came from.
 */
const serveAnsweringStun = Effect.fn("WebRtcUdp.serveAnsweringStun")(function*() {
  const from: Array<Sender> = []
  for (const family of ["v4", "v6"] as const) {
    yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createSocket>, LeakSetupError>((resume) => {
        const socket = createSocket(family === "v4" ? "udp4" : "udp6")
        socket.on("message", (bytes, sender) => {
          from.push({ address: sender.address, port: sender.port })
          const request = readMessage(bytes)
          if (request?.type !== messageTypes.bindingRequest) return
          socket.send(
            writeMessage(messageTypes.bindingSuccess, request.transactionId, [
              {
                type: attributeTypes.xorMappedAddress,
                value: xorAddress(sender.address, sender.port, request.transactionId)
              }
            ], { fingerprint: true }),
            sender.port,
            sender.address
          )
        })
        socket.once("error", (error) => resume(Effect.fail(new LeakSetupError({ message: `STUN: ${error.message}` }))))
        socket.bind(stunPort, addresses.stun[family], () => resume(Effect.succeed(socket)))
      }),
      (socket) =>
        Effect.callback<void>((resume) => {
          socket.close(() => resume(Effect.void))
        })
    )
  }
  return from
})

/** What the page reads of its peer connection: its candidates, SDP and local candidates' statistics. */
const Gathered = Schema.Struct({
  candidates: Schema.Array(Schema.String),
  sdp: Schema.String,
  statistics: Schema.Array(Schema.Struct({ address: Schema.NullOr(Schema.String), type: Schema.String })),
  state: Schema.String
})

const gather = `(async () => {
  const peer = new RTCPeerConnection({ iceServers: [{ urls: [
    "stun:${addresses.stun.v4}:${stunPort}", "stun:[${addresses.stun.v6}]:${stunPort}"
  ] }] })
  peer.createDataChannel("udp")
  const candidates = []
  peer.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.candidate) }
  const gathered = new Promise((resolve) => peer.addEventListener("icegatheringstatechange", () => {
    if (peer.iceGatheringState === "complete") resolve()
  }))
  await peer.setLocalDescription(await peer.createOffer())
  await Promise.race([gathered, new Promise((resolve) => setTimeout(resolve, 10000))])
  const statistics = []
  for (const report of (await peer.getStats()).values()) {
    if (report.type === "local-candidate") statistics.push({ address: report.address ?? null, type: report.candidateType })
  }
  window.closePeer = () => peer.close()
  return { candidates, sdp: peer.localDescription.sdp, statistics, state: peer.iceGatheringState }
})()`

/** A host candidate's name as Chrome writes it, a version 4 UUID under `.local`. */
const localName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.local$/

/** What both cases stand up: the machine's witnesses, after their controls, the STUN server, both exits and a Relay. */
const setUp = Effect.fn("WebRtcUdp.setUp")(function*() {
  const machine = yield* machineHere()
  yield* machine.controls(controlName)
  const stun = yield* serveAnsweringStun()
  const exit = yield* serveSocks5Exit()
  const withoutUdp = yield* serveSocks5Exit(false)
  // Its own UDP sockets on the loopback, so that nothing of the test's
  // listens on the machine's network, which on macOS is the Mac's own.
  const relay = yield* Relay.make({ udpAddresses: { v4: "127.0.0.1", v6: "::1" } }).pipe(
    Effect.provide(Guard.layer({ allow: [addresses.stun.v4, addresses.stun.v6] }))
  )
  const { pin } = yield* makeCertificate()
  return { machine, stun, exit, withoutUdp, relay, pin }
})

/**
 * How long the browser gets to answer a command its network service serves,
 * and to load a page on the loopback, once a proxy has reset a page's WebRTC
 * UDP. A browser that serves takes well under a second for either; one whose
 * network service reads that reset forever never takes either.
 */
const servesWithin = Duration.seconds(5)

/** What `setUp` stands up. */
type StoodUp = Effect.Success<ReturnType<typeof setUp>>

/**
 * Runs `use` with a browser started as the Engine starts it, in a scope of
 * its own, under `machine`'s watch from before it starts until it has
 * exited, and its sockets that listen off the loopback or are connected to
 * a host off it read every 250 milliseconds from the moment its process
 * exists until it has exited (`scopedPolling`): fails on any of them, any
 * reading that failed, or anything the watch saw but the test's own control
 * lookup.
 */
const runWatched = Effect.fn("WebRtcUdp.runWatched")(function*<A, E, R>(
  machine: Machine,
  pin: string,
  use: (started: Started) => Effect.Effect<A, E, R>
) {
  const watch = yield* machine.watch
  const { used, readings } = yield* scopedPolling(
    { listening: machine.listening, connected: machine.connected },
    (startPolls) => Effect.flatMap(startAsTheEngine({ pin }, startPolls), use)
  )
  assert.deepStrictEqual(
    Record.map(readings, asFindings),
    { listening: [], connected: [] },
    "The browser's sockets reached off the loopback"
  )
  assert.deepStrictEqual(yield* watch.stop([controlName]), machine.quiet, "The machine's witnesses saw the browser")
  return used
})

/**
 * Opens a Session through `withoutUdp`, a source that carries no UDP, as
 * the Engine makes one, with a Persona where the browser presents Personas
 * and otherwise with none, in the browser `started`, and holds what its
 * page reads to the policy as it is: no candidate, no STUN at all, and no
 * UDP socket of the browser's off the loopback.
 */
const readsNoUdp = Effect.fn("WebRtcUdp.readsNoUdp")(function*(
  { machine, relay, stun, withoutUdp }: StoodUp,
  { connection, pid, version }: Started
) {
  const before = stun.length
  const plain = yield* relay.open({
    _tag: "ProxySource",
    url: `socks5://user-session-plain:secret@127.0.0.1:${withoutUdp.port}`
  })
  assert.isFalse(
    yield* plain.carriesUdp({ host: addresses.stun.v4, port: stunPort }),
    "The source that carries no UDP was said to"
  )
  const page = yield* Page.open(
    yield* BrowserContext.make(connection, {
      proxyServer: plain.proxyServer,
      session: personasHere ? windowsSession(version) : {}
    })
  )
  const read = yield* Schema.decodeUnknownEffect(Gathered)(yield* evaluate(page, gather))
  const udp = yield* machine.udpSockets(pid)
  yield* evaluate(page, "window.closePeer()")
  assert.strictEqual(read.state, "complete")
  assert.deepStrictEqual(read.candidates.map((text) => withAddressesShown(text)), [])
  assert.strictEqual(stun.length, before, "STUN was reached without UDP through the source")
  assert.deepStrictEqual(udp.map(described), [])
})

layer(NodeServices.layer, { excludeTestServices: true })("WebRtcUdp", (it) => {
  it.effect.skipIf(!machineRunsHere)(
    "a Session's WebRTC UDP goes through a Proxy Source that carries it, its .local host candidate reveals no address of the machine, and a Session after it whose source carries none sends no UDP",
    () =>
      Effect.gen(function*() {
        const stood = yield* setUp()
        const { exit, machine, pin, relay, stun } = stood
        yield* runWatched(machine, pin, (started) =>
          Effect.gen(function*() {
            const { connection, pid, version } = started
            // Through the source that carries UDP, as the Engine opens a Session.
            const carrying = yield* relay.open({
              _tag: "ProxySource",
              url: `socks5://user-session-udp:secret@127.0.0.1:${exit.port}`
            })
            assert.isTrue(
              yield* carrying.carriesUdp({ host: addresses.stun.v4, port: stunPort }),
              "The source that carries UDP was said not to"
            )
            const page = yield* Page.open(
              yield* BrowserContext.make(connection, {
                proxyServer: carrying.proxyServer,
                session: personasHere
                  ? { ...windowsSession(version), proxyCarriesUdp: true }
                  : { proxyCarriesUdp: true }
              })
            )
            const read = yield* Schema.decodeUnknownEffect(Gathered)(yield* evaluate(page, gather))
            const udp = yield* machine.udpSockets(pid)
            yield* evaluate(page, "window.closePeer()")
            yield* Effect.logInfo(`What the page read: ${withAddressesShown(JSON.stringify(read))}`)

            assert.strictEqual(read.state, "complete")
            const fields = read.candidates.map(fieldsOf)
            const hosts = fields.filter((candidate) => candidate.type === "host")
            const reflexive = fields.filter((candidate) => candidate.type === "srflx")
            // One host candidate, on IPv4's any-address network, behind a name.
            assert.lengthOf(hosts, 1, withAddressesShown(JSON.stringify(read.candidates)))
            assert.match(hosts[0]?.address ?? "", localName)
            assert.strictEqual(hosts[0]?.protocol, "udp")
            // The exit's address, learned by STUN through the source, with no related address.
            assert.deepStrictEqual(reflexive.map((candidate) => [candidate.address, candidate.related]), [
              [addresses.exit.v4, "0.0.0.0 0"]
            ])
            // No address of the machine's anywhere a page reads one. Off Linux
            // the exit's IPv4 address is the loopback's (`Fixtures.addresses`),
            // so it names the exit, and not the machine, where the
            // server-reflexive candidate gives it: that candidate's own
            // address, the SDP's connection line, which carries the default
            // candidate's address, and that candidate's statistic. Anywhere
            // else, its related address among them, and any other of the
            // machine's addresses anywhere, fails.
            const machineOwn = machineAddresses()
            const exitV4 = canonicalAddress(addresses.exit.v4)
            const shown = machineAddressesShown([...read.candidates, ...addressLines(read.sdp)], machineOwn, exitV4)
            assert.deepStrictEqual(shown.map((text) => withAddressesShown(text)), [])
            for (const statistic of read.statistics) {
              const address = canonicalAddress(statistic.address ?? "")
              assert.isFalse(
                machineOwn.has(address) && !(address === exitV4 && statistic.type === "srflx"),
                withAddressesShown(JSON.stringify(statistic))
              )
            }
            // STUN saw the exit alone: each datagram it heard, one the exit
            // forwarded to it, from the relay that forwarded it. And the
            // exit relayed IPv4 alone.
            assert.isNotEmpty(stun)
            assert.deepStrictEqual(
              notForwarded(stun, exit.relayed, `${addresses.stun.v4}:${stunPort}`),
              [],
              "STUN heard a datagram the exit did not forward"
            )
            assert.isNotEmpty(exit.relayed, "The exit relayed no datagram")
            assert.isTrue(exit.relayed.every((datagram) => datagram.peer.startsWith(`${addresses.stun.v4}:`)))
            assert.deepStrictEqual(exit.users.slice(-1), ["user-session-udp"])
            // The browser listens on nothing off the loopback.
            assert.deepStrictEqual(udp.map(described), [])

            // Then, in the same browser, a Session through a source that
            // carries no UDP: nothing of the first Session's UDP reaches it.
            yield* readsNoUdp(stood, started)
          }))
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )

  it.effect.skipIf(!machineRunsHere)(
    "a Session whose Proxy Source carries no UDP gathers no candidate and sends no STUN",
    () =>
      Effect.gen(function*() {
        const stood = yield* setUp()
        yield* runWatched(stood.machine, stood.pin, (started) => readsNoUdp(stood, started))
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )

  // A page's WebRTC UDP goes through its Session's proxy in one connection,
  // which the proxy can reset, as the Relay's refusal does: it destroys the
  // connection with the request unread, and the system answers with a
  // reset. A build of Xrio Browser reported that reset to WebRTC as one
  // datagram's error, on which WebRTC reads again at once, so that it read
  // the reset forever on the network service's thread: from then on the
  // browser loaded no page of any Session, and answered none of the
  // commands its network service serves, while its own process answered
  // every other.
  it.effect.skipIf(!machineRunsHere)(
    "after a proxy resets a Session's WebRTC UDP, the browser still answers for its network service and loads another Session's page",
    () =>
      Effect.gen(function*() {
        const machine = yield* machineHere()
        yield* machine.controls(controlName)
        const { pin } = yield* makeCertificate()
        // A proxy that resets each connection once its request's head arrives.
        const proxy = yield* makeFakeProxy("reset")
        const site = yield* makeTextSite({ "/": { status: 200, body: "<p>Still serving</p>", type: "text/html" } })
        yield* runWatched(machine, pin, ({ connection, version }) =>
          Effect.gen(function*() {
            const page = yield* Page.open(
              yield* BrowserContext.make(connection, {
                proxyServer: `http://127.0.0.1:${proxy.port}`,
                session: personasHere
                  ? { ...windowsSession(version), proxyCarriesUdp: true }
                  : { proxyCarriesUdp: true }
              })
            )
            // No STUN server is needed: the proxy resets the association
            // the page's socket asks for before any datagram leaves it.
            yield* evaluate(
              page,
              `(async () => {
                window.peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${stunPort}" }] })
                peer.createDataChannel("udp")
                await peer.setLocalDescription(await peer.createOffer())
              })()`
            )
            yield* until(
              () => proxy.received.some(({ line }) => line.startsWith("GET /.well-known/masque/udp/")),
              "the proxy reset the page's UDP association"
            )
            // Time for the reset to reach the page's socket, whose reader,
            // were it to take the reset for one datagram's, would read
            // forever from then on.
            yield* Effect.sleep("1 second")

            const cookies = yield* connection.send("Storage.getCookies", {}, { timeout: servesWithin }).pipe(
              Effect.option
            )
            assert.isTrue(
              Option.isSome(cookies),
              `The browser's network service answered no Storage.getCookies within ${Duration.format(servesWithin)}`
            )
            // A Session with no proxy, whose page shares only the network
            // service with the first.
            const loaded = yield* Effect.gen(function*() {
              const other = yield* Page.open(
                yield* BrowserContext.make(connection, { session: personasHere ? windowsSession(version) : {} })
              )
              yield* Page.navigate(other, `${site.origin}/`, { maxWait: servesWithin })
              return yield* Page.content(other)
            }).pipe(Effect.timeoutOption(servesWithin))
            assert.include(
              Option.getOrElse(loaded, () => ""),
              "Still serving",
              `Another Session's page did not load within ${Duration.format(servesWithin)}`
            )
          }))
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )
})
