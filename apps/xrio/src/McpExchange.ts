// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Redacted } from "effect"
import { request } from "node:http"
import type * as Finder from "./Finder.ts"
import * as Mcp from "./Mcp.ts"
import * as McpRelay from "./McpRelay.ts"

/**
 * The longest answer the relay reads of one message: 128 MiB, room for a
 * result with one Screenshot, whose base64 is at most 64 Mi characters
 * (`maxScreenshotLength`), and its text. A longer one, as a Fetch of several
 * URLs each with its Screenshot can give, is stopped as it passes the bound,
 * and its request answered with a JSON-RPC error that names it.
 */
const maxAnswerBytes = 128 * 2 ** 20

/**
 * How the relay reaches the Engine `found` at its `/mcp`: by `node:http` with
 * an agent of its own, as the finder asks for the Engine's proof, so that no
 * proxy the environment names carries the key. The key goes to the found
 * Engine's loopback URL alone, set on the request and not among the options
 * `NODE_DEBUG=net` writes, once the look has proven the Engine holds it; it
 * goes on a new connection after the proof, where what receives it may be
 * another process, a stated limit. An answer is read whole, up to `maxBytes`,
 * `maxAnswerBytes` but in a test. A failure before the request's connection is
 * made is one the message cannot have reached the Engine by, and one after it
 * may have.
 */
export const exchangeWith = (found: Finder.FoundEngine, maxBytes: number = maxAnswerBytes): McpRelay.Exchange => {
  const send = Effect.fn("McpExchange.send")(function*(
    method: "POST" | "DELETE",
    body: string | undefined,
    headers: Readonly<Record<string, string>>
  ) {
    return yield* Effect.callback<McpRelay.Answer, McpRelay.EngineGone | McpRelay.AnswerTooLong>((resume) => {
      let connected = false
      const outgoing = request(new URL(Mcp.path, found.url), { method, agent: false }, (response) => {
        const chunks: Array<Buffer> = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) {
            outgoing.destroy()
            resume(Effect.fail(new McpRelay.AnswerTooLong({ maxBytes })))
          } else {
            chunks.push(chunk)
          }
        })
        response.on("end", () => {
          const answerHeaders: Record<string, string | undefined> = {}
          for (const [name, value] of Object.entries(response.headers)) {
            answerHeaders[name] = Array.isArray(value) ? value.join(", ") : value
          }
          resume(Effect.succeed({
            status: response.statusCode ?? 502,
            headers: answerHeaders,
            body: Buffer.concat(chunks).toString("utf8")
          }))
        })
        response.on(
          "error",
          (cause) => resume(Effect.fail(new McpRelay.EngineGone({ reason: cause.message, mayHaveArrived: true })))
        )
      })
      outgoing.on("socket", (socket) => socket.once("connect", () => connected = true))
      outgoing.on(
        "error",
        (cause) => resume(Effect.fail(new McpRelay.EngineGone({ reason: cause.message, mayHaveArrived: connected })))
      )
      outgoing.setHeader("authorization", `Bearer ${Redacted.value(found.key)}`)
      outgoing.setHeader("accept", "application/json, text/event-stream")
      if (body !== undefined) outgoing.setHeader("content-type", "application/json")
      for (const [name, value] of Object.entries(headers)) outgoing.setHeader(name, value)
      outgoing.end(body)
      return Effect.sync(() => outgoing.destroy())
    })
  })
  return {
    post: (body, headers) => send("POST", body, headers),
    delete: (headers) => send("DELETE", undefined, headers),
    engine: { pid: found.pid, url: found.url, instance: found.instance }
  }
}
