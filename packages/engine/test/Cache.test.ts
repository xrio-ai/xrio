// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  type Path,
  PlatformError,
  Ref,
  Scope
} from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { createHash } from "node:crypto"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Blocked, type FetchResponse, type Verdict } from "xrio-contract"
import * as Cache from "../src/Cache.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import * as Storage from "../src/Storage.ts"
import { named, request } from "./CacheKeys.ts"
import { removals } from "./CacheLog.ts"
import { countingStatements, findNewer, migrateAsNewer, passesOf, readAsNewer } from "./NewerEngine.ts"
import { newStateDirectory, openedStateDirectory } from "./Paths.ts"
import { floorFor } from "./SmallDisk.ts"
import { hour, stepWallClockBack, withWallTime } from "./WallClock.ts"

/** A live result with `verdict`, as a Fetch that loaded its page returns it. */
const loaded = (verdict: Verdict, requestId: string): FetchResponse => ({
  data: { url: "https://example.com/article", markdown: `# Loaded for ${requestId}` },
  meta: {
    requestId,
    status: 200,
    verdict,
    mode: "headless",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 1_200 },
    cost: { bytes: 52_000, browserMs: 1_100 }
  }
})

/**
 * A cache in a new state directory, with its Storage there, and a Fetch
 * through it that counts its live loads: each loads a page whose Verdict is
 * `verdict`, and is given its own id.
 */
const setUp = (settings: Cache.CacheSettings = {}) =>
  Effect.gen(function*() {
    const directory = yield* newStateDirectory
    const cache = yield* open(directory, settings)
    return { directory, ...(yield* fetchingThrough(cache)) }
  })

/** The cache in `directory`, with its Storage, open until the scope closes. */
const open = (directory: string, settings: Cache.CacheSettings = {}) =>
  Cache.layer(directory, settings).pipe(
    Layer.provide(Storage.layer(directory)),
    Layer.build,
    Effect.map(Context.get(Cache.Cache))
  )

/**
 * The cache in `directory` with `settings`, open while `effect` runs, once its
 * first pass has ended, whose summary `effect` gets with the Fetch through it.
 */
const whileOpen = <E>(
  directory: string,
  removed: Effect.Success<typeof removals>,
  settings: Cache.CacheSettings,
  effect: (
    through: Through,
    firstPass: Effect.Success<Effect.Success<typeof removals>["next"]>
  ) => Effect.Effect<unknown, E, FileSystem.FileSystem | Path.Path>
) =>
  Effect.scoped(Effect.gen(function*() {
    const through = yield* fetchingThrough(yield* removed.logging(open(directory, settings)))
    yield* effect(through, yield* removed.next)
  }))

/** Fetches through `cache`, counting the live loads, which give a page of the Verdict asked for. */
const fetchingThrough = (cache: Cache.Cache["Service"]) =>
  Effect.gen(function*() {
    const loads = yield* Ref.make(0)
    let ids = 0
    const fetch = (
      fields: Readonly<Record<string, unknown>> = {},
      live: (requestId: string) => Effect.Effect<FetchResponse, Blocked> = (requestId) =>
        Effect.succeed(loaded("ok", requestId)),
      // What happens between the Fetch's start and its look into the cache.
      meanwhile: Effect.Effect<void> = Effect.void
    ) =>
      Effect.gen(function*() {
        const requestId = `request-${++ids}`
        const elapsed = yield* Stopwatch.start
        yield* meanwhile
        return yield* cache.through(
          request(fields),
          { requestId, elapsed },
          Effect.andThen(Ref.update(loads, (count) => count + 1), live(requestId))
        )
      })
    return { fetch, loads: Ref.get(loads) }
  })

/** A Fetch through a cache, with the count of its live loads, as `fetchingThrough` gives them. */
type Through = Effect.Success<ReturnType<typeof fetchingThrough>>

const minute = 60_000

/** A live load of an empty page, which is a result whose Verdict is not ok. */
const empty = (requestId: string) => Effect.succeed(loaded("empty", requestId))

/** A live load the site refused. */
const blocked = () =>
  Effect.fail(new Blocked({ message: "The site refused the page", verdict: "blocked", status: 403, attempts: 1 }))

/** What `effect` gives, with the warnings it logged. */
const logging = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const messages: Array<string> = []
    const logger = Logger.make((options) => {
      messages.push(String(options.message))
    })
    const value = yield* effect.pipe(Effect.provide(Logger.layer([logger])))
    return { value, messages }
  })

/** What the cache keeps in `directory`: the files in its folder and the keys in its index, each sorted. */
const keptIn = (directory: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const files = (yield* fileSystem.exists(`${directory}/cache`))
      ? (yield* fileSystem.readDirectory(`${directory}/cache`)).toSorted()
      : []
    const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
    const rows = yield* sql<{ readonly key: string }>`SELECT key FROM cache_entries ORDER BY key`
    return { files, keys: rows.map((row) => row.key) }
  }).pipe(Effect.scoped)

