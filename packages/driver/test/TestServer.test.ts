// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { connect } from "node:net"
import { unusedPort } from "./TestServer.ts"

/** Why connecting to `port` of the loopback fails, or undefined when it connects. */
const connectFailure = (port: number) =>
  Effect.callback<string | undefined>((resume) => {
    const socket = connect(port, "127.0.0.1")
    socket.once("connect", () => {
      socket.destroy()
      resume(Effect.succeed(undefined))
    })
    socket.once("error", (error: NodeJS.ErrnoException) => resume(Effect.succeed(error.code)))
    return Effect.sync(() => socket.destroy())
  })

/** The range Linux gives a port from to a listener or a connection that asks for any. */
const ephemeralPorts = Effect.promise(() => readFile("/proc/sys/net/ipv4/ip_local_port_range", "utf8")).pipe(
  Effect.map((range) => range.trim().split(/\s+/).map(Number))
)

describe("unusedPort", () => {
  it.live("refuses connections", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* connectFailure(unusedPort), "ECONNREFUSED")
    }))

  it.live.skipIf(process.platform !== "linux")(
    "is outside the range the system gives free ports from",
    () =>
      Effect.gen(function*() {
        const range = yield* ephemeralPorts
        assert.isTrue(range.length === 2 && range.every(Number.isInteger), `read ${range.join(" ")}`)
        const [first = 0, last = 0] = range
        assert.isFalse(unusedPort >= first && unusedPort <= last, `${unusedPort} in ${first} to ${last}`)
      })
  )
})
