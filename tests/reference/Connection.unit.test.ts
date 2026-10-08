// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schedule } from "effect"
import { connect, createServer, type Socket } from "node:net"
import { endsOf, key, ownedHere } from "./Connection.ts"

/** Two servers on free ports of 127.0.0.1, and a connection to the first, while the scope is open. */
const connected = Effect.acquireRelease(
  Effect.promise(async () => {
    const accepted: Array<Socket> = []
    const servers = [0, 1].map(() => createServer((socket) => accepted.push(socket)))
    const ports = await Promise.all(servers.map((server) =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          resolve(typeof address === "object" && address !== null ? address.port : 0)
        })
      })
    ))
    const client = await new Promise<Socket>((resolve) => {
      const socket = connect(ports[0] ?? 0, "127.0.0.1", () => resolve(socket))
    })
    return { servers, ports, client, accepted }
  }),
  ({ accepted, client, servers }) =>
    Effect.sync(() => {
      client.destroy()
      for (const socket of accepted) socket.destroy()
      for (const server of servers) server.close()
    })
)

describe("Connection", () => {
  it.live("gives a connection the same ends from either side", () =>
    Effect.gen(function*() {
      const { accepted, client } = yield* connected
      yield* Effect.sync(() => accepted.length).pipe(
        Effect.repeat({ until: (count) => count === 1, schedule: Schedule.spaced("10 millis") })
      )
      assert.strictEqual(key(endsOf(client, "client")), key(endsOf(accepted[0] ?? client, "server")))
    }))

  // Which process holds a connection is read from Linux's /proc.
  it.live.skipIf(process.platform !== "linux")(
    "finds this process's end of a connection by both its ends, not its port alone",
    () =>
      Effect.gen(function*() {
        const { client, ports } = yield* connected
        const ends = endsOf(client, "client")
        assert.isTrue(ownedHere(ends))
        assert.isFalse(ownedHere({ ...ends, server: { ...ends.server, port: ports[1] ?? 0 } }))
        assert.isFalse(ownedHere({ ...ends, client: { ...ends.client, address: "127.0.0.2" } }))
      })
  )
})