/** This machine's file system, with `changes` made to some of its operations. */
const changedFileSystem = (
  changes: (fileSystem: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>
) =>
  Effect.map(FileSystem.FileSystem, (fileSystem) => FileSystem.FileSystem.of({ ...fileSystem, ...changes(fileSystem) }))

/** Runs a test with this machine's file system, closing what it opened. */
const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("Cache", () => {
  it.effect("with the default maximum age of 0, loads every page live and keeps nothing", () =>
    run(Effect.gen(function*() {
      const { directory, fetch, loads } = yield* setUp()
      const first = yield* fetch()
      const second = yield* fetch()
      assert.strictEqual(yield* loads, 2)
      assert.isFalse(first.meta.cached)
      assert.isFalse(second.meta.cached)
      assert.notProperty(second.meta, "ageMs")
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(`${directory}/cache`))
    })))

  it.effect("with a maximum age of 0, reads nothing that a request with a maximum age above 0 cached", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: 10 * minute })
      const live = yield* fetch({ maxAgeMs: 0 })
      const unnamed = yield* fetch()
      assert.strictEqual(yield* loads, 3)
      assert.isFalse(live.meta.cached)
      assert.isFalse(unnamed.meta.cached)
    })))

  it.effect("keeps a fresh read in place of the result kept for the same request, so that the next request that allows a maximum age takes it", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      // A read kept for 10 minutes, as an agent's first read of a page that came back thin.
      const thin = yield* fetch({ maxAgeMs: 10 * minute })
      yield* TestClock.adjust(minute)
      // A fresh read of the same request: live, as before, and now kept in place of the first.
      const fresh = yield* fetch({ maxAgeMs: 0 })
      assert.isFalse(fresh.meta.cached)
      assert.notDeepEqual(fresh.data, thin.data)
      yield* TestClock.adjust(minute)
      const plain = yield* fetch({ maxAgeMs: 10 * minute })
      assert.isTrue(plain.meta.cached)
      assert.deepStrictEqual(plain.data, fresh.data)
      assert.strictEqual(plain.meta.ageMs, minute)
      // A request that names no maximum age, under the Engine's own of 0, is a fresh read too.
      const unnamed = yield* fetch()
      assert.isTrue((yield* fetch({ maxAgeMs: 10 * minute })).meta.cached)
      assert.deepStrictEqual((yield* fetch({ maxAgeMs: 10 * minute })).data, unnamed.data)
      assert.strictEqual(yield* loads, 3)
    })))

  it.effect("leaves the result kept for a request as it was after a fresh read that is blocked, fails or reads an empty page", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      const kept = yield* fetch({ maxAgeMs: 10 * minute })
      yield* TestClock.adjust(minute)
      assert.strictEqual((yield* Effect.flip(fetch({ maxAgeMs: 0 }, blocked)))._tag, "Blocked")
      assert.strictEqual((yield* fetch({ maxAgeMs: 0 }, empty)).meta.verdict, "empty")
      yield* TestClock.adjust(minute)
      const after = yield* fetch({ maxAgeMs: 10 * minute })
      assert.isTrue(after.meta.cached)
      assert.deepStrictEqual(after.data, kept.data)
      // Its stored time as it was: two minutes old, not one.
      assert.strictEqual(after.meta.ageMs, 2 * minute)
      assert.strictEqual(yield* loads, 3)
    })))

  it.effect("keeps no fresh read of a request whose result's file is gone, as after the cache's folder was removed to empty it", () =>
    run(Effect.gen(function*() {
      const { directory, fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: 10 * minute })
      yield* (yield* FileSystem.FileSystem).remove(`${directory}/cache`, { recursive: true })
      yield* fetch({ maxAgeMs: 0 })
      // The emptied cache stays empty: the next request that allows a maximum age loads live.
      assert.deepStrictEqual((yield* keptIn(directory)).files, [])
      assert.isFalse((yield* fetch({ maxAgeMs: 10 * minute })).meta.cached)
      assert.strictEqual(yield* loads, 3)
    })))

  it.effect("leaves the result kept as it was, with its age, when a fresh read cannot be written in its place", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      let failing = false
      const changed = yield* changedFileSystem((real) => ({
        rename: (from, to) =>
          failing
            ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: to
              })
            )
            : real.rename(from, to)
      }))
      const cache = yield* open(directory).pipe(Effect.provideService(FileSystem.FileSystem, changed))
      const { fetch, loads } = yield* fetchingThrough(cache)
      const kept = yield* fetch({ maxAgeMs: 10 * minute })
      yield* TestClock.adjust(minute)
      failing = true
      const fresh = yield* logging(fetch({ maxAgeMs: 0 }))
      failing = false
      assert.isFalse(fresh.value.meta.cached)
      assert.deepStrictEqual(fresh.messages, ["The fresh read could not replace the cached result"])
      yield* TestClock.adjust(minute)
      const after = yield* fetch({ maxAgeMs: 10 * minute })
      assert.isTrue(after.meta.cached)
      assert.deepStrictEqual(after.data, kept.data)
      assert.strictEqual(after.meta.ageMs, 2 * minute)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("leaves the result kept as it was, with its age, when a fresh read is interrupted while its file is written", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const renaming = yield* Deferred.make<void>()
      let pausing = false
      // A rename that waits for good once the fresh read starts it: its Fetch is interrupted there, as when the
      // client that asked for it goes away, after its row was indexed and before its file is in place.
      const changed = yield* changedFileSystem((real) => ({
        rename: (from, to) =>
          pausing ? Deferred.succeed(renaming, undefined).pipe(Effect.andThen(Effect.never)) : real.rename(from, to)
      }))
      const cache = yield* open(directory).pipe(Effect.provideService(FileSystem.FileSystem, changed))
      const { fetch, loads } = yield* fetchingThrough(cache)
      const kept = yield* fetch({ maxAgeMs: 10 * minute })
      yield* TestClock.adjust(minute)
      pausing = true
      const fresh = yield* Effect.forkChild(fetch({ maxAgeMs: 0 }))
      yield* Deferred.await(renaming)
      yield* Fiber.interrupt(fresh)
      pausing = false
      yield* TestClock.adjust(minute)
      const after = yield* fetch({ maxAgeMs: 10 * minute })
      assert.isTrue(after.meta.cached)
      assert.deepStrictEqual(after.data, kept.data)
      assert.strictEqual(after.meta.ageMs, 2 * minute)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("keeps the result another Fetch kept while a fresh read's write was under way, when that write then fails", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const renaming = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      let pausing = false
      // The fresh read's rename waits until the other Fetch has kept its result, and then fails.
      const changed = yield* changedFileSystem((real) => ({
        rename: (from, to) => {
          if (!pausing) return real.rename(from, to)
          pausing = false
          return Deferred.succeed(renaming, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "rename",
                pathOrDescriptor: to
              })
            ))
          )
        }
      }))
      const cache = yield* open(directory, { keepCachedForMs: 10 * minute }).pipe(
        Effect.provideService(FileSystem.FileSystem, changed)
      )
      const { fetch } = yield* fetchingThrough(cache)
      yield* fetch({ maxAgeMs: hour })
      yield* TestClock.adjust(minute)
      pausing = true
      const fresh = yield* Effect.forkChild(logging(fetch({ maxAgeMs: 0 })))
      yield* Deferred.await(renaming)
      // A minute later, another Fetch finds the fresh read's row with the older file, loads the page and keeps it.
      yield* TestClock.adjust(minute)
      const other = yield* fetch({ maxAgeMs: hour })
      assert.isFalse(other.meta.cached)
      yield* Deferred.succeed(resume, undefined)
      assert.deepStrictEqual((yield* Fiber.join(fresh)).messages, [
        "The fresh read could not replace the cached result"
      ])
      // Nine minutes after the other Fetch kept its result, within its 10, and past the first result's.
      yield* TestClock.adjust(9 * minute)
      const after = yield* fetch({ maxAgeMs: hour })
      assert.isTrue(after.meta.cached)
      assert.deepStrictEqual(after.data, other.data)
      assert.strictEqual(after.meta.ageMs, 9 * minute)
    })))

  it.effect("keeps no fresh read of a request no result is kept for, nor one of a request whose result has expired", () =>
    run(Effect.gen(function*() {
      const { directory, fetch, loads } = yield* setUp({ keepCachedForMs: 10 * minute })
      // As a Search's results pages and a Map's pages are read, each with a maximum age of 0.
      yield* fetch({ maxAgeMs: 0 })
      yield* fetch({ maxAgeMs: 0, fullPage: true })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
      assert.isFalse((yield* fetch({ maxAgeMs: 10 * minute, fullPage: true })).meta.cached)
      // Kept, then past its time: a fresh read of it keeps nothing, so the next request loads live.
      yield* TestClock.adjust(10 * minute)
      yield* fetch({ maxAgeMs: 0, fullPage: true })
      assert.isFalse((yield* fetch({ maxAgeMs: 20 * minute, fullPage: true })).meta.cached)
      assert.strictEqual(yield* loads, 5)
    })))

  it.effect("times a cached result's Fetch on the monotonic clock, so that a step of the wall clock leaves it", () =>
    run(Effect.gen(function*() {
      const { fetch } = yield* setUp()
      yield* fetch({ maxAgeMs: 10 * minute })
      yield* TestClock.adjust(minute)
      const cached = yield* fetch(
        { maxAgeMs: 10 * minute },
        undefined,
        Effect.andThen(TestClock.adjust("300 millis"), stepWallClockBack)
      )
      assert.isTrue(cached.meta.cached)
      assert.strictEqual(cached.meta.timingsMs.total, 300)
    })))

  it.effect("returns a result cached within the maximum age, with its age, and loads live past it", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      const first = yield* fetch({ maxAgeMs: 10 * minute })
      assert.isFalse(first.meta.cached)

      yield* TestClock.adjust(4 * minute)
      const second = yield* fetch({ maxAgeMs: 10 * minute })
      assert.strictEqual(yield* loads, 1)
      assert.deepStrictEqual(second.data, first.data)
      assert.isTrue(second.meta.cached)
      assert.strictEqual(second.meta.ageMs, 4 * minute)
      // This Fetch's id and time; the load's status, Verdict, Mode and Session; and no cost.
      assert.strictEqual(second.meta.requestId, "request-2")
      assert.strictEqual(second.meta.timingsMs.total, 0)
      assert.deepStrictEqual(second.meta.cost, { bytes: 0, browserMs: 0 })
      assert.deepStrictEqual(
        [second.meta.status, second.meta.verdict, second.meta.mode, second.meta.session],
        [first.meta.status, first.meta.verdict, first.meta.mode, first.meta.session]
      )

      // At exactly the maximum age it is still taken; a millisecond past it, not.
      yield* TestClock.adjust(6 * minute)
      assert.strictEqual((yield* fetch({ maxAgeMs: 10 * minute })).meta.ageMs, 10 * minute)
      yield* TestClock.adjust(1)
      const third = yield* fetch({ maxAgeMs: 10 * minute })
      assert.strictEqual(yield* loads, 2)
      assert.isFalse(third.meta.cached)

      // The live result replaced the old one.
      yield* TestClock.adjust(minute)
      const fourth = yield* fetch({ maxAgeMs: 10 * minute })
      assert.strictEqual(yield* loads, 2)
      assert.strictEqual(fourth.meta.ageMs, minute)
      assert.deepStrictEqual(fourth.data, third.data)
    })))

  it.effect("reads and keeps nothing once a newer Engine has migrated the database, and loads live", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: 10 * minute })
      const files = yield* fileSystem.readDirectory(`${directory}/cache`)
      const rows = readAsNewer(directory, "SELECT key, stored_at, expires_at FROM cache_entries")
      assert.lengthOf(rows, 1)
      yield* migrateAsNewer(directory)
      yield* TestClock.adjust(minute)
      // Neither the cached result is read, nor the live one kept.
      const { value: live, messages } = yield* logging(fetch({ maxAgeMs: 10 * minute }))
      assert.isFalse(live.meta.cached)
      assert.strictEqual(yield* loads, 2)
      assert.isNotEmpty(messages)
      assert.deepStrictEqual(yield* fileSystem.readDirectory(`${directory}/cache`), files)
      assert.deepStrictEqual(readAsNewer(directory, "SELECT key, stored_at, expires_at FROM cache_entries"), rows)
    })))

  it.effect("removes nothing more once Storage finds a newer Engine's version of the database", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const counted = countingStatements(storage)
      const passes = passesOf("Cache.removeStale")
      // Forked from the case's own scope, so that a failure before its close below closes it too.
      const cache = yield* Scope.fork(yield* Scope.Scope)
      yield* Cache.layer(directory, { keepCachedForMs: hour }).pipe(
        Layer.provide(Layer.succeed(Storage.Storage, counted.storage)),
        Layer.buildWithScope(cache),
        Effect.provide(passes.layer)
      )
      // Its first removal, as it opens, and then its next an hour on, each counted once it has ended.
      yield* TestClock.adjust(minute)
      yield* passes.ended(1)
      const first = yield* counted.statements
      assert.isAbove(first, 0)
      yield* TestClock.adjust(hour)
      yield* passes.ended(2)
      const second = yield* counted.statements
      assert.isAbove(second, first)
      yield* findNewer(directory, storage)
      yield* TestClock.adjust(3 * hour)
      // Closed, so that any removal it had begun has ended before the count is read.
      yield* Scope.close(cache, Exit.void)
      assert.strictEqual(yield* counted.statements, second)
      assert.strictEqual(passes.count(), 2)
    })))

  it.effect("takes a result as old as each request allows, so a shorter maximum age loads live", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: 10 * minute })
      yield* TestClock.adjust(5 * minute)
      assert.isFalse((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.isTrue((yield* fetch({ maxAgeMs: 10 * minute })).meta.cached)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("applies the Engine's maximum age to a request that names none, and a request's own over it", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp({ maxAgeMs: 10 * minute })
      yield* fetch()
      yield* TestClock.adjust(minute)
      assert.isTrue((yield* fetch()).meta.cached)
      assert.isFalse((yield* fetch({ maxAgeMs: 0 })).meta.cached)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("refuses a maximum age that is not a whole number of milliseconds of at least 0", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      for (const maxAgeMs of [-1, 1.5, Number.NaN]) {
        const error = yield* Effect.flip(open(directory, { maxAgeMs }))
        assert.strictEqual(error._tag, "InvalidCacheSettings", String(maxAgeMs))
      }
    })))

  it.effect("refuses a time to keep results that is not a whole number of milliseconds from 0 to a century", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const century = 100 * 365 * 24 * hour
      for (const keepCachedForMs of [-1, 1.5, Number.NaN, Infinity, century + 1]) {
        const error = yield* Effect.flip(open(directory, { keepCachedForMs }))
        assert.strictEqual(error._tag, "InvalidCacheSettings", String(keepCachedForMs))
        assert.include(error.reason, "keepCachedForMs")
      }
      for (const keepCachedForMs of [0, century]) {
        yield* Effect.scoped(open(directory, { keepCachedForMs }))
      }
    })))

  it.effect("keeps a result for its time, then removes its file and its row, as it opens and every hour", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const removed = yield* removals
      const { fetch, loads } = yield* fetchingThrough(
        yield* removed.logging(open(directory, { keepCachedForMs: 90 * minute }))
      )
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
      const first = named({ url: "https://example.com/first" })
      const second = named({ url: "https://example.com/second" })
      yield* fetch({ url: "https://example.com/first", maxAgeMs: 24 * hour })

      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
      yield* fetch({ url: "https://example.com/second", maxAgeMs: 24 * hour })
      assert.isTrue((yield* fetch({ url: "https://example.com/first", maxAgeMs: 24 * hour })).meta.cached)
      assert.deepStrictEqual(yield* keptIn(directory), {
        files: [first.file, second.file].toSorted(),
        keys: [first.key, second.key].toSorted()
      })

      // The first expired at 90 minutes, the second expires at 150.
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [second.file], keys: [second.key] })
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("takes no result past its time, though its file is still there until the next removal", () =>
    run(Effect.gen(function*() {
      const { directory, fetch, loads } = yield* setUp({ keepCachedForMs: 30 * minute })
      yield* fetch({ maxAgeMs: hour })
      yield* TestClock.adjust(30 * minute - 1)
      assert.isTrue((yield* fetch({ maxAgeMs: hour })).meta.cached)
      assert.deepStrictEqual((yield* keptIn(directory)).files, [named().file])
      yield* TestClock.adjust(1)
      assert.isFalse((yield* fetch({ maxAgeMs: hour })).meta.cached)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("keeps a result at least as long as the Engine's own maximum age allows it", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const removed = yield* removals
      const cache = yield* removed.logging(open(directory, { maxAgeMs: 3 * hour, keepCachedForMs: hour }))
      const { fetch, loads } = yield* fetchingThrough(cache)
      yield* removed.next
      yield* fetch()
      for (let passed = 1; passed <= 2; passed++) {
        yield* TestClock.adjust(hour)
        assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
      }
      yield* TestClock.adjust(hour - 1)
      assert.isTrue((yield* fetch()).meta.cached)
      yield* TestClock.adjust(1)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.strictEqual(yield* loads, 1)
    })))

  it.effect("keeps each result for the shortest of its own time and each time given to an Engine on the state directory", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const removed = yield* removals
      const keeping = yield* fetchingThrough(yield* removed.logging(open(directory, { keepCachedForMs: 10 * hour })))
      // Another Engine on the same state directory, which keeps results for 30 minutes.
      const brief = yield* fetchingThrough(yield* removed.logging(open(directory, { keepCachedForMs: 30 * minute })))
      // Each Engine removes what it no longer keeps, and either may be first.
      const bothPasses = Effect.map(
        Effect.all([removed.next, removed.next]),
        (passes) => passes.reduce((sum, pass) => sum + Number(pass.results), 0)
      )
      assert.strictEqual(yield* bothPasses, 0)
      const kept = { url: "https://example.com/kept", maxAgeMs: 24 * hour }
      yield* TestClock.adjust(minute)
      yield* keeping.fetch(kept)

      // Kept for 10 hours by the Engine that cached it, but older than the
      // other's setting, which takes it no more, before any pass. The live
      // loads that follow a miss give empty pages, which are never cached, so
      // the result kept stays the first Engine's.
      yield* TestClock.adjust(30 * minute - 1)
      assert.isTrue((yield* brief.fetch(kept)).meta.cached)
      yield* TestClock.adjust(1)
      assert.isFalse((yield* brief.fetch(kept, empty)).meta.cached)
      assert.strictEqual((yield* keeping.fetch(kept)).meta.ageMs, 30 * minute)

      // The other Engine's pass at an hour brings the result's time down to
      // its own setting, so the Engine that cached it takes it no more, and
      // a pass at two hours removes it, once no write can still be making it.
      yield* TestClock.adjust(hour - 31 * minute)
      assert.strictEqual(yield* bothPasses, 0)
      assert.isFalse((yield* keeping.fetch(kept, empty)).meta.cached)
      yield* TestClock.adjust(hour)
      assert.strictEqual(yield* bothPasses, 1)
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("removes the results already kept once its setting is lowered, and keeps none longer once it is raised", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const removed = yield* removals
      // An Engine on the state directory given `keepCachedForMs`, open while `effect` runs.
      const withSetting = <E>(
        keepCachedForMs: number,
        effect: (through: Through) => Effect.Effect<unknown, E, FileSystem.FileSystem | Path.Path>
      ) => whileOpen(directory, removed, { keepCachedForMs }, effect)
      const keptAnHour = { url: "https://example.com/kept-an-hour", maxAgeMs: 24 * hour }
      const keptTenHours = { url: "https://example.com/kept-ten-hours", maxAgeMs: 24 * hour }
      // An Engine keeps a result for an hour, and then another one for 10 hours.
      yield* withSetting(hour, ({ fetch }) => fetch(keptAnHour))
      yield* withSetting(10 * hour, ({ fetch }) => fetch(keptTenHours))

      // The next Engine on the state directory keeps results for 2 hours:
      // the result kept an hour goes after its hour, not 2, and the one kept
      // 10 hours after 2, not 10.
      yield* withSetting(2 * hour, ({ fetch }) =>
        Effect.gen(function*() {
          yield* TestClock.adjust(hour)
          assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
          assert.deepStrictEqual((yield* keptIn(directory)).keys, [named(keptTenHours).key])
          assert.isTrue((yield* fetch(keptTenHours)).meta.cached)
          yield* TestClock.adjust(hour)
          assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
          assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
        }))
    })))

  it.effect("removes the unfinished files of writes killed partway once no write can still be making them", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* openedStateDirectory
      const now = Date.UTC(2026, 10, 20)
      yield* TestClock.setTime(now)
      yield* fileSystem.makeDirectory(`${directory}/cache`)
      const { file } = named()
      // As a write leaves its file when its process is killed before renaming it.
      const killed = `${file}.0b6a9d4e-5d1c-4f0e-9a51-6f2b7c3e8d10.partial`
      const writing = `${file}.7e1f3c2a-9b8d-4e6f-a0c5-1d2e3f4a5b6c.partial`
      yield* fileSystem.writeFileString(`${directory}/cache/${killed}`, "{\"storedAt\": 0, \"resp")
      // Dates: a number is a time in seconds.
      const twoHoursAgo = new Date(now - 2 * hour)
      yield* fileSystem.utimes(`${directory}/cache/${killed}`, twoHoursAgo, twoHoursAgo)
      yield* fileSystem.writeFileString(`${directory}/cache/${writing}`, "{\"storedAt\": 0")
      const minuteAgo = new Date(now - minute)
      yield* fileSystem.utimes(`${directory}/cache/${writing}`, minuteAgo, minuteAgo)

      const removed = yield* removals
      yield* removed.logging(open(directory))
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 1 })
      assert.deepStrictEqual((yield* keptIn(directory)).files, [writing])
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 1 })
      assert.deepStrictEqual((yield* keptIn(directory)).files, [])
    })))

  it.effect("never keeps a Fetch waiting for a removal, or fails one, whether removing hangs or fails", () =>
    run(Effect.gen(function*() {
      for (
        const removing of [
          Effect.never,
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: "cache"
            })
          )
        ]
      ) {
        const directory = yield* newStateDirectory
        const changed = yield* changedFileSystem((real) => ({
          stat: (path) => (basename(path) === "cache" ? removing : real.stat(path))
        }))
        const removed = yield* removals
        const cache = yield* removed.logging(open(directory)).pipe(
          Effect.provideService(FileSystem.FileSystem, changed)
        )
        const { fetch, loads } = yield* fetchingThrough(cache)
        assert.isFalse((yield* fetch()).meta.cached)
        yield* fetch({ maxAgeMs: minute })
        assert.isTrue((yield* fetch({ maxAgeMs: minute })).meta.cached)
        assert.strictEqual(yield* loads, 2)
        if (removing !== Effect.never) {
          assert.strictEqual(yield* removed.warning, "The cache could not remove what it no longer keeps")
        }
      }
    })))

  it.effect("gives a Fetch reading a result as it is removed either that result or a live one", () =>
    run(Effect.gen(function*() {
      for (const readFirst of [false, true]) {
        const directory = yield* newStateDirectory
        const reading = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        // Holds the read of the result's file, before reading it or once it has.
        const held = <A, E>(read: Effect.Effect<A, E>) => {
          const hold = Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          return readFirst ? Effect.tap(read, () => hold) : Effect.andThen(hold, read)
        }
        let holding = false
        const changed = yield* changedFileSystem((real) => ({
          readFileString: (path, encoding) =>
            holding && path.endsWith(named().file)
              ? held(real.readFileString(path, encoding))
              : real.readFileString(path, encoding)
        }))
        const removed = yield* removals
        const cache = yield* removed.logging(open(directory, { keepCachedForMs: hour })).pipe(
          Effect.provideService(FileSystem.FileSystem, changed)
        )
        const { fetch, loads } = yield* fetchingThrough(cache)
        yield* removed.next
        yield* fetch({ maxAgeMs: 24 * hour })

        yield* TestClock.adjust(hour - 1)
        holding = true
        const fetching = yield* Effect.forkChild(fetch({ maxAgeMs: 24 * hour }))
        yield* Deferred.await(reading)
        yield* TestClock.adjust(1)
        assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
        assert.deepStrictEqual((yield* keptIn(directory)).files, [])
        yield* Deferred.succeed(resume, undefined)
        const response = yield* Fiber.join(fetching)
        assert.strictEqual(response.meta.cached, readFirst, String(readFirst))
        assert.strictEqual(yield* loads, readFirst ? 1 : 2)
      }
    })))

  it.effect(
    "takes no file older than its row, such as one a write that failed after indexing its result left",
    () =>
      run(Effect.gen(function*() {
        const directory = yield* newStateDirectory
        let failing = false
        const changed = yield* changedFileSystem((real) => ({
          rename: (from, to) =>
            failing
              ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: to
                })
              )
              : real.rename(from, to)
        }))
        const cache = yield* open(directory).pipe(Effect.provideService(FileSystem.FileSystem, changed))
        const { fetch, loads } = yield* fetchingThrough(cache)
        const day = 24 * hour
        yield* fetch({ maxAgeMs: 30 * day })

        // Too old for this request: loaded live, indexed anew, and its file never written.
        yield* TestClock.adjust(6 * day)
        failing = true
        const failed = yield* logging(fetch({ maxAgeMs: hour }))
        assert.deepStrictEqual(failed.messages, ["The result could not be cached"])
        failing = false

        // The file kept 8 days ago outlives the 7 days results are kept, under the row of 2 days ago.
        yield* TestClock.adjust(2 * day)
        assert.isFalse((yield* fetch({ maxAgeMs: 30 * day })).meta.cached)
        assert.strictEqual(yield* loads, 3)
        assert.strictEqual((yield* fetch({ maxAgeMs: 30 * day })).meta.ageMs, 0)
      })),
    // Its 8 days on the test clock wake Storage's checkpoint of the
    // write-ahead log 11,520 times: about half a second alone, and more
    // beside the other test files.
    30_000
  )

  it.effect("leaves a row that expired as it was indexed until its write has had time to end", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const renaming = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const changed = yield* changedFileSystem((real) => ({
        rename: (from, to) =>
          Deferred.succeed(renaming, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(real.rename(from, to))
          )
      }))
      const removed = yield* removals
      // Kept for a millisecond, so expired as soon as it is indexed.
      const cache = yield* removed.logging(open(directory, { keepCachedForMs: 1 })).pipe(
        Effect.provideService(FileSystem.FileSystem, changed)
      )
      const { fetch } = yield* fetchingThrough(cache)
      yield* removed.next
      // Indexed half an hour before the next removal, which finds it expired and leaves it.
      yield* TestClock.adjust(30 * minute)
      const writing = yield* Effect.forkChild(fetch({ maxAgeMs: hour }))
      yield* Deferred.await(renaming)
      yield* TestClock.adjust(30 * minute)
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(writing)
      assert.deepStrictEqual(yield* keptIn(directory), { files: [named().file], keys: [named().key] })

      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("removes a result's file whose write outlasted its row, once no write can still be making it", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // The time of this machine's clock, which dates the files the test makes.
      yield* TestClock.setTime(Date.now())
      const writing = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const changed = yield* changedFileSystem((real) => ({
        writeFileString: (path, data, options) =>
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(real.writeFileString(path, data, options))
          )
      }))
      const removed = yield* removals
      const cache = yield* removed.logging(open(directory, { keepCachedForMs: 1 })).pipe(
        Effect.provideService(FileSystem.FileSystem, changed)
      )
      const { fetch } = yield* fetchingThrough(cache)
      yield* removed.next
      // Indexed, then stalled for over an hour before it makes its file.
      const stalled = yield* Effect.forkChild(fetch({ maxAgeMs: hour }))
      yield* Deferred.await(writing)
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(stalled)
      assert.deepStrictEqual(yield* keptIn(directory), { files: [named().file], keys: [] })

      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 1 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("removes the other stray files past one it cannot remove, and that one later", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* openedStateDirectory
      const now = Date.UTC(2026, 10, 20)
      yield* TestClock.setTime(now)
      yield* fileSystem.makeDirectory(`${directory}/cache`)
      const strays = [
        `${named().file}.1.partial`,
        `${named().file}.2.partial`,
        named({ url: "https://example.com/b" }).file
      ]
      const old = new Date(now - 2 * hour)
      for (const stray of strays) {
        yield* fileSystem.writeFileString(`${directory}/cache/${stray}`, "{}")
        yield* fileSystem.utimes(`${directory}/cache/${stray}`, old, old)
      }
      let stuck = true
      const changed = yield* changedFileSystem((real) => ({
        remove: (path, options) =>
          stuck && basename(path) === strays[0]
            ? Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: path
              })
            )
            : real.remove(path, options)
      }))
      const removed = yield* removals
      yield* removed.logging(open(directory)).pipe(Effect.provideService(FileSystem.FileSystem, changed))
      assert.strictEqual(yield* removed.warning, "The cache could not remove some of the files it no longer keeps")
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 2 })
      assert.deepStrictEqual((yield* keptIn(directory)).files, [strays[0]])
      stuck = false
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 1 })
      assert.deepStrictEqual((yield* keptIn(directory)).files, [])
    })))

  it.effect("takes no write lock when there is nothing to lower or remove, so another Engine's never holds it up", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storageIn = Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // Opened first: opening migrates the database, which takes the write lock.
      const storage = yield* storageIn
      // Another Engine on the same state directory, in the middle of a write.
      const other = yield* storageIn
      yield* other.sql`BEGIN IMMEDIATE`
      const removed = yield* removals
      // Given a time to keep results, so that its pass also looks for results to lower.
      yield* removed.logging(
        Cache.layer(directory, { keepCachedForMs: hour }).pipe(
          Layer.provide(Layer.succeed(Storage.Storage, storage)),
          Layer.build
        )
      )
      // A pass that took the lock would wait for it, under a test clock that
      // nothing moves, and the test would end on its own timeout instead.
      assert.deepStrictEqual(yield* Effect.raceFirst(removed.next, removed.warning), { results: 0, strayFiles: 0 })
      yield* other.sql`ROLLBACK`
    })))

  it.effect("keeps nothing, and returns the page, when another Engine holds the write lock past a write's wait", () =>
    run(Effect.gen(function*() {
      const { directory, fetch, loads } = yield* setUp()
      // Another Engine on the same state directory, in the middle of a write.
      const other = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const fetched = yield* Effect.forkScoped(logging(fetch({ maxAgeMs: hour })))
      yield* TestClock.adjust(Storage.lockWait)
      const { value, messages } = yield* Fiber.join(fetched)
      assert.isFalse(value.meta.cached)
      assert.deepStrictEqual(messages, ["The result could not be cached"])
      other.exec("ROLLBACK")
      assert.isFalse((yield* fetch({ maxAgeMs: hour })).meta.cached)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("removes at its next pass what another Engine's lock kept a pass from removing past its wait", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const removed = yield* removals
      const cache = yield* removed.logging(open(directory, { keepCachedForMs: hour }))
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
      const { fetch } = yield* fetchingThrough(cache)
      yield* fetch({ maxAgeMs: hour })
      // The pass an hour after the opening finds the result an hour old, and
      // removes it; the one an hour later is held up.
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      yield* fetch({ maxAgeMs: hour })
      yield* TestClock.adjust(hour - minute)
      const other = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      yield* TestClock.adjust(minute)
      // The pass removes the result's file first, outside the test clock's
      // time, and only then meets the lock at its row, so the clock moves on
      // a retry's sleep at a time until the pass gives up, whenever it began
      // to wait.
      const warning = yield* Effect.raceFirst(
        removed.warning,
        Effect.forever(TestClock.adjust(Storage.longestLockRetrySleep).pipe(Effect.andThen(Effect.yieldNow)))
      )
      assert.strictEqual(warning, "The cache could not remove what it no longer keeps")
      other.exec("ROLLBACK")
      // Its file went first, so the row left is no result, and the next pass removes it.
      yield* TestClock.adjust(hour)
      yield* removed.next
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("with no time to keep results beyond a maximum age of 0, keeps nothing", () =>
    run(Effect.gen(function*() {
      const { directory, fetch, loads } = yield* setUp({ keepCachedForMs: 0 })
      yield* fetch({ maxAgeMs: hour })
      assert.isFalse((yield* fetch({ maxAgeMs: hour })).meta.cached)
      assert.strictEqual(yield* loads, 2)
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("lowers nothing in an Engine given no time to keep results, whatever its maximum age", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const removed = yield* removals
      const day = 24 * hour
      // An Engine with `settings`, open while `effect` runs, after a first pass that removed nothing.
      const withSettings = <E>(
        settings: Cache.CacheSettings,
        effect: (through: Through) => Effect.Effect<unknown, E, FileSystem.FileSystem | Path.Path>
      ) =>
        whileOpen(directory, removed, settings, (through, firstPass) =>
          Effect.gen(function*() {
            assert.deepStrictEqual(firstPass, { results: 0, strayFiles: 0 })
            yield* effect(through)
          }))
      // A command whose maximum age is 30 days keeps its result 30 days.
      yield* withSettings({ maxAgeMs: 30 * day }, ({ fetch }) => fetch())

      // Ten days on, an Engine with the defaults, which uses no cache, passes
      // over the result and leaves it, and so does one whose maximum age is
      // an hour. The second, given no time to keep results of its own, still
      // takes it for a request that names a longer maximum age.
      yield* TestClock.setTime(10 * day)
      yield* withSettings({}, () => Effect.void)
      yield* withSettings({ maxAgeMs: hour }, ({ fetch }) =>
        Effect.gen(function*() {
          assert.strictEqual((yield* fetch({ maxAgeMs: 30 * day }, empty)).meta.ageMs, 10 * day)
        }))
      yield* withSettings({ maxAgeMs: 30 * day }, ({ fetch }) =>
        Effect.gen(function*() {
          assert.strictEqual((yield* fetch()).meta.ageMs, 10 * day)
        }))
    })))

  it.effect("removes more results past this Engine's time to keep results than one step of a pass takes, in the same pass", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // 501 results, one more than a step takes, stored at 0 and kept 10
      // hours, under keys made as the cache makes them, whose order has
      // nothing to do with the order they were stored in.
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        // In one statement, so one commit. As 501 commits, each synced to disk,
        // the rows took over 2 seconds of the case's 3 on a hosted Windows
        // runner beside the Engine's other tests, where the case ran past its
        // limit in some runs, possibly as those tests' writes kept the disk busy.
        yield* sql`INSERT INTO cache_entries ${
          sql.insert(Arr.makeBy(501, (index) => ({
            key: named({ url: `https://example.com/${index}` }).key,
            stored_at: 0,
            expires_at: 10 * hour
          })))
        }`
      }))
      yield* TestClock.setTime(2 * hour)
      const removed = yield* removals
      // An Engine that keeps results for an hour, whose pass as it opens
      // removes them all, past that hour, whatever their own times.
      yield* removed.logging(open(directory, { keepCachedForMs: hour }))
      assert.deepStrictEqual(yield* removed.next, { results: 501, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("lowers the times of results kept longer a batch at a time, each checked for room in its own transaction, and waits for room for the rest", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // 501 results, one more than a batch, stored at an hour and a half and
      // kept 10 hours, now 2 hours on: within the hour this Engine keeps
      // results, so only the lowering brings their times down.
      yield* storage.sql`INSERT INTO cache_entries ${
        storage.sql.insert(Arr.makeBy(501, (index) => ({
          key: named({ url: `https://example.com/${index}` }).key,
          stored_at: 1.5 * hour,
          expires_at: 10 * hour
        })))
      }`
      yield* TestClock.setTime(2 * hour)
      // Room for the first batch's change above the floor, each written to
      // the log and the database's pages on the file system alone, and none
      // for the next; the reader asks SQLite whether it runs in a
      // transaction, as one cannot begin inside another.
      const floorBytes = 1_024 * 1_024
      const inTransaction: Array<boolean> = []
      let reads = 0
      const room = storage.sql.unsafe("BEGIN").pipe(
        Effect.andThen(storage.sql.unsafe("ROLLBACK")),
        Effect.as(false),
        Effect.catch(() => Effect.succeed(true)),
        Effect.map((inside) => {
          inTransaction.push(inside)
          reads++
          const fileSystem = reads === 1 ? floorBytes + 2 * Storage.writtenBytesOfMovedRows(500) : floorBytes
          return { fileSystem, database: 0, running: 0 }
        })
      )
      const removed = yield* removals
      yield* removed.logging(
        Cache.layer(directory, { keepCachedForMs: hour, floor: yield* floorFor(floorBytes, room) }).pipe(
          Layer.provide(Layer.succeed(Storage.Storage, storage)),
          Layer.build
        )
      )
      yield* removed.next
      const times = yield* storage.sql<{ readonly expires: number; readonly n: number }>`SELECT expires_at AS expires,
        COUNT(*) AS n FROM cache_entries GROUP BY expires_at ORDER BY expires_at`
      assert.deepStrictEqual(times.map(({ expires, n }) => [expires, n]), [[2.5 * hour, 500], [10 * hour, 1]])
      assert.deepStrictEqual(inTransaction, [true, true])
    })))

  it.effect("lowers no time in a batch whose room is a byte short of what its rows may write as their index entries move, twice", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // A batch of results kept longer than this Engine's hour, as above.
      yield* storage.sql`INSERT INTO cache_entries ${
        storage.sql.insert(Arr.makeBy(500, (index) => ({
          key: named({ url: `https://example.com/${index}` }).key,
          stored_at: 1.5 * hour,
          expires_at: 10 * hour
        })))
      }`
      yield* TestClock.setTime(2 * hour)
      // A byte short of the room the batch's change takes above the floor,
      // its log and the database's pages: room that a smaller figure for
      // the rows would hold.
      const floorBytes = 1_024 * 1_024
      const room = Effect.succeed({
        fileSystem: floorBytes + 2 * Storage.writtenBytesOfMovedRows(500) - 1,
        database: 0,
        running: 0
      })
      const removed = yield* removals
      yield* removed.logging(
        Cache.layer(directory, { keepCachedForMs: hour, floor: yield* floorFor(floorBytes, room) }).pipe(
          Layer.provide(Layer.succeed(Storage.Storage, storage)),
          Layer.build
        )
      )
      yield* removed.next
      const times = yield* storage.sql<{ readonly expires: number; readonly n: number }>`SELECT expires_at AS expires,
        COUNT(*) AS n FROM cache_entries GROUP BY expires_at ORDER BY expires_at`
      assert.deepStrictEqual(times.map(({ expires, n }) => [expires, n]), [[10 * hour, 500]])
    })))

  it.effect("lowers no time while the room its rows take is held by a job item running or a file being written", () =>
    run(Effect.gen(function*() {
      const floorBytes = 1_024 * 1_024
      // Just the room three results' change takes above the floor, beside
      // `running` items whose outcomes may take a megabyte, and `pending`
      // bytes of files being written: how many of the three it lowered.
      const lowered = Effect.fn(function*(running: number, pending: number) {
        const directory = yield* newStateDirectory
        const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        for (const word of ["a", "b", "c"]) {
          yield* storage.sql`INSERT INTO cache_entries (key, stored_at, expires_at)
            VALUES (${named({ url: `https://example.com/${word}` }).key}, ${1.5 * hour}, ${10 * hour})`
        }
        const room = Effect.succeed({
          fileSystem: floorBytes + 2 * Storage.writtenBytesOfMovedRows(3),
          database: 0,
          running
        })
        const floor = yield* floorFor(floorBytes, room, floorBytes)
        if (pending > 0) yield* floor.pending.hold(() => Effect.succeed(pending))
        const removed = yield* removals
        yield* removed.logging(
          Cache.layer(directory, { keepCachedForMs: hour, floor }).pipe(
            Layer.provide(Layer.succeed(Storage.Storage, storage)),
            Layer.build
          )
        )
        yield* removed.next
        const [row] = yield* storage.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM cache_entries
          WHERE expires_at = ${2.5 * hour}`
        return row?.n
      })
      yield* TestClock.setTime(2 * hour)
      assert.strictEqual(yield* Effect.scoped(lowered(0, 0)), 3)
      // One item running, or a block of a file being written, and it waits.
      assert.strictEqual(yield* Effect.scoped(lowered(1, 0)), 0)
      assert.strictEqual(yield* Effect.scoped(lowered(0, 4_096)), 0)
    })))

  it.effect("removes a result past this Engine's time to keep results though its own time waits to be lowered for room", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // A result stored at 0 and kept 10 hours, 2 hours on: past the hour
      // this Engine keeps results, though its own time is not.
      const key = named({ url: "https://example.com/a" }).key
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${key}, 0, ${10 * hour})`
      }))
      yield* TestClock.setTime(2 * hour)
      // No room above the floor to lower any time.
      const floorBytes = 1_024 * 1_024
      const room = Effect.succeed({ fileSystem: floorBytes, database: 0, running: 0 })
      const removed = yield* removals
      yield* removed.logging(open(directory, { keepCachedForMs: hour, floor: yield* floorFor(floorBytes, room) }))
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.deepStrictEqual((yield* keptIn(directory)).keys, [])
    })))

  it.effect("names a file it could not remove once in its warning, with a time to keep results given", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* newStateDirectory
      const key = "expired-0"
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${key}, 0, ${hour})`
      }))
      yield* fileSystem.makeDirectory(`${directory}/cache`)
      yield* fileSystem.writeFileString(`${directory}/cache/${key}.json`, "{}")
      yield* TestClock.setTime(2 * hour)
      const changed = yield* changedFileSystem((real) => ({
        remove: (path, options) =>
          basename(path) === `${key}.json`
            ? Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: path
              })
            )
            : real.remove(path, options)
      }))
      const removed = yield* removals
      yield* removed.logging(open(directory, { keepCachedForMs: hour })).pipe(
        Effect.provideService(FileSystem.FileSystem, changed)
      )
      assert.strictEqual(yield* removed.warnedFiles, 1)
    })))

  it.effect("looks for the results past their time through their indexes, from each cursor in the index's order, with no sort and no condition the index does not hold", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // The cache's looks for what it removes, as it makes them.
      const looks: Array<readonly [string, ReadonlyArray<unknown>]> = []
      const recording = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const statement: unknown = Reflect.apply(target, self, args)
          const [strings] = args
          // A statement compiles to its SQL and its parameters.
          const compiled: unknown = Array.isArray(strings) &&
              /^\s*SELECT key, (expires|stored)_at AS time/.test(strings[0] ?? "") &&
              typeof statement === "object" && statement !== null && "compile" in statement &&
              typeof statement.compile === "function"
            ? statement.compile()
            : undefined
          if (Array.isArray(compiled) && typeof compiled[0] === "string" && Array.isArray(compiled[1])) {
            looks.push([compiled[0], compiled[1]])
          }
          return statement
        }
      })
      yield* TestClock.setTime(2 * hour)
      const removed = yield* removals
      yield* removed.logging(
        Cache.layer(directory, { keepCachedForMs: hour }).pipe(
          Layer.provide(
            Layer.succeed(Storage.Storage, Storage.Storage.of({ sql: recording, newer: Storage.neverNewer }))
          ),
          Layer.build
        )
      )
      yield* removed.next
      assert.strictEqual(looks.length, 2)
      // SQLite searches an index for each, from the cursor, so that it
      // reads only the results past the time it asks for, in order.
      for (const [text, params] of looks) {
        const plan = yield* storage.sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
        const details = plan.map(({ detail }) => detail).join("; ")
        assert.match(details, /SEARCH cache_entries USING (COVERING )?INDEX cache_entries_(expiring|stored)/, details)
        // In the index's own order, its key last, as the cursor reads it:
        // no sort of what it found.
        assert.notMatch(details, /TEMP B-TREE/, details)
      }
      // Each look's condition is its index's alone, so that a statement
      // reads at most a batch: one stored within the time a write may take
      // is passed over after it is read, not in the statement.
      for (const [text] of looks) {
        const where = text.slice(text.indexOf("WHERE"), text.indexOf("ORDER BY"))
        const column = /expires_at AS time/.test(text) ? "expires_at" : "stored_at"
        assert.notMatch(where, column === "expires_at" ? /stored_at/ : /expires_at/, where)
      }
    })))

  it.effect(
    "passes over the results within the time a write may take as it reads, a batch a statement with other work between, and removes one past them in the same pass",
    () =>
      run(Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* newStateDirectory
        // 1,200 results past their own time but stored within the hour a
        // write may take, more than two batches, and after them, by the time
        // it expired, one stored long before.
        const eligible = named({ url: "https://example.com/eligible" }).key
        const recent = Array.from({ length: 1_200 }, (_, index) => named({ url: `https://example.com/${index}` }).key)
        yield* Effect.scoped(Effect.gen(function*() {
          const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
          // In one statement, so one commit synced to disk rather than 1,201, as the other cases' setups do: on a
          // hosted Windows runner, 501 commits took another case's setup over 2 s.
          yield* sql`INSERT INTO cache_entries ${
            sql.insert(
              Arr.append(
                recent.map((key) => ({ key, stored_at: 2.5 * hour, expires_at: 2.6 * hour })),
                { key: eligible, stored_at: 0, expires_at: 2.7 * hour }
              )
            )
          }`
        }))
        // Each with its file.
        yield* fileSystem.makeDirectory(`${directory}/cache`)
        for (const key of [...recent, eligible]) {
          yield* fileSystem.writeFileString(`${directory}/cache/${key}.json`, "{}")
        }
        yield* TestClock.setTime(3 * hour)
        // Other work: a fiber that counts each turn it is given, yielding
        // after each, as `Effect.forever` does.
        let turns = 0
        yield* Effect.forkScoped(Effect.forever(Effect.sync(() => turns++)))
        // Each look for results past their time, as it runs: how many it read,
        // and the turns other work had had before it.
        const looks: Array<{ readonly rows: number; readonly turns: number }> = []
        const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const recording = new Proxy(storage.sql, {
          apply: (target, self, args: Parameters<typeof storage.sql>) => {
            const statement: unknown = Reflect.apply(target, self, args)
            const [strings] = args
            // The batch: the look, its cursor, and its limit after it.
            return Array.isArray(strings) && /^\s*LIMIT/.test(strings[1] ?? "") && Effect.isEffect(statement)
              ? Effect.suspend(() => {
                const before = turns
                return statement.pipe(
                  Effect.tap((rows) =>
                    Effect.sync(() => looks.push({ rows: Array.isArray(rows) ? rows.length : -1, turns: before }))
                  )
                )
              })
              : statement
          }
        })
        const removed = yield* removals
        yield* removed.logging(
          Cache.layer(directory).pipe(
            Layer.provide(
              Layer.succeed(Storage.Storage, Storage.Storage.of({ sql: recording, newer: Storage.neverNewer }))
            ),
            Layer.build
          )
        )
        assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
        // A batch to a statement, in three.
        assert.deepStrictEqual(looks.map(({ rows }) => rows), [500, 500, 201])
        // Other work ran between each statement and the next.
        for (const [index, look] of looks.entries()) {
          if (index > 0) assert.isAbove(look.turns, looks[index - 1]?.turns ?? Infinity)
        }
        const kept = yield* keptIn(directory)
        assert.strictEqual(kept.keys.length, 1_200)
        assert.notInclude(kept.keys, eligible)
        // The files of those passed over stay with their rows.
        assert.strictEqual(kept.files.length, 1_200)
      })),
    // On hosted Windows runners it took 5 s to 50.4 s where it passed, and
    // 129 s once on a slow runner, so there it may take 300 s, about 6 times
    // its slowest green time.
    process.platform === "win32" ? 300_000 : 60_000
  )

  it.effect("removes what expired before it lowers the times of results kept longer, so the room that frees serves the lowering", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // Three results stored at an hour and a half and kept 10 hours, within
      // the hour this Engine keeps results, and one expired by its own time.
      const keys = ["a", "b", "c"].map((word) => named({ url: `https://example.com/${word}` }).key)
      const expiredKey = named({ url: "https://example.com/expired" }).key
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        for (const key of keys) {
          yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${key}, ${1.5 * hour}, ${
            10 * hour
          })`
        }
        yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${expiredKey}, 0, ${hour})`
      }))
      yield* TestClock.setTime(2 * hour)
      // Room for the lowering only once the expired result is gone, as its
      // removal frees it.
      const floorBytes = 1_024 * 1_024
      const change = Storage.writtenBytesOfMovedRows(3)
      const reader = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => reader.close()))
      const room = Effect.sync(() => {
        const kept = reader.prepare("SELECT COUNT(*) AS n FROM cache_entries WHERE key = ?").get(expiredKey)
        const gone = kept?.["n"] === 0
        return { fileSystem: floorBytes + 2 * change - (gone ? 0 : 1), database: 0, running: 0 }
      })
      const removed = yield* removals
      yield* removed.logging(open(directory, { keepCachedForMs: hour, floor: yield* floorFor(floorBytes, room) }))
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      // The three lowered to an hour after they were stored.
      const times = reader.prepare("SELECT expires_at AS expires FROM cache_entries").all()
      assert.deepStrictEqual(times.map((row) => row["expires"]), [2.5 * hour, 2.5 * hour, 2.5 * hour])
    })))

  it.effect("removes the rest of what expired, in batches, past a file it cannot remove, and that file later", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* newStateDirectory
      // 501 results, expired an hour ago, one more than a batch.
      const keys = Arr.makeBy(501, (index) => `expired-${String(index).padStart(3, "0")}`)
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* sql`INSERT INTO cache_entries ${
          sql.insert(Arr.map(keys, (key) => ({ key, stored_at: 0, expires_at: hour })))
        }`
      }))
      yield* fileSystem.makeDirectory(`${directory}/cache`)
      for (const key of keys) yield* fileSystem.writeFileString(`${directory}/cache/${key}.json`, "{}")
      yield* TestClock.setTime(2 * hour)

      // The first result in the order they are removed has a file that cannot be removed for now.
      let stuck = true
      const changed = yield* changedFileSystem((real) => ({
        remove: (path, options) =>
          stuck && basename(path) === `${keys[0]}.json`
            ? Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: path
              })
            )
            : real.remove(path, options)
      }))
      const removed = yield* removals
      yield* removed.logging(open(directory)).pipe(Effect.provideService(FileSystem.FileSystem, changed))
      assert.strictEqual(
        yield* removed.warning,
        "The cache could not remove some of the files it no longer keeps"
      )
      assert.deepStrictEqual(yield* removed.next, { results: 500, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [`${keys[0]}.json`], keys: [keys[0]] })

      stuck = false
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
    })))

  it.effect("empties when its folder is removed while it is open, and removes the rows as they expire", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* newStateDirectory
      const removed = yield* removals
      const { fetch, loads } = yield* fetchingThrough(
        yield* removed.logging(open(directory, { keepCachedForMs: 90 * minute }))
      )
      yield* removed.next
      yield* fetch({ maxAgeMs: 24 * hour })
      yield* fileSystem.remove(`${directory}/cache`, { recursive: true })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [named().key] })

      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 0, strayFiles: 0 })
      yield* TestClock.adjust(hour)
      assert.deepStrictEqual(yield* removed.next, { results: 1, strayFiles: 0 })
      assert.deepStrictEqual(yield* keptIn(directory), { files: [], keys: [] })
      assert.isFalse((yield* fetch({ maxAgeMs: 24 * hour })).meta.cached)
      assert.strictEqual(yield* loads, 2)
    })))

  it.effect("gives a result kept before its database had expiries 7 days from when it was stored", () =>
    Effect.gen(function*() {
      // A database at the version before the step that gives results their expiry.
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 4))
      yield* storage.sql`INSERT INTO cache_entries (key, stored_at) VALUES ('old', 2000)`
      yield* Storage.migrate(Storage.migrations).pipe(Effect.provideService(SqlClient.SqlClient, storage.sql))
      const rows = yield* storage.sql<{ readonly expires_at: number }>`SELECT expires_at FROM cache_entries`
      assert.deepStrictEqual(rows, [{ expires_at: 2000 + 7 * 24 * hour }])
    }).pipe(Effect.scoped))

  it.effect("caches only results whose Verdict is ok, never an empty page or a block", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: 10 * minute }, empty)
      assert.isFalse((yield* fetch({ maxAgeMs: 10 * minute }, empty)).meta.cached)
      assert.strictEqual(yield* loads, 2)

      const refusal = yield* Effect.flip(fetch({ maxAgeMs: 10 * minute, fullPage: true }, blocked))
      assert.strictEqual(refusal._tag, "Blocked")
      // Nothing was kept for it, so the next request loads live.
      assert.isFalse((yield* fetch({ maxAgeMs: 10 * minute, fullPage: true })).meta.cached)
      assert.strictEqual(yield* loads, 4)
    })))

  it.effect("treats as the same request one that differs only in how its URL is written, its Formats' order, or its time", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: minute, formats: ["markdown", "links"], referer: "https://www.google.com/" })
      const same = [
        { url: "HTTPS://Example.COM:443/article" },
        { formats: ["links", "markdown"] },
        { timeoutMs: 5_000 },
        { maxAgeMs: 2 * minute },
        // Left out, auto reads no page in http, as with false.
        { httpInAuto: false },
        { referer: "https://www.google.com" },
        { referer: "HTTPS://WWW.GOOGLE.COM/" }
      ]
      for (const fields of same) {
        const response = yield* fetch({
          maxAgeMs: minute,
          formats: ["markdown", "links"],
          referer: "https://www.google.com/",
          ...fields
        })
        assert.isTrue(response.meta.cached, JSON.stringify(fields))
      }
      assert.strictEqual(yield* loads, 1)
    })))

  it.effect("treats as another request one that differs in any field that changes its result", () =>
    run(Effect.gen(function*() {
      const { fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: minute })
      const others = [
        { url: "https://example.com/article?page=2" },
        { url: "https://example.com/article#notes" },
        { url: "http://example.com/article" },
        { formats: ["markdown", "links"] },
        { fullPage: true },
        { mode: "headless" },
        { httpInAuto: true },
        { waitFor: { type: "selector", selector: "#price" } },
        { waitFor: { type: "selector", selector: "#price", visible: true } },
        { waitFor: { type: "networkQuiet" } },
        { actions: [{ type: "click", selector: "#more" }] },
        { actions: [{ type: "click", selector: "#more" }, { type: "scroll", y: 600 }] },
        // The same actions in another order.
        { actions: [{ type: "scroll", y: 600 }, { type: "click", selector: "#more" }] },
        { humanize: false },
        { country: "US" },
        { persona: { os: "linux" } },
        { referer: null },
        { referer: "https://www.google.com/" },
        { screenshot: {} },
        { screenshot: { area: "page" } }
      ]
      for (const [index, fields] of others.entries()) {
        const response = yield* fetch({ maxAgeMs: minute, ...fields })
        assert.isFalse(response.meta.cached, JSON.stringify(fields))
        assert.strictEqual(yield* loads, index + 2)
      }
      // A block is never kept, so whether one carries its page does not count.
      assert.isTrue((yield* fetch({ maxAgeMs: minute, blockedPage: true })).meta.cached)
      assert.strictEqual(yield* loads, others.length + 1)
    })))

  it.effect("keeps apart the results of Engines whose own settings that change a result differ", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const through = (partition: string) => Effect.flatMap(open(directory, { partition }), fetchingThrough)
      const allowing = yield* through("allows 10.0.0.0/8")
      yield* allowing.fetch({ maxAgeMs: minute })
      const refusing = yield* through("allows nothing")
      assert.isFalse((yield* refusing.fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* refusing.loads, 1)
      assert.isTrue((yield* allowing.fetch({ maxAgeMs: minute })).meta.cached)
    })))

  it.effect("never returns a result older than the request allows, however long reading it takes", () =>
    run(Effect.gen(function*() {
      const { fetch } = yield* setUp()
      yield* fetch({ maxAgeMs: minute })
      yield* TestClock.adjust(minute - 1)
      // A clock that moves a millisecond each time it is read, as if each
      // step of the lookup took that long: the result is exactly the maximum
      // age old partway through the lookup, and older by its end.
      const base = yield* Clock.Clock
      let ticks = 0
      const millis = () => base.currentTimeMillisUnsafe() + ticks++
      const response = yield* fetch({ maxAgeMs: minute }).pipe(
        Effect.provideService(Clock.Clock, withWallTime(base, millis))
      )
      assert.isTrue(!response.meta.cached || (response.meta.ageMs ?? Infinity) <= minute, JSON.stringify(response.meta))
    })))

  // Modes, which say nothing on Windows, where the cache's folder takes its access list from the state directory's.
  it.effect.skipIf(process.platform === "win32")(
    "keeps cached pages readable by this user only",
    () =>
      run(Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, fetch } = yield* setUp()
        yield* fetch({ maxAgeMs: minute })
        const folder = `${directory}/cache`
        const files = yield* fileSystem.readDirectory(folder)
        assert.deepStrictEqual(files, [`${Cache.keyOf(request())}.json`])
        assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o700)
        assert.strictEqual((yield* fileSystem.stat(`${folder}/${files[0]}`)).mode & 0o777, 0o600)
      }))
  )

  // A mode, which says nothing on Windows, where the cache's folder takes its access list from the state directory's.
  it.effect.skipIf(process.platform === "win32")(
    "tightens a cache folder that others can read as it keeps a result",
    () =>
      run(Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* openedStateDirectory
        yield* fileSystem.makeDirectory(`${directory}/cache`, { mode: 0o755 })
        yield* fileSystem.chmod(`${directory}/cache`, 0o755)
        const { fetch } = yield* fetchingThrough(yield* open(directory))
        yield* fetch({ maxAgeMs: minute })
        assert.strictEqual((yield* fileSystem.stat(`${directory}/cache`)).mode & 0o777, 0o700)
      }))
  )

  it.effect("keeps nothing once the state directory is removed", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* newStateDirectory
      yield* Effect.scoped(Effect.gen(function*() {
        const { fetch } = yield* fetchingThrough(yield* open(directory))
        yield* fetch({ maxAgeMs: minute })
        assert.isTrue((yield* fetch({ maxAgeMs: minute })).meta.cached)
      }))
      yield* fileSystem.remove(directory, { recursive: true })
      const { fetch, loads } = yield* fetchingThrough(yield* open(directory))
      assert.isFalse((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* loads, 1)
    })))

  it.effect("keeps its results for the next Engine on the same state directory", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      yield* Effect.scoped(Effect.gen(function*() {
        const { fetch } = yield* fetchingThrough(yield* open(directory))
        yield* fetch({ maxAgeMs: minute })
      }))
      const { fetch, loads } = yield* fetchingThrough(yield* open(directory))
      assert.isTrue((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* loads, 0)
    })))

  it.effect("loads live when a cached file cannot be read, with a warning, or is missing, and caches it again", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, fetch, loads } = yield* setUp()
      const file = `${directory}/cache/${Cache.keyOf(request())}.json`
      yield* fetch({ maxAgeMs: minute })

      yield* fileSystem.writeFileString(file, "{\"storedAt\": 0, \"response\": ")
      const unreadable = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(unreadable.value.meta.cached)
      assert.include(unreadable.messages, "The cache could not be read, so the page is loaded live")
      assert.isTrue((yield* fetch({ maxAgeMs: minute })).meta.cached)

      yield* fileSystem.remove(file)
      const missing = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(missing.value.meta.cached)
      assert.deepStrictEqual(missing.messages, [])
      assert.isTrue((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* loads, 3)
    })))

  it.effect("reads a result kept while a cost counted language model tokens, and gives it at no cost without the count", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, fetch, loads } = yield* setUp()
      yield* fetch({ maxAgeMs: minute })
      // The file as an Engine of then wrote it, its cost counting tokens, under the row the first Fetch indexed.
      const kept = loaded("ok", "request-earlier")
      const earlier = { ...kept, meta: { ...kept.meta, cost: { ...kept.meta.cost, llmTokens: 0 } } }
      yield* fileSystem.writeFileString(
        `${directory}/cache/${Cache.keyOf(request())}.json`,
        JSON.stringify({ storedAt: 0, response: earlier })
      )
      const read = yield* logging(fetch({ maxAgeMs: minute }))
      assert.deepStrictEqual(read.messages, [])
      assert.isTrue(read.value.meta.cached)
      assert.deepStrictEqual(read.value.data, kept.data)
      assert.deepStrictEqual(read.value.meta.cost, { bytes: 0, browserMs: 0 })
      assert.strictEqual(yield* loads, 1)
    })))

  it.effect("leaves a result kept before results carried their attempts unread, and loads live without a warning", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* newStateDirectory
      // The key the earlier format gave the request: its fields under the number 1.
      const fetched = request()
      const earlierKey = createHash("sha256").update(JSON.stringify([
        1,
        "",
        new URL(fetched.url).href,
        fetched.formats.toSorted(),
        fetched.fullPage,
        fetched.mode,
        null,
        null,
        { default: true }
      ])).digest("hex")
      // A result in the earlier format, with no `meta.attempts`, kept in its row and its file.
      const { attempts: _, ...earlierMeta } = loaded("ok", "request-earlier").meta
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${earlierKey}, 0, ${hour})`
      }))
      yield* fileSystem.makeDirectory(`${directory}/cache`)
      yield* fileSystem.writeFileString(
        `${directory}/cache/${earlierKey}.json`,
        JSON.stringify({ storedAt: 0, response: { data: loaded("ok", "request-earlier").data, meta: earlierMeta } })
      )
      const { fetch, loads } = yield* fetchingThrough(yield* open(directory))
      const live = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(live.value.meta.cached)
      assert.deepStrictEqual(live.messages, [])
      assert.strictEqual(yield* loads, 1)
    })))

  it.effect("leaves a result kept before a page's Formats were bounded unread, and loads live without a warning", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* newStateDirectory
      // The key the earlier format gave the request: its fields under the number 5.
      const fetched = request()
      const earlierKey = createHash("sha256").update(JSON.stringify([
        5,
        "",
        new URL(fetched.url).href,
        fetched.formats.toSorted(),
        fetched.fullPage,
        fetched.mode,
        null,
        null,
        null,
        null,
        { default: true },
        null
      ])).digest("hex")
      // A result in that format, which may hold Formats past the bound, kept in its row and its file.
      yield* Effect.scoped(Effect.gen(function*() {
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at) VALUES (${earlierKey}, 0, ${hour})`
      }))
      yield* fileSystem.makeDirectory(`${directory}/cache`)
      yield* fileSystem.writeFileString(
        `${directory}/cache/${earlierKey}.json`,
        JSON.stringify({ storedAt: 0, response: loaded("ok", "request-earlier") })
      )
      const { fetch, loads } = yield* fetchingThrough(yield* open(directory))
      const live = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(live.value.meta.cached)
      assert.deepStrictEqual(live.messages, [])
      assert.strictEqual(yield* loads, 1)
    })))

  it.effect("starts with a cache it cannot use, loads live, and says so only when a request allows a maximum age", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* openedStateDirectory
      // A file where the cache's folder belongs.
      yield* fileSystem.writeFileString(`${directory}/cache`, "")
      const { fetch, loads } = yield* fetchingThrough(yield* open(directory))
      const unasked = yield* logging(fetch())
      assert.isFalse(unasked.value.meta.cached)
      assert.deepStrictEqual(unasked.messages, [])
      const asked = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(asked.value.meta.cached)
      assert.deepStrictEqual(asked.messages, ["The result could not be cached"])
      assert.isFalse((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* loads, 3)
    })))

  it.effect("keeps no result whose file would leave the disk's free space under the floor, and returns it all the same", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // The room as the floor reads it: ten bytes over a floor of a megabyte,
      // fewer than the result's file takes, and a database with free pages of
      // its own, which a cache's file cannot use.
      const room = Effect.succeed({ fileSystem: 1_024 * 1_024 + 10, database: 1_024 * 1_024 * 1_024, running: 0 })
      const { fetch, loads } = yield* fetchingThrough(
        yield* open(directory, { floor: yield* floorFor(1_024 * 1_024, room, 1_000) })
      )
      const first = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(first.value.meta.cached)
      assert.deepStrictEqual(first.messages, ["The result could not be cached"])
      // Kept nothing, so the next is loaded live too.
      assert.isFalse((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* loads, 2)
      assert.deepStrictEqual((yield* keptIn(directory)).files, [])
      // A megabyte more of the file system's free space keeps it.
      const roomier = yield* newStateDirectory
      const enough = Effect.succeed({ fileSystem: 2 * 1_024 * 1_024, database: 0, running: 0 })
      const kept = yield* fetchingThrough(
        yield* open(roomier, { floor: yield* floorFor(1_024 * 1_024, enough, 1_000) })
      )
      yield* kept.fetch({ maxAgeMs: minute })
      assert.isTrue((yield* kept.fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* kept.loads, 1)
    })))

  it.effect("counts a result's file in whole blocks of its file system's size, with its row in the index, though its text takes fewer bytes", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const megabyte = 1_024 * 1_024
      // One result's file, kept by a cache of its own: its text's bytes, and
      // its key's, for its row in the index.
      const measured = yield* newStateDirectory
      yield* (yield* fetchingThrough(yield* open(measured))).fetch({ maxAgeMs: minute })
      const { files, keys } = yield* keptIn(measured)
      const textBytes = Number((yield* fileSystem.stat(`${measured}/cache/${files[0]}`)).size)
      const indexBytes = Storage.writtenBytesOfIndexRow(Buffer.byteLength(keys[0] ?? "") + 32)
      // Room over the floor for the index's row, written twice, and for the
      // text, but a byte short of the text's whole blocks.
      const stored = (blockBytes: number, fileSystemBytes: number) =>
        Effect.gen(function*() {
          const directory = yield* newStateDirectory
          const room = Effect.succeed({ fileSystem: fileSystemBytes, database: 0, running: 0, blockBytes })
          const { fetch } = yield* fetchingThrough(yield* open(directory, { floor: yield* floorFor(megabyte, room) }))
          return (yield* logging(fetch({ maxAgeMs: minute }))).messages
        })
      const fourKiB = Storage.writtenBytesOfFile(textBytes, 4_096)
      assert.isAbove(fourKiB, textBytes)
      assert.deepStrictEqual(yield* stored(4_096, megabyte + 2 * indexBytes + fourKiB - 1), [
        "The result could not be cached"
      ])
      assert.deepStrictEqual(yield* stored(4_096, megabyte + 2 * indexBytes + fourKiB), [])
      // Blocks of 64 KiB, which the room it read gives.
      assert.deepStrictEqual(yield* stored(65_536, megabyte + 2 * indexBytes + fourKiB), [
        "The result could not be cached"
      ])
    })))

  it.effect("counts the other files the Engine is writing, read before the room, so that one that lands as the room is read counts twice", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const megabyte = 1_024 * 1_024
      // A megabyte over the floor: room for this result alone, and not with
      // another megabyte being written. That other file lands, its bytes
      // released, as this result's store reads the room; the room it read
      // is what it was before the file landed.
      const written = yield* Scope.make()
      const room = Scope.close(written, Exit.void).pipe(
        Effect.as({ fileSystem: 2 * megabyte, database: 0, running: 0 })
      )
      const floor = yield* floorFor(megabyte, room)
      yield* floor.pending.hold(() => Effect.succeed(megabyte)).pipe(Scope.provide(written))
      const { fetch } = yield* fetchingThrough(yield* open(directory, { floor }))
      const first = yield* logging(fetch({ url: "https://example.com/first", maxAgeMs: minute }))
      assert.deepStrictEqual(first.messages, ["The result could not be cached"])
      // With nothing else being written, it is kept.
      const second = yield* logging(fetch({ url: "https://example.com/second", maxAgeMs: minute }))
      assert.deepStrictEqual(second.messages, [])
      assert.strictEqual((yield* keptIn(directory)).files.length, 1)
    })))

  it.effect("decides a result's room in a transaction of the database, which holds the lock claims and submits take", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // The room reader asks SQLite whether its connection is in a
      // transaction: one cannot begin inside another.
      const inTransaction: Array<boolean> = []
      const room = storage.sql.unsafe("BEGIN").pipe(
        Effect.andThen(storage.sql.unsafe("ROLLBACK")),
        Effect.as(false),
        Effect.catch(() => Effect.succeed(true)),
        Effect.tap((inside) => Effect.sync(() => inTransaction.push(inside))),
        Effect.as({ fileSystem: 1_024 * 1_024 * 1_024, database: 0, running: 0 })
      )
      const cache = yield* Cache.layer(directory, { floor: yield* floorFor(1_024 * 1_024, room) }).pipe(
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build,
        Effect.map(Context.get(Cache.Cache))
      )
      const { fetch } = yield* fetchingThrough(cache)
      const first = yield* logging(fetch({ maxAgeMs: minute }))
      assert.deepStrictEqual(first.messages, [])
      assert.deepStrictEqual(inTransaction, [true])
    })))

  it.effect("returns a result whose store failed, though its rollback failed too, and the SQL client gave both as defects", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // A transaction whose rollback fails: the client gives its body's
      // failure and the rollback's error, each as a defect.
      const failingRollback = new Proxy(storage.sql, {
        get: (target, property, receiver) =>
          property === "withTransaction"
            ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(effect).pipe(
                Effect.catchCause((cause) =>
                  Effect.failCause(
                    Cause.combine(
                      Cause.die(Cause.squash(cause)),
                      Cause.die(
                        new SqlError({ reason: new UnknownError({ cause: new Error("the rollback failed") }) })
                      )
                    )
                  )
                )
              )
            : Reflect.get(target, property, receiver)
      })
      // Too little room, so the cache refuses the result in its transaction.
      const room = Effect.succeed({ fileSystem: 1_024 * 1_024 + 10, database: 0, running: 0 })
      const cache = yield* Cache.layer(directory, { floor: yield* floorFor(1_024 * 1_024, room) }).pipe(
        Layer.provide(
          Layer.succeed(Storage.Storage, Storage.Storage.of({ sql: failingRollback, newer: Storage.neverNewer }))
        ),
        Layer.build,
        Effect.map(Context.get(Cache.Cache))
      )
      const { fetch } = yield* fetchingThrough(cache)
      const first = yield* logging(fetch({ maxAgeMs: minute }))
      assert.isFalse(first.value.meta.cached)
      assert.deepStrictEqual(first.messages, ["The result could not be cached"])
    })))

  it.effect("keeps no result whose file would take the room the job items running keep for their outcomes", () =>
    run(Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // The room that kept a result's file above, but with 100 items running,
      // each of which may still write 10,000 bytes, twice.
      const room = Effect.succeed({ fileSystem: 2 * 1_024 * 1_024, database: 0, running: 100 })
      const { fetch, loads } = yield* fetchingThrough(
        yield* open(directory, { floor: yield* floorFor(1_024 * 1_024, room, 10_000) })
      )
      const first = yield* logging(fetch({ maxAgeMs: minute }))
      assert.deepStrictEqual(first.messages, ["The result could not be cached"])
      assert.isFalse((yield* fetch({ maxAgeMs: minute })).meta.cached)
      assert.strictEqual(yield* loads, 2)
    })))
})
