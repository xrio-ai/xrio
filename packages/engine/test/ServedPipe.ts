// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer } from "node:net"

/**
 * A named pipe of the test's own at `\\.\pipe\<name>`, served by Node's `net`
 * in this process for the scope, with how many connections it has taken; its
 * failure to listen fails it at once.
 */
export const servedPipe = (name: string) =>
  Effect.gen(function*() {
    let connections = 0
    const server = createServer((socket) => {
      connections++
      socket.on("error", () => undefined)
      socket.end()
    })
    yield* Effect.acquireRelease(
      Effect.callback<void, Error>((resume) => {
        server.once("error", (error) => resume(Effect.fail(error)))
        server.listen(`\\\\.\\pipe\\${name}`, () => resume(Effect.void))
      }),
      () =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void))
        })
    )
    return { connections: () => connections }
  })
