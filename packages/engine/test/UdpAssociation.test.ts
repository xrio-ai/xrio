// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { type Cause, Effect, Queue } from "effect"
import { Duplex } from "node:stream"
import * as ConnectUdp from "../src/ConnectUdp.ts"
import * as UdpAssociation from "../src/UdpAssociation.ts"
import { eventually } from "./Servers.ts"

/** A connection whose other end never reads: its first write never finishes, so what follows stays unsent. */
const stalled = () =>
  new Duplex({
    read() {},
    write() {}
  })

/** A datagram near the largest, so that a hundred far outgrow what a stream may hold unsent. */
const large = (port: number): ConnectUdp.Datagram => ({
  peer: { host: "192.0.2.1", port },
  payload: new Uint8Array(60_000)
})

// What a stream may hold unsent, and the one datagram written just below it.
const bound = 1024 * 1024 + 61_000

describe("UdpAssociation", () => {
  it.live("drops the datagrams for a browser that stops reading, rather than holding them all", () =>
    Effect.gen(function*() {
      const client = stalled()
      const received = yield* Queue.dropping<ConnectUdp.Datagram, Cause.Done>(1024)
      const way: UdpAssociation.Way = { send: () => undefined, received, carried: () => 0 }
      client.push(ConnectUdp.assignUncompressed(2))
      yield* Effect.forkScoped(UdpAssociation.serve(client, new Uint8Array(0), way, () => Effect.succeed(true)))
      for (let port = 1; port <= 100; port++) Queue.offerUnsafe(received, large(port))
      yield* eventually(() => Queue.sizeUnsafe(received) === 0)
      assert.isAbove(client.writableLength, 1024 * 1024)
      assert.isAtMost(client.writableLength, bound)
    }).pipe(Effect.scoped))

  it.live("closes a browser that keeps asking for contexts while it stops reading the answers", () =>
    Effect.gen(function*() {
      const client = stalled()
      const received = yield* Queue.dropping<ConnectUdp.Datagram, Cause.Done>(1)
      const way: UdpAssociation.Way = { send: () => undefined, received, carried: () => 0 }
      // Contexts for one peer each, which the Relay declines with a capsule of its own: about 1.2 MB of answers.
      const assignments = Array.from({ length: 200_000 }, (_, index) =>
        ConnectUdp.capsule(
          ConnectUdp.capsuleTypes.compressionAssign,
          Uint8Array.from([...ConnectUdp.varint(2 * index + 2), 4, 192, 0, 2, 1, 0, 53])
        ))
      client.push(Buffer.concat(assignments))
      yield* Effect.forkScoped(UdpAssociation.serve(client, new Uint8Array(0), way, () => Effect.succeed(true)))
      yield* eventually(() => client.destroyed)
      assert.isAtMost(client.writableLength, 1024 * 1024 + 16)
    }).pipe(Effect.scoped))

  it.live("drops the datagrams for a peer whose tunnel stops reading, rather than holding them all", () =>
    Effect.gen(function*() {
      const tunnels: Array<Duplex> = []
      const way = yield* UdpAssociation.throughTunnels(() =>
        Effect.sync(() => {
          const socket = stalled()
          tunnels.push(socket)
          return { socket, rest: new Uint8Array(0) }
        })
      )
      way.send(large(9))
      yield* eventually(() => tunnels.length === 1)
      for (let count = 0; count < 100; count++) way.send(large(9))
      const [tunnel] = tunnels
      assert.isDefined(tunnel)
      assert.isAbove(tunnel.writableLength, 1024 * 1024)
      assert.isAtMost(tunnel.writableLength, bound)
    }).pipe(Effect.scoped))
})
