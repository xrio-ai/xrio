// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Context, Effect, FileSystem, Layer, type Path, type Scope } from "effect"
import * as Cache from "../src/Cache.ts"
import * as Storage from "../src/Storage.ts"
import { named } from "./CacheKeys.ts"
import { removals } from "./CacheLog.ts"
import { newStateDirectory } from "./Paths.ts"
import { processorTimePerRun } from "./ProcessorTime.ts"
import { hour } from "./WallClock.ts"

/** Runs a test with this machine's file system, closing what it opened. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

// A ratio of processor times, run in a project of its own, after the unit
// tests and with nothing beside it, as vitest.config.ts says.
describe("Cache", () => {
  it.effect(
    "looks for results to lower in a few times a plain read's processor time, however their keys are ordered",
    () =>
      run(Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        // 50,000 results kept an hour, under keys made as the cache makes them,
        // whose order has nothing to do with the order they are stored in.
        const count = 50_000
        yield* storage.sql.withTransaction(Effect.gen(function*() {
          for (let start = 0; start < count; start += 500) {
            const rows = Arr.makeBy(Math.min(500, count - start), (offset) => ({
              key: named({ url: `https://example.com/${start + offset}` }).key,
              stored_at: 0,
              expires_at: hour
            }))
            yield* storage.sql`INSERT INTO cache_entries ${storage.sql.insert(rows)}`
          }
        }))
        const removed = yield* removals
        // The first pass of a cache given a longer time to keep results than
        // any result has: nothing to lower, nothing expired and no folder, so
        // it is the look for results to lower. And a plain read of the same
        // rows, in the order they are stored in, testing the same two columns.
        const pass = Effect.scoped(Effect.gen(function*() {
          yield* removed.logging(
            Cache.layer(directory, { keepCachedForMs: 10 * hour }).pipe(
              Layer.provide(Layer.succeed(Storage.Storage, storage)),
              Layer.build
            )
          )
          assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
        }))
        const plainRead = storage.sql`SELECT COUNT(*) AS longer FROM cache_entries
          WHERE expires_at > stored_at + ${10 * hour}`
        // The processor time this process spends on a run, which waiting for
        // a processor on a busy machine does not add to, read over enough runs
        // to outlast Windows' clock tick, and each one's fastest of three,
        // taken in turn, which leaves out one slowed by a garbage collection or
        // a cold page cache.
        const fastest = { pass: Number.POSITIVE_INFINITY, plainRead: Number.POSITIVE_INFINITY }
        for (let round = 0; round < 3; round++) {
          fastest.pass = Math.min(fastest.pass, yield* processorTimePerRun(pass))
          fastest.plainRead = Math.min(fastest.plainRead, yield* processorTimePerRun(plainRead))
        }
        // Walking the rows in the order they are stored in, the look takes
        // 1.31 to 1.35 times as long as the plain read in the CI runner's
        // image on an AMD EPYC 9455, alone and beside 16 busy processes; 1.25
        // to 1.34 on an AMD Ryzen 9 5900HX; 1.15 to 1.55 on a hosted Windows
        // runner; and 1.21 to 2.36 on an Apple M2 Pro, alone and beside 20
        // busy processes. Walking them in the order of their keys, which are
        // digests, jumps across the table, as the look first did: 11.9 to
        // 12.4, 13.7 to 14.3, 22.0 to 28.1 and 11.8 to 13.5 times. The bound
        // is more than twice the first and less than half the second.
        assert.isBelow(fastest.pass / fastest.plainRead, 5, JSON.stringify(fastest))
      })),
    { timeout: 120_000 }
  )
})
