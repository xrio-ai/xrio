// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { CrawlDelivery, webhookHeaders } from "@xrio/contract"
import { Duration, Effect, FileSystem, Schema, Stream } from "effect"
import { makeReceiver, signedWell } from "./WebhookReceiver.ts"
import { secretText, start } from "./WebhookSenderProcess.ts"

const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(CrawlDelivery))

/** Waits, on the live clock, until `done` holds, for 30 seconds at most. */
const until = (done: () => boolean) =>
  Effect.gen(function*() {
    while (!done()) yield* Effect.sleep(Duration.millis(20))
  }).pipe(Effect.timeout("30 seconds"))

layer(NodeServices.layer, { excludeTestServices: true })("WebhookSender, across Engines", (it) => {
  it.effect(
    "sends each of a Crawl's events at least once, in order, after its Engine was killed during a try",
    () =>
      Effect.gen(function*() {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        // The first try of the third delivery is held unanswered, as the Engine that sent it is killed.
        let thirdHeld = false
        const { port, received } = yield* makeReceiver((request) => {
          const third = String(request.headers[webhookHeaders.id]).endsWith("_3")
          if (!third || thirdHeld) return 204
          thirdHeld = true
          return { release: new Promise<number>(() => {}) }
        })

        // The first Engine crawls the site's three pages and sends their ends, and is killed sending the third's.
        const crawl = yield* Effect.scoped(Effect.gen(function*() {
          const engine = yield* start(directory, ["submit", `http://127.0.0.1:${port}/hook`])
          const [line] = yield* engine.lines.pipe(Stream.take(1), Stream.runCollect)
          yield* until(() => thirdHeld)
          yield* engine.handle.kill({ killSignal: "SIGKILL" })
          return (line ?? "").replace(/^crawl /, "")
        }))
        assert.strictEqual(received.length, 3)

        // The next Engine takes the third up once its lease has run out, as a failed try, and sends the rest.
        yield* Effect.scoped(Effect.gen(function*() {
          yield* start(directory, ["resume"])
          yield* until(() => received.length === 5)
        }))

        // Each event at least once, in order, the third twice, each try under the same id, and signed.
        assert.deepStrictEqual(
          received.map((request) => request.headers[webhookHeaders.id]),
          [1, 2, 3, 3, 4].map((sequence) => `${crawl}_${sequence}`)
        )
        assert.isTrue(received.every((request) => signedWell(request, secretText)))
        const events = received.map((request) => decodeDelivery(request.body.toString("utf8")).event)
        assert.deepStrictEqual(events.map((event) => [event.type, event.sequence]), [
          ["crawlPageEnded", 1],
          ["crawlPageEnded", 2],
          ["crawlPageEnded", 3],
          ["crawlPageEnded", 3],
          ["jobEnded", 4]
        ])
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )
})
