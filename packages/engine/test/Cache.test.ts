// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Blocked, FetchRequest, type FetchResponse, type Verdict } from "@xrio/contract"
import { Clock, Context, Effect, FileSystem, Layer, Logger, type Path, Ref, Schema, type Scope } from "effect"
import { TestClock } from "effect/testing"
import * as Cache from "../src/Cache.ts"
import * as Storage from "../src/Storage.ts"

const request = (fields: Readonly<Record<string, unknown>> = {}) =>
  Schema.decodeUnknownSync(FetchRequest)({ url: "https://example.com/article", ...fields })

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
    timingsMs: { total: 1_200 },
    cost: { bytes: 52_000, llmTokens: 0 }
  }
})

/**
 * A cache in a new state directory, with its Storage there, and a Fetch
 * through it that counts its live loads: each loads a page whose Verdict is
 * `verdict`, and is given its own id.
 */
const setUp = (settings: Cache.CacheSettings = {}) =>
  Effect.gen(function*() {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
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

/** Fetches through `cache`, counting the live loads, which give a page of the Verdict asked for. */
const fetchingThrough = (cache: Cache.Cache["Service"]) =>
  Effect.gen(function*() {
    const loads = yield* Ref.make(0)
    let ids = 0
    const fetch = (
      fields: Readonly<Record<string, unknown>> = {},
      live: (requestId: string) => Effect.Effect<FetchResponse, Blocked> = (requestId) =>
        Effect.succeed(loaded("ok", requestId))
    ) =>
      Effect.gen(function*() {
        const requestId = `request-${++ids}`
        const startedAt = yield* Clock.currentTimeMillis
        return yield* cache.through(
          request(fields),
          { requestId, startedAt },
          Effect.andThen(Ref.update(loads, (count) => count + 1), live(requestId))
        )
      })
    return { fetch, loads: Ref.get(loads) }
  })

const minute = 60_000

/** A live load of an empty page, which is a result whose Verdict is not ok. */
const empty = (requestId: string) => Effect.succeed(loaded("empty", requestId))

/** A live load the site refused. */
const blocked = () =>
  Effect.fail(new Blocked({ message: "The site refused the page", verdict: "blocked", attempts: 1 }))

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
      assert.deepStrictEqual(second.meta.cost, { bytes: 0, llmTokens: 0 })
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
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      for (const maxAgeMs of [-1, 1.5, Number.NaN]) {
        const error = yield* Effect.flip(open(directory, { maxAgeMs }))
        assert.strictEqual(error._tag, "InvalidCacheSettings", String(maxAgeMs))
      }
    })))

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
        { country: "US" },
        { persona: { os: "linux" } },
        { referer: null },
        { referer: "https://www.google.com/" }
      ]
      for (const [index, fields] of others.entries()) {
        const response = yield* fetch({ maxAgeMs: minute, ...fields })
        assert.isFalse(response.meta.cached, JSON.stringify(fields))
        assert.strictEqual(yield* loads, index + 2)
      }
    })))

  it.effect("keeps apart the results of Engines whose own settings that change a result differ", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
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
      const moving: Clock.Clock = {
        currentTimeMillisUnsafe: millis,
        currentTimeMillis: Effect.sync(millis),
        currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
        currentTimeNanos: base.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration)
      }
      const response = yield* fetch({ maxAgeMs: minute }).pipe(Effect.provideService(Clock.Clock, moving))
      assert.isTrue(!response.meta.cached || (response.meta.ageMs ?? Infinity) <= minute, JSON.stringify(response.meta))
    })))

  it.effect("keeps cached pages readable by this user only", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, fetch } = yield* setUp()
      yield* fetch({ maxAgeMs: minute })
      const folder = `${directory}/cache`
      const files = yield* fileSystem.readDirectory(folder)
      assert.deepStrictEqual(files, [`${Cache.keyOf(request())}.json`])
      assert.strictEqual((yield* fileSystem.stat(folder)).mode & 0o777, 0o700)
      assert.strictEqual((yield* fileSystem.stat(`${folder}/${files[0]}`)).mode & 0o777, 0o600)
    })))

  it.effect("tightens a cache folder that others can read as it keeps a result", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      yield* fileSystem.makeDirectory(`${directory}/cache`, { mode: 0o755 })
      yield* fileSystem.chmod(`${directory}/cache`, 0o755)
      const { fetch } = yield* fetchingThrough(yield* open(directory))
      yield* fetch({ maxAgeMs: minute })
      assert.strictEqual((yield* fileSystem.stat(`${directory}/cache`)).mode & 0o777, 0o700)
    })))

  it.effect("keeps nothing once the state directory is removed", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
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
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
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

  it.effect("starts with a cache it cannot use, loads live, and says so only when a request allows a maximum age", () =>
    run(Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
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
})
