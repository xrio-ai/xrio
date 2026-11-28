// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Queue } from "effect"

/**
 * A DevTools client of the raw CDP endpoint at `url`, on a WebSocket, as
 * Playwright's or Node's own is: no `Origin`, `key` in `Authorization`, and
 * `headers` too when given. Gives its socket once open and each message it
 * reads, in order, and the code and reason its WebSocket closes with; fails
 * if the endpoint refuses it. Closed when the scope closes.
 */
export const cdpClient = (url: string, key: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function*() {
    const messages = yield* Queue.unbounded<string>()
    const closed = yield* Deferred.make<{ readonly code: number; readonly reason: string }>()
    const socket = yield* Effect.acquireRelease(
      Effect.callback<WebSocket, string>((resume) => {
        const opened = new WebSocket(url, { headers: { ...headers, authorization: `Bearer ${key}` } })
        opened.addEventListener("open", () => resume(Effect.succeed(opened)))
        opened.addEventListener("error", () => resume(Effect.fail("The endpoint refused the WebSocket")))
        opened.addEventListener("message", (event) => {
          Queue.offerUnsafe(messages, String(event.data))
        })
        opened.addEventListener("close", (event) => {
          Deferred.doneUnsafe(closed, Effect.succeed({ code: event.code, reason: event.reason }))
        })
      }),
      (opened) => Effect.sync(() => opened.close())
    )
    return {
      socket,
      /** The code its WebSocket closed with, once it closes. */
      closed: Effect.map(Deferred.await(closed), ({ code }) => code),
      /** The code and the reason its WebSocket closed with, once it closes. */
      closedWith: Deferred.await(closed),
      /** Sends a command and gives the next message read, its answer when nothing else comes first. */
      call: (id: number, method: string, params: object = {}, sessionId?: string) =>
        Effect.andThen(
          Effect.sync(() =>
            socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
          ),
          Queue.take(messages)
        ),
      /** The next message read. */
      next: Queue.take(messages)
    }
  })
