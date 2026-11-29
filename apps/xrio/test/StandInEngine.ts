// SPDX-License-Identifier: AGPL-3.0-only
import { FetchResponse } from "@xrio/contract"
import { listen } from "@xrio/engine/test/Servers"
import { Effect, Schema } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

/**
 * A stand-in of an Engine on 127.0.0.1, closed with the scope, that answers
 * every request with `answer`, given the request and its body: for answers
 * an Engine without a browser cannot give, such as a fetched page, or that
 * no Engine of this version gives, such as an error of a newer one. Gives
 * its URL and the requests it took, each its method, path and body as JSON.
 */
export const standIn = (answer: (request: IncomingMessage, response: ServerResponse) => void) =>
  Effect.gen(function*() {
    const taken: Array<{ readonly method: string; readonly path: string; readonly body: unknown }> = []
    const server = createServer((request, response) => {
      let body = ""
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8")
      })
      request.on("end", () => {
        taken.push({
          method: request.method ?? "",
          path: request.url ?? "",
          body: body === "" ? null : JSON.parse(body)
        })
        answer(request, response)
      })
    })
    const port = yield* listen(server, new Set())
    return { url: `http://127.0.0.1:${port}`, taken }
  })

/** A page an Engine fetched, as its REST API answers it. */
export const fetched = Schema.encodeSync(FetchResponse)(
  Schema.decodeUnknownSync(FetchResponse)({
    data: { url: "https://a.test/", markdown: "# Rivers\n\nThe river runs to the sea.", text: "Rivers" },
    meta: {
      requestId: "the Engine's request",
      status: 200,
      verdict: "ok",
      mode: "headless",
      session: { id: "s1", os: "linux", exitCountry: "US" },
      cached: false,
      attempts: 1,
      timingsMs: { total: 10 },
      cost: { bytes: 100, browserMs: 40, llmTokens: 0, price: 0 }
    }
  })
)
