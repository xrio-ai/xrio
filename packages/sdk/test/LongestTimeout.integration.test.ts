// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { timeoutMsLimits } from "@xrio/contract"
import { Cause, Effect, Exit } from "effect"
import { clients, standIn } from "./StandIn.ts"

// A request given the longest time the contract allows answers at its
// deadline, and a little after, as the Engine makes and sends its answer once
// the time is up. Node's HTTP client gives up on an answer whose headers have
// not come in five minutes, whatever the request's time, so the longest time
// must leave room under it for that answer. Run here against a stand-in
// Engine, since the wait is the client's, not the Engine's; it takes as long
// as the longest time itself, so the root's Vitest configuration starts this
// file before the other integration files, to run beside them.

/**
 * How long after the deadline the stand-in answers: as an Engine's answer
 * comes once the time is up. Two seconds, so that with a longest time of five
 * minutes, as before, the answer comes after Node's client has given up,
 * which it does between 300 and 301 s after the request is sent.
 */
const pastDeadlineMs = 2_000

const pageMeta = { status: 200, verdict: "ok", mode: "headless", session: { id: "s1", os: "windows" }, attempts: 1 }

/** A Search's answer, with one result. */
const answer = JSON.stringify({
  data: {
    results: [{ position: 1, url: "https://example.com/", title: "Example" }],
    peopleAlsoAsk: [],
    relatedSearches: []
  },
  meta: {
    requestId: "r1",
    backend: "example",
    pages: [pageMeta],
    timingsMs: { total: timeoutMsLimits.maximum },
    cost: { bytes: 100, browserMs: 0 }
  }
})

/** The field `name` of a request's body, or nothing when the body is no object. */
const fieldOf = (body: unknown, name: string): unknown =>
  typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined

/** An answer's results' URLs. */
const urlsOf = (got: { readonly data: { readonly results: ReadonlyArray<{ readonly url: string }> } }) =>
  got.data.results.map((result) => result.url)

/**
 * The Effect client's outcome: its results' URLs, or what it failed with, so
 * that a failure shows each client's.
 */
const outcome = (exit: Exit.Exit<Parameters<typeof urlsOf>[0], unknown>) =>
  Exit.isSuccess(exit) ? urlsOf(exit.value) : String(Cause.squash(exit.cause))

describe("The SDK's clients on Node", () => {
  it.live(
    "receive the answer to a Search given the longest time, which comes at its deadline",
    () =>
      Effect.gen(function*() {
        // What each request was, as the stand-in received it: its method, its
        // path, the query that names its client, and its `timeoutMs`.
        const received: Array<ReadonlyArray<unknown>> = []
        const url = yield* standIn((request, body, response) => {
          const sent: unknown = JSON.parse(body)
          received.push([request.method, request.url, fieldOf(sent, "query"), fieldOf(sent, "timeoutMs")])
          setTimeout(() => {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(answer)
          }, timeoutMsLimits.maximum + pastDeadlineMs)
        })
        const [client, promised] = yield* clients(url)
        const timeoutMs = timeoutMsLimits.maximum
        // Both at once, so that the test waits the longest time once.
        const outcomes = yield* Effect.all(
          [
            Effect.map(Effect.exit(client.search({ query: "effect", timeoutMs })), outcome),
            // The Promise client's outcome likewise: what it rejected with, when it did.
            Effect.promise(() =>
              promised.search({ query: "promise", timeoutMs }).then(urlsOf, (rejection: unknown) => String(rejection))
            )
          ],
          { concurrency: "unbounded" }
        )
        assert.deepStrictEqual(outcomes, [["https://example.com/"], ["https://example.com/"]])
        assert.sameDeepMembers(received, [
          ["POST", "/v1/search", "effect", timeoutMsLimits.maximum],
          ["POST", "/v1/search", "promise", timeoutMsLimits.maximum]
        ])
      }).pipe(Effect.scoped),
    { timeout: timeoutMsLimits.maximum + 60_000 }
  )
})
