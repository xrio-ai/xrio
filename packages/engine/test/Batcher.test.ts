// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { assert, describe, it } from "@effect/vitest"
import { BatchRequest, maxFetchUrls } from "@xrio/contract"
import { Context, Effect, Layer, Schema } from "effect"
import * as Batcher from "../src/Batcher.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"

/** A Batcher on a job queue in memory that fetches no page, so that each stays queued. */
const idleBatcher = Batcher.layer.pipe(
  Layer.provide(JobQueue.layer({ handlers: [], concurrency: 0 })),
  Layer.provide(Storage.layerMemory),
  Layer.build,
  Effect.map(Context.get(Batcher.Batcher))
)

const urls = (count: number) => Array.from({ length: count }, (_, index) => `https://site${index}.example/`)

describe("Batcher.pages", () => {
  it.live("reads a Batch's pages a part at a time, each of at most the pages one Fetch takes, in URL order", () =>
    Effect.gen(function*() {
      const batcher = yield* idleBatcher
      const batch = yield* batcher.submit(
        Schema.decodeUnknownSync(BatchRequest)({ urls: urls(2 * maxFetchUrls + 5) })
      )
      const parts = []
      const nexts = []
      let after: number | undefined
      while (true) {
        const part = yield* batcher.pages(batch, after === undefined ? {} : { after })
        parts.push(part.pages.map((page) => page.url))
        nexts.push(part.next)
        if (part.next === undefined) break
        after = part.next
      }
      assert.deepStrictEqual(parts.map((part) => part.length), [maxFetchUrls, maxFetchUrls, 5])
      assert.deepStrictEqual(nexts, [maxFetchUrls - 1, 2 * maxFetchUrls - 1, undefined])
      assert.deepStrictEqual(parts.flat(), urls(2 * maxFetchUrls + 5))
    }))

  it.live("gives no next part after a Batch's last page, and an empty part past it", () =>
    Effect.gen(function*() {
      const batcher = yield* idleBatcher
      const batch = yield* batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: urls(maxFetchUrls) }))
      const whole = yield* batcher.pages(batch)
      assert.strictEqual(whole.pages.length, maxFetchUrls)
      assert.isUndefined(whole.next)
      assert.deepStrictEqual(yield* batcher.pages(batch, { after: maxFetchUrls - 1 }), { pages: [] })
    }))
})
