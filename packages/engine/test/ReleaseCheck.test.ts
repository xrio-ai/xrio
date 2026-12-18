// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  References,
  Result,
  Scheduler,
  Schema
} from "effect"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ReleaseCheckState } from "xrio-contract"
import * as Engine from "../src/Engine.ts"
import { personaLibraryFolder } from "../src/Files.ts"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"
import * as ReleaseCheck from "../src/ReleaseCheck.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import { OwnLibraryFolder } from "../src/SessionPool.ts"
import * as Storage from "../src/Storage.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import { executableOfBuildCarrying, unknownKey, unreadableOwnLibrary } from "./BuildFolder.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { migrateAsNewer, readAsNewer, refusal } from "./NewerEngine.ts"
import { newStateDirectory } from "./Paths.ts"
import { type Answer, listOf, serveReleases } from "./ReleaseServer.ts"
import { makeTestKey, signedList, type TestKey, testKey, trusting } from "./ReleaseSigning.ts"
import { makeFakeProxy } from "./Servers.ts"
import { makeStandInBrowser } from "./StandInBrowser.ts"

const json = { "content-type": "application/json" }

/**
 * A list with a newer security build of 156 for `linux-x64`, 156.0.8078.95,
 * beside builds the check must pass over for it: a newer one that fixes no
 * security issue, one for another platform alone, and a nightly next build;
 * and a security build of 157, which needs another release of xrio.
 */
const list = signedList({
  issuedAt: 1,
  builds: [
    { version: "156.0.8078.80", security: true, downloads: { "linux-x64": {} } },
    { version: "156.0.8078.95", security: true, downloads: { "linux-x64": {} } },
    { version: "156.0.8078.99", security: false, downloads: { "linux-x64": {} } },
    { version: "156.0.8078.120", security: true, downloads: { "darwin-arm64": {} } },
    { version: "156.0.8078.121", channel: "next", security: true, downloads: { "linux-x64": {} } },
    { version: "157.0.8100.10", security: true, downloads: { "linux-x64": {} } }
  ]
})

/** A browser this release runs, made for its version, as it runs any build of its major version. */
const running: ReleaseCheck.RunningBrowser = {
  xrioBrowser: true,
  version: "156.0.8078.80",
  build: undefined,
  runnable: { madeFor: "156.0.8078.80", personaSchema: 1 }
}

/**
 * Keeps, as a read of the list at `url` by a release that trusts `key`, the
 * test key by default, keeps it (`VerifiedLists.keepNewer`), a list signed
 * by that key that names `versions` among its security builds for the
 * tests' platform, none installable, issued at `issuedAt`: by default before
 * the tests' lists, as a list read on an earlier day. It fails the test
 * where the list is refused.
 */
const keepList = (url: string, versions: ReadonlyArray<string>, issuedAt = 0, key: TestKey = testKey) =>
  Effect.gen(function*() {
    const text = JSON.stringify({
      issuedAt,
      builds: versions.map((version) => ({ version, security: true, downloads: { "linux-x64": {} } }))
    })
    const read = Result.getOrThrow(ReleaseList.opened(Buffer.from(signedList(text, [key])), [key.trusted]))
    const refused = yield* VerifiedLists.keepNewer(urlOf(url), read).pipe(trusting([key]))
    if (refused !== undefined) assert.fail(`the list to keep was refused: ${refused}`)
  })

/** A list issued at `issuedAt` that names the security build `version` alone, for the tests' platform. */
const naming = (issuedAt: number, version: string) => ({
  issuedAt,
  builds: [{ version, security: true, downloads: { "linux-x64": {} } }]
})

/** A browser like `running` of `version`. */
const runningAt = (version: string): ReleaseCheck.RunningBrowser => ({ ...running, version })

/** The newest build on `list`, of a release made for its major version: a browser told of nothing. */
const newest: ReleaseCheck.RunningBrowser = {
  ...running,
  version: "157.0.8100.10",
  runnable: { madeFor: "157.0.8100.10", personaSchema: 1 }
}

/** The warnings logged while a test runs, by their messages, and the build each names in its `version` field. */
const warnings = () => {
  const logged: Array<string> = []
  const versions: Array<unknown> = []
  const reasons: Array<unknown> = []
  const logger = Logger.make((options) => {
    if (options.logLevel !== "Warn") return
    logged.push(String(options.message))
    const annotations = options.fiber.getRef(References.CurrentLogAnnotations)
    versions.push(annotations["version"])
    reasons.push(annotations["reason"])
  })
  return { logged, versions, reasons, layer: Logger.layer([logger]) }
}

/**
 * The warning Effect's test clock logs, on the live clock, when a test uses
 * time without moving the test clock for a while, as a slow runner's can
 * while a case waits on the live clock: no line of the check's own.
 */
const testClockWarning = "A test is using time, but is not advancing the test clock, which may result in the test "
  + "hanging. Use TestClock.adjust to manually advance the time."

/** The warnings of `logged` but the test clock's own (`testClockWarning`). */
const withoutTestClockWarning = (logged: ReadonlyArray<string>) =>
  logged.filter((message) => message !== testClockWarning)

/** What the check reports while a test runs (`ReleaseCheck.run`'s `report`), in order, and the callback that gathers it. */
const reports = () => {
  const reported: Array<ReleaseCheckState> = []
  const report = (state: ReleaseCheckState) =>
    Effect.sync(() => {
      reported.push(state)
    })
  return { reported, report }
}

/** A pause on the live clock, which a test clock does not hold, as while the server answers. */
const pause = (ms: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, ms)))

// How long eventually waits. On a hosted Windows runner, what one case waited
// for once took longer than the 15 s its 1,000 looks then took, where a test
// stalled for 54 s in another run, so there it waits up to 60 s.
const waitLimit = process.platform === "win32" ? 60_000 : 5_000

/**
 * Waits, on the live clock, until `holds` does, looking every 5 ms, and fails
 * the test once `within` milliseconds have passed since its first look,
 * naming `what` it waited for. It waits by the time, not by a count of looks,
 * since a 5 ms pause takes longer where the system's timers are coarser, as on
 * Windows. `between` runs between two looks, after the pause, given the
 * milliseconds that pause took.
 */
const eventually = (
  holds: () => boolean,
  what = "the condition",
  within = waitLimit,
  between: (pausedMs: number) => Effect.Effect<void> = () => Effect.void
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const deadline = Date.now() + within
    const look: Effect.Effect<void> = Effect.suspend(() => {
      if (holds()) return Effect.void
      if (Date.now() >= deadline) return Effect.sync(() => assert.fail(`${what} never held within ${within / 1_000} s`))
      const pausedAt = Date.now()
      return pause(5).pipe(Effect.andThen(Effect.suspend(() => between(Date.now() - pausedAt))), Effect.andThen(look))
    })
    return look
  })

/**
 * `eventually`, with the test clock moved on, at each look, by the time its
 * pause took on the live clock: for checks on connections of their own to
 * one database file, which can meet each other's lock. A statement that
 * meets another connection's lock sleeps between its tries on the test clock
 * (`Storage.retryingOnLock`), which nothing else moves while the test waits
 * on the live clock, so it would wait for ever, where it waits as long as
 * the other's transaction lasts once the test clock goes on as the live one
 * does. On a hosted Windows runner, whose writes take longer, a case of two
 * such checks waited out its minute. Its log shows only the wait running out,
 * so the meeting of the two locks is the likely cause, read from this code and
 * shown by the case with another Engine's lock below, not one seen there.
 */
const eventuallyAsTimePasses = (holds: () => boolean, what = "the condition", within = waitLimit) =>
  eventually(holds, what, within, (pausedMs) => TestClock.adjust(Duration.millis(pausedMs)))

/** A moment on the live clock, for whatever the server or the check would still do, were it to do anything. */
const settle = pause(100)

const urlOf = (url: string) => Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(url)

/** One opening of `storage`, for the test's scope, which every check given it shares. */
const opened = <E, R>(storage: Layer.Layer<Storage.Storage, E, R>) =>
  Effect.map(Layer.build(storage), (context) => Layer.succeed(Storage.Storage, Context.get(context, Storage.Storage)))

/** One database in memory, which every check of a test shares, as the Engines on one state directory do. */
const sharedStorage = opened(Storage.layerMemory)

/**
 * The check of the list at `url`, run in the background on `storage` until
 * the test ends, by a release that trusts `keys`, the test key by default:
 * in the test's scope, so that it stops before its database and its list
 * do, as the Engine's does.
 */
const checking = (
  storage: Layer.Layer<Storage.Storage>,
  url: string,
  browser = running,
  platform = "linux-x64",
  report?: (state: ReleaseCheckState) => Effect.Effect<void>,
  keys: ReadonlyArray<TestKey> = [testKey]
) =>
  Effect.gen(function*() {
    const fiber = yield* Effect.forkScoped(
      ReleaseCheck.run({ list: urlOf(url) }, browser, platform, report).pipe(trusting(keys), Effect.provide(storage))
    )
    // Stopped first as the test ends, the test clock moved through the closing grace, as a closing Engine's time passes.
    yield* Effect.addFinalizer(() => stop(fiber))
    return fiber
  })

/** Runs `use` with the SQL client of `storage`'s database, and that database as its Storage. */
const withStorage = <A, E>(
  storage: Layer.Layer<Storage.Storage>,
  use: (sql: Storage.Storage["Service"]["sql"]) => Effect.Effect<A, E, Storage.Storage>
) => Effect.flatMap(Storage.Storage, ({ sql }) => use(sql)).pipe(Effect.provide(storage))

/**
 * Holds this Engine's one connection to `storage`'s database, as a statement
 * or a transaction of its own does, until the returned effect releases it.
 * It reserves the connection, as the claim does, and so takes no lock of the
 * database's.
 */
const holdConnection = (storage: Layer.Layer<Storage.Storage>) =>
  Effect.gen(function*() {
    const release = yield* Deferred.make<void>()
    const taken = yield* Deferred.make<void>()
    yield* Effect.forkChild(
      withStorage(storage, (sql) =>
        Effect.scoped(
          Effect.andThen(sql.reserve, Effect.andThen(Deferred.succeed(taken, undefined), Deferred.await(release)))
        ))
    )
    yield* Deferred.await(taken)
    return Deferred.succeed(release, undefined)
  })

/**
 * The live clock, but for `onRead`, called each time the monotonic clock is
 * read, as Storage reads it only once a try has met a lock.
 */
const readingClock = (onRead: () => void) =>
  Effect.map(Clock.clockWith(Effect.succeed), (live): Clock.Clock => {
    const monotonicTimeNanosUnsafe = () => {
      onRead()
      return live.monotonicTimeNanosUnsafe()
    }
    return {
      currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
      currentTimeMillis: live.currentTimeMillis,
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe,
      monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
      sleep: (duration) => live.sleep(duration)
    }
  })

/**
 * `ours`, one Engine's connection to a database file, and `release`, which
 * lets go of the write lock another Engine's connection to that file holds,
 * in a transaction of its own, from before this returns, and returns once
 * that transaction has ended.
 */
const lockedByAnother = Effect.gen(function*() {
  const directory = yield* newStateDirectory
  const [ours, theirs] = [yield* opened(Storage.layer(directory)), yield* opened(Storage.layer(directory))]
  const release = yield* Deferred.make<void>()
  const held = yield* Deferred.make<void>()
  const holder = yield* Effect.forkChild(
    withStorage(theirs, (sql) =>
      sql.withTransaction(
        Effect.andThen(
          sql`INSERT INTO release_checks (list, checked_at) VALUES ('another list', 0)`,
          Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release))
        )
      ))
  )
  yield* Deferred.await(held)
  return { ours, release: Effect.andThen(Deferred.succeed(release, undefined), Fiber.join(holder)) }
})

/**
 * The check of the list `server` serves, on `ours`, in the test's scope,
 * with `reads`, how often it has read the monotonic clock, and `onRead`,
 * which a test may set to act as it reads it.
 */
const checkingOn = (ours: Layer.Layer<Storage.Storage>, server: { readonly origin: string }) =>
  Effect.gen(function*() {
    const clock = { reads: 0, onRead: () => {} }
    const reading = yield* readingClock(() => {
      clock.reads += 1
      clock.onRead()
    })
    const fiber = yield* Effect.forkScoped(
      ReleaseCheck.run({ list: urlOf(`${server.origin}/releases.json`) }, running, "linux-x64").pipe(
        trusting(),
        Effect.provide(ours),
        Effect.provideService(Clock.Clock, reading)
      )
    )
    return { fiber, clock }
  })

/** The claims on `ours`, but for the other Engine's row. */
const claimsOn = (ours: Layer.Layer<Storage.Storage>) =>
  withStorage(ours, (sql) => sql`SELECT list FROM release_checks WHERE list <> 'another list'`)

/**
 * Stops a check, as its Engine closes, moving the test clock through the
 * closing grace meanwhile; `asItCloses` runs as the close begins, as when
 * another Engine keeps its result then.
 */
const stop = <A, E, E2 = never, R = never>(
  fiber: Fiber.Fiber<A, E>,
  asItCloses: Effect.Effect<unknown, E2, R> = Effect.void
) =>
  Effect.gen(function*() {
    const stopping = yield* Effect.forkChild(Fiber.interrupt(fiber))
    yield* asItCloses
    for (let step = 0; step < 10 && stopping.pollUnsafe() === undefined; step++) {
      yield* TestClock.adjust("250 millis")
      yield* settle
    }
    yield* Fiber.join(stopping)
  })

/** A server that answers each path as `answer` says, the list by default, and a database for its checks. */
const setUp = (answer: (path: string) => Answer = () => [200, json, list]) =>
  Effect.all({ server: serveReleases(answer), storage: sharedStorage })

/** A day and the database's longest wait for its lock: the least time between two claims, as `ReleaseCheck` counts it. */
const claimApart = Duration.sum(ReleaseCheck.interval, Storage.lockWait)

/** As another Engine keeps today's result of the list at `url`, .95, for the claim under way. */
const keepTodays = (storage: Layer.Layer<Storage.Storage>, url: string) =>
  withStorage(
    storage,
    (sql) =>
      Effect.andThen(
        keepList(url, ["156.0.8078.95"], 1),
        sql`UPDATE release_checks SET read_claim = checked_at`
      )
  )

/** The warning of yesterday's build, .90, to an Engine running .80. */
const yesterdays = "A newer security build of Xrio Browser, 156.0.8078.90, is available: this Engine runs 156.0.8078.80"

const newer = "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.80"

describe("ReleaseCheck", () => {
  it.effect("logs which entry of this release's own Persona library it cannot read, and why, without the decoder's words", () => {
    const { layer, logged, reasons } = warnings()
    return Effect.gen(function*() {
      const { folder, refused } = yield* unreadableOwnLibrary
      const runnable = yield* ReleaseCheck.runnableOrNone().pipe(Effect.provideService(OwnLibraryFolder, folder))
      assert.deepStrictEqual(runnable, { madeFor: undefined, personaSchema: undefined })
      assert.deepStrictEqual(logged, [
        "The release check could not read the Persona library, and names no build runnable"
      ])
      assert.deepStrictEqual(reasons, [`${refused}: this release cannot read it`])
      assert.notInclude(String(reasons[0]), unknownKey)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  })

  it.effect("reports stable security builds, passing over a newer next build", () =>
    Effect.gen(function*() {
      for (
        const [browser, found] of [
          [running, { state: "newer", version: "156.0.8078.95", warning: newer }],
          [newest, { state: "current" }]
        ] as const
      ) {
        const { layer } = warnings()
        yield* Effect.gen(function*() {
          const { report, reported } = reports()
          const { server, storage } = yield* setUp()
          yield* checking(
            storage,
            `${server.origin}/releases.json`,
            browser,
            "linux-x64",
            report
          )
          yield* eventually(() => reported.length > 0, "a report")
          assert.deepStrictEqual(reported.at(-1), found)
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    }))

  it.effect("reports nothing while no read of the list is known, as when it cannot be read", () =>
    Effect.gen(function*() {
      const { report, reported } = reports()
      const { server, storage } = yield* setUp(() => [500, {}, "no"])
      yield* checking(storage, `${server.origin}/releases.json`, running, "linux-x64", report)
      yield* eventually(() => server.received.length === 1)
      yield* settle
      assert.deepStrictEqual(reported, [])
    }).pipe(Effect.scoped))

  it.effect("reads the list once a day, and warns of a newer security build of its version on its platform", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, [newer])
      assert.lengthOf(server.received, 1)
      yield* TestClock.adjust("23 hours")
      yield* settle
      assert.lengthOf(server.received, 1)
      // Not at a day, which a claim's wait for the lock could have cut short, but the lock's wait after.
      yield* TestClock.adjust("1 hour")
      yield* settle
      assert.lengthOf(server.received, 1)
      yield* TestClock.adjust(Storage.lockWait)
      yield* eventually(() => logged.length === 2)
      assert.lengthOf(server.received, 2)
      assert.deepStrictEqual(logged, [newer, newer])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("sends the list's host and that the connection closes, and nothing else", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      yield* checking(storage, `${server.origin}/releases.json?channel=stable`)
      yield* eventually(() => server.received.length === 1)
      assert.deepStrictEqual(server.received, [{
        line: "GET /releases.json?channel=stable HTTP/1.1",
        headers: [`Host: ${server.origin.slice("http://".length)}`, "Connection: close"]
      }])
      assert.deepStrictEqual(
        server.received[0]?.headers.map((header) => header.slice(0, header.indexOf(":"))),
        [...ReleaseList.sentHeaders]
      )
    }).pipe(Effect.scoped))

  it.effect("tells of a later major version's security build as needing a newer release of xrio", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url, runningAt("156.0.8078.95"))
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, [
        "A newer security build of Xrio Browser, 157.0.8100.10, is available for a newer release of xrio: this "
        + "Engine runs 156.0.8078.95"
      ])
      // Nothing newer than the newest build of all.
      yield* checking(storage, url, newest)
      yield* settle
      assert.lengthOf(logged, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("sends one request a day between the Engines on a state directory, however many start at once", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      for (let engine = 0; engine < 5; engine++) yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => server.received.length === 1 && logged.length >= 1)
      yield* settle
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("reads nothing within a day of another Engine's read, and warns of it against its own browser", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const url = `${server.origin}/releases.json`
      // An Engine already running the newest build of 156 reads the list first, and has nothing to say of 156.
      const first = yield* checking(storage, url, runningAt("156.0.8078.95"))
      yield* eventually(() => logged.length === 1)
      yield* Fiber.interrupt(first)
      yield* TestClock.adjust("12 hours")
      yield* checking(storage, url)
      yield* eventually(() => logged.length === 2)
      assert.strictEqual(logged[1], newer)
      assert.lengthOf(server.received, 1)
      // Due a day after the first Engine's claim, and the lock's wait, not after the second's start.
      yield* TestClock.adjust(Duration.sum(Duration.hours(12), Storage.lockWait))
      yield* eventually(() => server.received.length === 2)
      assert.lengthOf(server.received, 2)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("keeps each list's day apart, so that going back and forth between two sends one request a day each", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      for (const [index, path] of ["/a.json", "/b.json", "/a.json", "/b.json"].entries()) {
        const fiber = yield* checking(storage, `${server.origin}${path}`)
        // Its own request for the first two; for the last two, a moment in which it would send one.
        yield* index < 2 ? eventually(() => server.received.length === index + 1) : settle
        yield* Fiber.interrupt(fiber)
      }
      assert.deepStrictEqual(server.received.map(({ line }) => line), [
        "GET /a.json HTTP/1.1",
        "GET /b.json HTTP/1.1"
      ])
    }).pipe(Effect.scoped))

  it.effect("counts a read stopped in the middle, whose request may have reached the list, and stops once its grace runs out", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => "stall")
      const url = `${server.origin}/releases.json`
      const first = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // Interrupting it returns once the read's grace has run out, though the list never answers.
      const stopping = yield* Effect.forkChild(Fiber.interrupt(first))
      yield* TestClock.adjust(ReleaseCheck.closingGrace)
      yield* Fiber.join(stopping)
      yield* checking(storage, url)
      yield* settle
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped))

  it.effect("waits a day from the claim, however long the read took", () =>
    Effect.gen(function*() {
      const answers: Array<Answer> = ["stall"]
      const { server, storage } = yield* setUp(() => answers.shift() ?? [200, json, list])
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => server.received.length === 1)
      // The first read gives up after its 30 seconds; the next is due a day and the lock's wait after the first claim.
      yield* TestClock.adjust("30 seconds")
      yield* settle
      yield* TestClock.adjust("86369 seconds")
      yield* settle
      assert.lengthOf(server.received, 1)
      yield* TestClock.adjust("1 second")
      yield* settle
      assert.lengthOf(server.received, 1)
      yield* TestClock.adjust(Storage.lockWait)
      yield* eventually(() => server.received.length === 2)
      assert.lengthOf(server.received, 2)
    }).pipe(Effect.scoped))

  it.effect("reads at once when the last claim is a day or more ahead of now, as after a clock moved back that far", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const url = `${server.origin}/releases.json`
      yield* withStorage(
        storage,
        (sql) => sql`INSERT INTO release_checks (list, checked_at) VALUES (${url}, ${10 * 86_400_000})`
      )
      yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped))

  it.effect("warns once a day of a list it cannot read, keeping the builds it read before", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const answers: Array<Answer> = [[200, json, list], [503, {}, "down"]]
      const { server, storage } = yield* setUp(() => answers.shift() ?? [200, json, list])
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1)
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => logged.length === 3)
      assert.deepStrictEqual(logged, [newer, "The release check could not read the release list", newer])
      assert.lengthOf(server.received, 2)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tries its database again a minute after it fails, and goes on once it works", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      // As a table that cannot be written for now, as while another Engine holds its lock.
      yield* withStorage(storage, (sql) => sql`ALTER TABLE release_checks RENAME TO release_checks_held`)
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, ["The release check could not use its database, and tries again later"])
      yield* withStorage(storage, (sql) => sql`ALTER TABLE release_checks_held RENAME TO release_checks`)
      yield* TestClock.adjust("1 minute")
      yield* eventually(() => logged.length === 2)
      assert.deepStrictEqual(logged[1], newer)
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("reads nothing, and so claims and sends nothing, when a newer Engine migrated the database before it started", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const server = yield* serveReleases(() => [200, json, list])
      const storage = yield* opened(Storage.layer(directory))
      yield* migrateAsNewer(directory)
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, ["The release check could not use its database, and tries again later"])
      yield* settle
      assert.lengthOf(server.received, 0)
      assert.deepStrictEqual(readAsNewer(directory, "SELECT list FROM release_checks"), [])
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layer, NodeServices.layer)))
  })

  it.effect("ends once Storage finds a newer Engine's version of the database, its wait cut short, and claims nothing more", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const server = yield* serveReleases(() => [200, json, list])
      const storage = yield* opened(Storage.layer(directory))
      const fiber = yield* checking(storage, `${server.origin}/releases.json`)
      // Its first turn reads the list and keeps it, and it waits a day for the next.
      yield* eventually(() => server.received.length === 1, "the first read")
      yield* settle
      // Its own warnings alone: on a slow runner the test clock's lands among them while the case waits on the live
      // clock (`testClockWarning`).
      const before = withoutTestClockWarning(logged)
      yield* migrateAsNewer(directory)
      // Another of the Engine's statements is the first Storage refuses: the check's wait ends with it.
      yield* Effect.flip(withStorage(storage, (sql) => sql`SELECT 1`))
      yield* settle
      assert.isDefined(fiber.pollUnsafe(), "the check still runs")
      yield* TestClock.adjust(Duration.times(ReleaseCheck.interval, 2))
      yield* settle
      assert.lengthOf(server.received, 1)
      assert.deepStrictEqual(withoutTestClockWarning(logged), before)
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layer, NodeServices.layer)))
  })

  it.effect("waits twice as long after each failure of its database in a row, up to a day", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      yield* withStorage(storage, (sql) => sql`ALTER TABLE release_checks RENAME TO release_checks_held`)
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1, "the first failure")
      // A minute, doubled after each failure: 1, 2, 4 and so on to 1,024 minutes, then a day, and a day again.
      const waits = [...Array.from({ length: 11 }, (_, failures) => 2 ** failures), 1_440, 1_440]
      for (const [index, minutes] of waits.entries()) {
        yield* TestClock.adjust(Duration.millis(minutes * 60_000 - 1))
        yield* settle
        assert.lengthOf(logged, index + 1, `tried again before ${minutes} minutes had passed`)
        yield* TestClock.adjust("1 millis")
        yield* eventually(() => logged.length === index + 2, `the try after ${minutes} minutes`)
      }
      const failed = "The release check could not use its database, and tries again later"
      assert.deepStrictEqual(logged, Array.from({ length: waits.length + 1 }, () => failed))
      // Once the database works, the next try a day later goes on.
      yield* withStorage(storage, (sql) => sql`ALTER TABLE release_checks_held RENAME TO release_checks`)
      yield* TestClock.adjust("1 day")
      yield* eventually(() => logged.length === waits.length + 2, "the turn that works once the database does")
      assert.strictEqual(logged.at(-1), newer)
      assert.lengthOf(server.received, 1)
      // A failure after that starts again from a minute: the turn that worked ended the run of failures.
      yield* withStorage(storage, (sql) => sql`ALTER TABLE release_checks RENAME TO release_checks_held`)
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => logged.length === waits.length + 3, "the turn a day after the one that worked")
      yield* TestClock.adjust(Duration.millis(60_000 - 1))
      yield* settle
      assert.lengthOf(logged, waits.length + 3, "tried again before a minute had passed")
      yield* TestClock.adjust("1 millis")
      yield* eventually(() => logged.length === waits.length + 4, "the try a minute after the failure")
      assert.deepStrictEqual(logged.slice(-2), [failed, failed])
    }).pipe(Effect.scoped, Effect.provide(layer))
  }, { timeout: 30_000 })

  it.effect("claims nothing when another Engine's claim is ahead of its clock by less than a day", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const url = `${server.origin}/releases.json`
      // Another Engine's claim, read from its clock a millisecond later than this one's, written first.
      yield* withStorage(
        storage,
        (sql) =>
          Effect.andThen(
            keepList(url, []),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, 1, 1)`
          )
      )
      yield* checking(storage, url)
      yield* settle
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped))

  it.effect("shares one day between ways of writing one request, which differ by a fragment or a lone question mark", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const first = yield* checking(storage, `${server.origin}/releases.json#first`)
      yield* eventually(() => server.received.length === 1)
      yield* Fiber.interrupt(first)
      for (const written of ["/releases.json#second", "/releases.json?"]) {
        const fiber = yield* checking(storage, `${server.origin}${written}`)
        yield* settle
        yield* Fiber.interrupt(fiber)
      }
      assert.deepStrictEqual(server.received.map(({ line }) => line), ["GET /releases.json HTTP/1.1"])
    }).pipe(Effect.scoped))

  it.effect("warns, with no request of its own, of a read another Engine had under way as it started", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      // The list answers half a second of the live clock after it is asked.
      const { server, storage } = yield* setUp(() => [200, json, list, 500])
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url, runningAt("156.0.8078.95"))
      yield* eventually(() => server.received.length === 1)
      yield* checking(storage, url)
      // It looks again a few seconds later, once the other's read has ended.
      yield* eventually(() => logged.length === 1)
      yield* TestClock.adjust("5 seconds")
      yield* eventually(() => logged.length === 2)
      assert.includeMembers(logged, [newer])
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("warns at once of what was read before while another's read is under way, and not again for the same", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 500])
      const url = `${server.origin}/releases.json`
      // Yesterday's read, which named 156.0.8078.95.
      yield* withStorage(
        storage,
        (sql) =>
          Effect.andThen(
            keepList(url, ["156.0.8078.95"]),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${-Duration.toMillis(
              claimApart
            )}, ${-Duration.toMillis(claimApart)})`
          )
      )
      yield* checking(storage, url, newest)
      yield* eventually(() => server.received.length === 1)
      yield* checking(storage, url)
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, [newer])
      // Once the read has ended, it names the same build: no second warning.
      yield* pause(600)
      yield* TestClock.adjust("5 seconds")
      yield* settle
      assert.deepStrictEqual(logged, [newer])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("keeps and tells what the list answers when the Engine closes while its read is under way", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      const first = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // As `xrio fetch` ends before the list has answered: its close waits for the answer, within its grace, and tells it.
      yield* Fiber.interrupt(first)
      assert.deepStrictEqual(logged, [newer])
      // An Engine started later tells it too, from what the first kept, with no request of its own.
      yield* checking(storage, url)
      yield* eventually(() => logged.length === 2)
      assert.deepStrictEqual(logged, [newer, newer])
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("warns of what it read, and only of it, while the database refuses its write, then keeps it", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      // Yesterday's read named 156.0.8078.90; today's list names .95.
      yield* withStorage(
        storage,
        (sql) =>
          Effect.andThen(
            keepList(url, ["156.0.8078.90"]),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${-Duration.toMillis(
              claimApart
            )}, ${-Duration.toMillis(claimApart)})`
          )
      )
      yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // As while another Engine holds the lock: writes fail, and reads, under the database's log, still work.
      yield* withStorage(
        storage,
        (sql) => sql`CREATE TRIGGER held BEFORE UPDATE ON release_checks BEGIN SELECT RAISE(ABORT, 'held'); END`
      )
      yield* eventually(() => logged.length === 2)
      // Told once its write is refused, from what it read.
      assert.deepStrictEqual(logged, [
        "The release check could not keep what it read yet, and keeps it at its next turn",
        newer
      ])
      // Still refused at its next turn, which fails, as any failure of the database does, and waits a minute:
      // it tells nothing of yesterday's .90.
      yield* TestClock.adjust("5 seconds")
      yield* eventually(() => logged.length === 3)
      assert.strictEqual(logged[2], "The release check could not use its database, and tries again later")
      yield* withStorage(storage, (sql) => sql`DROP TRIGGER held`)
      yield* TestClock.adjust("1 minute")
      yield* settle
      assert.lengthOf(logged, 3)
      // Kept: an Engine running an older build warns from it, with no request of its own.
      yield* checking(storage, url, runningAt("156.0.8078.70"))
      yield* eventually(() => logged.length === 4)
      assert.strictEqual(
        logged[3],
        "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.70"
      )
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells, as it closes, the result of another Engine's read that it was waiting for, kept within its grace", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 500])
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url, newest)
      yield* eventually(() => server.received.length === 1)
      const waiting = yield* checking(storage, url)
      yield* settle
      assert.deepStrictEqual(logged, [])
      // It closes before the other's read has its answer, which comes within the grace.
      yield* stop(waiting)
      assert.deepStrictEqual(logged, [newer])
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("spends the day's request on a list that answers after a closing Engine's grace", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      // It answers three seconds of the live clock after it is asked, after the grace.
      const { server, storage } = yield* setUp(() => [200, json, list, 3_000])
      const url = `${server.origin}/releases.json`
      const first = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      yield* stop(first)
      assert.deepStrictEqual(logged, [])
      // Another Engine that day sends no request of its own: the day's was spent. The late answer, once it
      // has come, is neither told nor kept.
      yield* checking(storage, url)
      yield* pause(3_500)
      assert.lengthOf(server.received, 1)
      assert.deepStrictEqual(logged, [])
      const kept = yield* withStorage(storage, (sql) => sql`SELECT read_claim FROM release_checks`)
      assert.deepStrictEqual(kept, [{ read_claim: null }])
    }).pipe(Effect.scoped, Effect.provide(layer))
  }, { timeout: 15_000 })

  it.effect("warns from what was read today while the database refuses writes, with no write and no request", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const url = `${server.origin}/releases.json`
      yield* withStorage(storage, (sql) =>
        Effect.gen(function*() {
          // Today's claim, whose read named .95, by another Engine; and a lock that refuses every write.
          yield* Effect.andThen(
            keepList(url, ["156.0.8078.95"]),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, 0, 0)`
          )
          yield* sql`CREATE TRIGGER held BEFORE UPDATE ON release_checks BEGIN SELECT RAISE(ABORT, 'held'); END`
          yield* sql`CREATE TRIGGER held_insert BEFORE INSERT ON release_checks BEGIN SELECT RAISE(ABORT, 'held'); END`
        }))
      yield* checking(storage, url)
      yield* eventually(() => logged.length === 1)
      // And nothing after it.
      yield* settle
      assert.deepStrictEqual(logged, [newer])
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("keeps what it read when the Engine closes while its write waits for the database", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      const first = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // This Engine's connection held, as by a transaction of its own, past the answer: what it read is told once
      // it is kept, against the newest list kept then.
      const release = yield* holdConnection(storage)
      yield* pause(400)
      assert.deepStrictEqual(logged, [])
      // It closes while its write waits: the stop waits for the write, which lands once the connection is free.
      const stopping = yield* Effect.forkChild(Fiber.interrupt(first))
      yield* settle
      assert.isUndefined(stopping.pollUnsafe())
      yield* release
      yield* Fiber.join(stopping)
      assert.deepStrictEqual(logged, [newer])
      yield* checking(storage, url, runningAt("156.0.8078.70"))
      yield* eventually(() => logged.length === 2)
      assert.strictEqual(
        logged[1],
        "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.70"
      )
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("keeps a held result when the Engine closes while that write waits for the database", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      yield* withStorage(
        storage,
        (sql) =>
          Effect.andThen(
            keepList(url, ["156.0.8078.90"]),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${-Duration.toMillis(
              claimApart
            )}, ${-Duration.toMillis(claimApart)})`
          )
      )
      const first = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      yield* withStorage(
        storage,
        (sql) => sql`CREATE TRIGGER held BEFORE UPDATE ON release_checks BEGIN SELECT RAISE(ABORT, 'held'); END`
      )
      yield* eventually(() => logged.length === 2)
      // Writable again, but this Engine's connection held, so that the next turn's write of the held result waits.
      yield* withStorage(storage, (sql) => sql`DROP TRIGGER held`)
      const release = yield* holdConnection(storage)
      yield* TestClock.adjust("5 seconds")
      yield* settle
      const stopping = yield* Effect.forkChild(Fiber.interrupt(first))
      yield* settle
      assert.isUndefined(stopping.pollUnsafe())
      yield* release
      yield* Fiber.join(stopping)
      // Kept: an Engine running an older build warns from today's .95, not yesterday's .90.
      yield* checking(storage, url, runningAt("156.0.8078.70"))
      yield* eventually(() => logged.length === 3)
      assert.strictEqual(
        logged[2],
        "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.70"
      )
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells, as it closes during a look at the database, the result of the read it was waiting for", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url, newest)
      yield* eventually(() => server.received.length === 1)
      const waiting = yield* checking(storage, url)
      yield* settle
      // The connection held, so that the waiter's next look, and the other's write, wait for it.
      const release = yield* holdConnection(storage)
      yield* pause(400)
      yield* TestClock.adjust("5 seconds")
      yield* settle
      yield* stop(waiting, Effect.andThen(settle, release))
      assert.deepStrictEqual(logged, [newer])
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("warns from what was read before when the database refuses a claim that is due", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      const url = `${server.origin}/releases.json`
      yield* withStorage(storage, (sql) =>
        Effect.gen(function*() {
          // Yesterday's claim, whose read named .95, and a lock that refuses every write.
          yield* Effect.andThen(
            keepList(url, ["156.0.8078.95"]),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${-Duration.toMillis(
              claimApart
            )}, ${-Duration.toMillis(claimApart)})`
          )
          yield* sql`CREATE TRIGGER held BEFORE UPDATE ON release_checks BEGIN SELECT RAISE(ABORT, 'held'); END`
        }))
      yield* checking(storage, url)
      yield* eventually(() => logged.length === 2)
      assert.deepStrictEqual(logged, [newer, "The release check could not use its database, and tries again later"])
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("spends nothing on a close that comes before the claim's statement, and does not wait for it", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      // The connection held, so that the check's first look at the row waits for it, before any claim.
      const release = yield* holdConnection(storage)
      const fiber = yield* Effect.forkChild(
        ReleaseCheck.run({ list: urlOf(`${server.origin}/releases.json`) }, running, "linux-x64").pipe(
          trusting(),
          Effect.provide(storage)
        )
      )
      yield* settle
      // It closes while it waits: the stop returns with the connection still held.
      const stopping = yield* Effect.forkChild(Fiber.interrupt(fiber))
      yield* settle
      assert.isDefined(stopping.pollUnsafe(), "the stop waited for the connection")
      yield* release
      const claims = yield* withStorage(storage, (sql) => sql`SELECT list FROM release_checks`)
      assert.deepStrictEqual(claims, [])
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped))

  it.effect(
    "returns at once from a close while its claim waits for the connection, wherever the claim is, and spends nothing",
    () =>
      Effect.gen(function*() {
        // At each step, the connection is held, as by a transaction of the Engine's own, and the Engine closes.
        // The stop returns while it is held, unless the claim had been written by then, with its request sent.
        let firstWritten: number | undefined
        for (let steps = 0; steps < 300 && (firstWritten === undefined || steps < firstWritten + 10); steps++) {
          const written = yield* Effect.gen(function*() {
            const { server, storage } = yield* setUp(() => "stall")
            const fiber = yield* Effect.forkChild(
              ReleaseCheck.run({ list: urlOf(`${server.origin}/releases.json`) }, running, "linux-x64").pipe(
                trusting(),
                Effect.provide(storage),
                Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
              )
            )
            for (let step = 0; step < steps; step++) yield* Effect.yieldNow
            const release = yield* holdConnection(storage)
            const stopping = yield* Effect.forkChild(Fiber.interrupt(fiber))
            // The stop returns, or the claim had been written and its request reaches the list.
            yield* eventually(() => stopping.pollUnsafe() !== undefined || server.received.length === 1)
            const returned = stopping.pollUnsafe() !== undefined
            assert.isTrue(
              returned || server.received.length === 1,
              `the stop waited for the connection at step ${steps}`
            )
            yield* release
            yield* stop(fiber)
            const claims = yield* withStorage(storage, (sql) => sql`SELECT list FROM release_checks`)
            assert.isTrue(
              claims.length === 0 || server.received.length === 1,
              `a claim with no request after a close at step ${steps}`
            )
            return claims.length > 0 && server.received.length === 1
          }).pipe(Effect.scoped)
          if (written && firstWritten === undefined) firstWritten = steps
        }
        assert.isDefined(firstWritten, "no close came after the claim had been written")
      }),
    { timeout: 120_000 }
  )

  it.effect(
    "leaves no read running, and no claim without its request, wherever between its steps a close comes",
    () =>
      Effect.gen(function*() {
        // The scheduler yields before every step, so that a close can land between any two; the list never
        // answers. Swept until well past the first step whose close found a request sent.
        let firstSent: number | undefined
        for (let steps = 0; steps < 300 && (firstSent === undefined || steps < firstSent + 10); steps++) {
          const sent = yield* Effect.gen(function*() {
            const { server, storage } = yield* setUp(() => "stall")
            const fiber = yield* Effect.forkChild(
              ReleaseCheck.run({ list: urlOf(`${server.origin}/releases.json`) }, running, "linux-x64").pipe(
                trusting(),
                Effect.provide(storage),
                Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
              )
            )
            for (let step = 0; step < steps; step++) yield* Effect.yieldNow
            yield* stop(fiber)
            yield* settle
            assert.strictEqual(server.open(), 0, `a read left running after a close at step ${steps}`)
            const claims = yield* withStorage(storage, (sql) => sql`SELECT list FROM release_checks`)
            assert.isTrue(
              claims.length === 0 || server.received.length === 1,
              `a claim with no request after a close at step ${steps}`
            )
            return server.received.length > 0
          }).pipe(Effect.scoped)
          if (sent && firstSent === undefined) firstSent = steps
        }
        assert.isDefined(firstSent, "no close came after the claim had begun")
      }),
    // On hosted Windows runners it took 51 s to 60 s in 28 runs, so there it may take 150 s.
    { timeout: process.platform === "win32" ? 150_000 : 120_000 }
  )

  it.effect(
    "tells, wherever between its steps a waiter closes, the result kept as it closes, once it told an earlier one",
    () =>
      Effect.gen(function*() {
        let firstTold: number | undefined
        for (let steps = 0; steps < 300 && (firstTold === undefined || steps < firstTold + 10); steps++) {
          const { layer, logged } = warnings()
          const told = yield* Effect.gen(function*() {
            const { server, storage } = yield* setUp()
            const url = `${server.origin}/releases.json`
            // Another Engine's claim, now on the test clock, which the sweep's steps move on, under way;
            // yesterday's result named .90.
            const now = yield* Clock.currentTimeMillis
            yield* withStorage(storage, (sql) =>
              Effect.andThen(
                keepList(url, ["156.0.8078.90"]),
                sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${now}, ${
                  now - Duration.toMillis(claimApart)
                })`
              ))
            const fiber = yield* Effect.forkChild(
              ReleaseCheck.run({ list: urlOf(url) }, running, "linux-x64").pipe(
                trusting(),
                Effect.provide(storage),
                Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
              )
            )
            for (let step = 0; step < steps; step++) {
              yield* Effect.yieldNow
            }
            // As the close begins, the other Engine keeps today's result, .95.
            yield* stop(fiber, keepTodays(storage, url))
            assert.isTrue(
              !logged.includes(yesterdays) || logged.includes(newer),
              `a close at step ${steps} told .90 and not .95: ${JSON.stringify(logged)}`
            )
            assert.lengthOf(server.received, 0)
            return logged.includes(yesterdays)
          }).pipe(Effect.scoped, Effect.provide(layer))
          if (told && firstTold === undefined) {
            firstTold = steps
          }
        }
        assert.isDefined(firstTold, "no close came after the waiter had told .90")
      }),
    { timeout: 120_000 }
  )

  it.effect(
    "tells, wherever a waiter closes as it goes from one turn to the next, the result kept as it closes",
    () =>
      Effect.gen(function*() {
        for (let steps = 0; steps < 60; steps++) {
          const { layer, logged } = warnings()
          yield* Effect.gen(function*() {
            const { server, storage } = yield* setUp()
            const url = `${server.origin}/releases.json`
            // Another Engine's claim, now on the test clock, which the sweep's steps move on, under way;
            // yesterday's result named .90.
            const now = yield* Clock.currentTimeMillis
            yield* withStorage(storage, (sql) =>
              Effect.andThen(
                keepList(url, ["156.0.8078.90"]),
                sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${now}, ${
                  now - Duration.toMillis(claimApart)
                })`
              ))
            const fiber = yield* Effect.forkChild(
              ReleaseCheck.run({ list: urlOf(url) }, running, "linux-x64").pipe(
                trusting(),
                Effect.provide(storage),
                Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
              )
            )
            // Its first turn, which finds the read under way and tells .90, then the end of its wait for the next.
            yield* eventually(() => logged.length === 1)
            yield* settle
            // The clock moved from a fiber of its own, so that a close can come in the waiter's first steps after
            // its wait ends, as it goes into its next turn.
            yield* Effect.forkChild(TestClock.adjust("5 seconds"))
            for (let step = 0; step < steps; step++) {
              yield* Effect.yieldNow
            }
            yield* stop(fiber, keepTodays(storage, url))
            assert.include(
              logged,
              newer,
              `a close at step ${steps} of the next turn told no .95: ${JSON.stringify(logged)}`
            )
          }).pipe(Effect.scoped, Effect.provide(layer))
        }
      }),
    { timeout: 120_000 }
  )

  it.effect(
    "tells, wherever an Engine closes that lost the day's claim to another's, the other's result kept as it closes",
    () =>
      Effect.gen(function*() {
        let firstTold: number | undefined
        // Each step a turn of one operation; the first close after the Engine told .90 came at step 291, and at 303
        // once Storage checked its log before each statement, a few operations more each, though a database in memory
        // has no log to read. The search ends 10 steps after it, so its bound only needs to lie past it.
        for (let steps = 0; steps < 600 && (firstTold === undefined || steps < firstTold + 10); steps++) {
          const { layer, logged } = warnings()
          const told = yield* Effect.gen(function*() {
            const { server, storage } = yield* setUp()
            const url = `${server.origin}/releases.json`
            const yesterday = (yield* Clock.currentTimeMillis) - Duration.toMillis(claimApart)
            // Yesterday's read named .90, so the day's claim is due. As this Engine claims it, another's claim
            // is written first, and this one's is skipped, as when two Engines claim at once; a write of a
            // read's result, which moves the claim the read came of, is let through.
            yield* withStorage(storage, (sql) =>
              Effect.andThen(
                Effect.andThen(
                  keepList(url, ["156.0.8078.90"]),
                  sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${yesterday}, ${yesterday})`
                ),
                sql`CREATE TRIGGER lost BEFORE UPDATE ON release_checks
                WHEN NEW.checked_at <> OLD.checked_at AND NEW.read_claim IS OLD.read_claim BEGIN
                  UPDATE release_checks SET checked_at = NEW.checked_at WHERE list = OLD.list;
                  SELECT RAISE(IGNORE);
                END`
              ))
            const fiber = yield* Effect.forkChild(
              ReleaseCheck.run({ list: urlOf(url) }, running, "linux-x64").pipe(
                trusting(),
                Effect.provide(storage),
                Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
              )
            )
            for (let step = 0; step < steps; step++) yield* Effect.yieldNow
            // As the close begins, the other Engine keeps today's result, .95.
            yield* stop(fiber, keepTodays(storage, url))
            assert.isTrue(
              !logged.includes(yesterdays) || logged.includes(newer),
              `a close at step ${steps} told .90 and not .95: ${JSON.stringify(logged)}`
            )
            assert.lengthOf(server.received, 0)
            return logged.includes(yesterdays)
          }).pipe(Effect.scoped, Effect.provide(layer))
          if (told && firstTold === undefined) {
            firstTold = steps
          }
        }
        assert.isDefined(firstTold, "no close came after the Engine had told .90")
      }),
    { timeout: 120_000 }
  )

  // On the live clock, while another Engine holds the write lock on a database file both open.
  it.live("claims the day once another Engine's lock is let go, trying again meanwhile as the Engine's writes do", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { ours, release } = yield* lockedByAnother
      const server = yield* serveReleases(() => [200, json, list])
      const { clock } = yield* checkingOn(ours, server)
      // Storage reads the monotonic clock only once a try has met the lock.
      yield* eventually(() => clock.reads > 0)
      yield* pause(300)
      assert.lengthOf(server.received, 0)
      yield* release
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, [newer])
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  })

  it.effect("goes on from another Engine's lock once it is let go, while a test waits with the test clock moving on", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { ours, release } = yield* lockedByAnother
      const server = yield* serveReleases(() => [200, json, list])
      // The test clock, but for a count of the sleeps between a statement's tries that met the lock, of 25 ms or less.
      const testClock = yield* Clock.Clock
      let lockSleeps = 0
      const counting: Clock.Clock = {
        currentTimeMillisUnsafe: () => testClock.currentTimeMillisUnsafe(),
        currentTimeMillis: testClock.currentTimeMillis,
        currentTimeNanosUnsafe: () => testClock.currentTimeNanosUnsafe(),
        currentTimeNanos: testClock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => testClock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: testClock.monotonicTimeNanos,
        sleep: (duration) => {
          if (Duration.isLessThanOrEqualTo(duration, Storage.longestLockRetrySleep)) lockSleeps += 1
          return testClock.sleep(duration)
        }
      }
      yield* Effect.forkScoped(
        ReleaseCheck.run({ list: urlOf(`${server.origin}/releases.json`) }, running, "linux-x64").pipe(
          trusting(),
          Effect.provide(ours),
          Effect.provideService(Clock.Clock, counting)
        )
      )
      yield* eventually(() => lockSleeps > 0, "a statement's meeting the lock")
      yield* release
      // The sleep it is in, on the test clock, ends only as that clock moves on, of which the test clock warns once
      // a second has passed on the live clock.
      yield* settle
      assert.deepStrictEqual(withoutTestClockWarning(logged), [])
      yield* eventuallyAsTimePasses(() => withoutTestClockWarning(logged).length === 1)
      assert.deepStrictEqual(withoutTestClockWarning(logged), [newer])
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  })

  // On the live clock, while a newer Engine's migration holds the write lock on the database file.
  it.live("refuses its claim, and sends nothing, when a newer Engine's migration commits while the claim waits for its lock", () => {
    const { layer, logged, reasons } = warnings()
    return Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const ours = yield* opened(Storage.layer(directory))
      // A newer Engine, migrating the database in a transaction of its own,
      // which holds the write lock from its start, as a migration's does.
      const newerEngine = new DatabaseSync(join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => newerEngine.close()))
      newerEngine.exec("BEGIN IMMEDIATE")
      const server = yield* serveReleases(() => [200, json, list])
      const { clock } = yield* checkingOn(ours, server)
      // The look before the claim read the database; the claim met the lock.
      yield* eventually(() => clock.reads > 0)
      newerEngine.exec(`ALTER TABLE jobs ADD COLUMN newer INTEGER; PRAGMA user_version = ${refusal.found}; COMMIT`)
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, ["The release check could not use its database, and tries again later"])
      // Refused for the version, not for the lock.
      assert.include(String(reasons[0]), refusal.message)
      yield* pause(300)
      assert.lengthOf(server.received, 0)
      assert.deepStrictEqual(readAsNewer(directory, "SELECT list FROM release_checks"), [])
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  })

  // On the live clock, while another Engine holds the write lock on a database file both open.
  it.live("gives up the day's claim once another Engine's lock has been held for the wait, sending nothing", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { ours, release } = yield* lockedByAnother
      const server = yield* serveReleases(() => [200, json, list])
      const { clock } = yield* checkingOn(ours, server)
      yield* eventually(() => clock.reads > 0)
      // The lock is held a second past the claim's wait for it.
      yield* pause(Duration.toMillis(Storage.lockWait) + 1_000)
      assert.deepStrictEqual(logged, ["The release check could not use its database, and tries again later"])
      assert.lengthOf(server.received, 0)
      // Let go, it is claimed only once the check tries again, a minute later.
      yield* release
      yield* settle
      assert.lengthOf(logged, 1)
      assert.lengthOf(yield* claimsOn(ours), 0)
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: 20_000 })

  // On the live clock, while another Engine holds the write lock on a database file both open.
  it.live("stops at once when it closes among the claim's tries, spending nothing", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { ours, release } = yield* lockedByAnother
      const server = yield* serveReleases(() => [200, json, list])
      const { clock, fiber } = yield* checkingOn(ours, server)
      yield* eventually(() => clock.reads > 0)
      const started = Date.now()
      yield* Fiber.interrupt(fiber)
      assert.isBelow(Date.now() - started, 1_000, "the close waited for the lock")
      yield* release
      yield* settle
      assert.lengthOf(yield* claimsOn(ours), 0)
      assert.lengthOf(server.received, 0)
      assert.deepStrictEqual(logged, [])
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  })

  // On the live clock, while another Engine holds the write lock on a database file both open.
  it.live("tries no claim that gets this Engine's connection only once the wait for the lock is over", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { ours, release } = yield* lockedByAnother
      const server = yield* serveReleases(() => [200, json, list])
      const { clock } = yield* checkingOn(ours, server)
      // Once the claim has met the lock, this Engine's connection is held, as by a statement of its own,
      // until after the other Engine has let go of the lock, which it does only once the wait is over.
      yield* eventually(() => clock.reads > 0)
      const letGo = yield* holdConnection(ours)
      // A fifth of a second past the wait, so that the try asks well after its end.
      yield* pause(Duration.toMillis(Storage.lockWait) + 200)
      yield* release
      yield* letGo
      yield* eventually(() => logged.length === 1)
      yield* settle
      assert.deepStrictEqual(logged, ["The release check could not use its database, and tries again later"])
      assert.lengthOf(yield* claimsOn(ours), 0)
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: 20_000 })

  // On the live clock, while another Engine holds the write lock on a database file both open.
  it.live("cancels a close that comes as a try asks whether the wait for the lock is over, spending nothing", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { ours, release } = yield* lockedByAnother
      const server = yield* serveReleases(() => [200, json, list])
      const { clock, fiber } = yield* checkingOn(ours, server)
      yield* eventually(() => clock.reads > 0)
      // The next try waits for this Engine's connection, which is held while the other Engine lets go of the
      // lock. The Engine closes as that try, holding the connection at last, reads the clock to ask whether
      // the wait is over: with the lock gone, its statement would claim the day.
      const letGo = yield* holdConnection(ours)
      yield* pause(2 * Duration.toMillis(Storage.longestLockRetrySleep))
      yield* release
      clock.onRead = () => fiber.interruptUnsafe()
      yield* letGo
      yield* eventually(() => fiber.pollUnsafe() !== undefined)
      assert.isDefined(fiber.pollUnsafe(), "the close never came")
      yield* settle
      assert.lengthOf(yield* claimsOn(ours), 0)
      assert.lengthOf(server.received, 0)
      assert.deepStrictEqual(logged, [])
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: 20_000 })

  it.effect("tells each Engine on a state directory of its own platform's builds, from one read of the list", () =>
    Effect.gen(function*() {
      const download = {
        url: "b.tar.gz",
        sha256: "0".repeat(64),
        size: 1,
        executable: "chrome",
        build: "0".repeat(16),
        personaSchema: 1
      }
      // .95 for one processor of a Mac alone, whose download the update can use; .90 for the other, whose it cannot.
      const byPlatform = signedList({
        issuedAt: 1,
        builds: [
          { version: "156.0.8078.95", security: true, downloads: { "darwin-arm64": download } },
          { version: "156.0.8078.90", security: true, downloads: { "darwin-x64": {} } }
        ]
      })
      const { server, storage } = yield* setUp(() => [200, json, byPlatform])
      const url = `${server.origin}/releases.json`
      for (
        const [platform, told] of [
          [
            "darwin-arm64",
            "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.80, and "
            + "xrio browser update installs it where this release can use its Persona library"
          ],
          [
            "darwin-x64",
            "A newer security build of Xrio Browser, 156.0.8078.90, is available: this Engine runs 156.0.8078.80"
          ]
        ] as const
      ) {
        const { layer, logged } = warnings()
        yield* Effect.gen(function*() {
          yield* checking(storage, url, running, platform)
          yield* eventually(() => logged.length === 1)
          yield* settle
          assert.deepStrictEqual(logged, [told], platform)
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
      // The day's one request, the first Engine's, served both.
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped))

  it.effect("tells, as it closes with nothing read in its grace, what was read before", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => "stall")
      const url = `${server.origin}/releases.json`
      yield* withStorage(
        storage,
        (sql) =>
          Effect.andThen(
            keepList(url, ["156.0.8078.95"]),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${-Duration.toMillis(
              claimApart
            )}, ${-Duration.toMillis(claimApart)})`
          )
      )
      const first = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(first))
      yield* TestClock.adjust(ReleaseCheck.closingGrace)
      yield* Fiber.join(stopping)
      assert.deepStrictEqual(logged, [newer])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("names xrio browser update for a newer build only where this release can install its download", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const download = {
        url: "b.tar.gz",
        sha256: "0".repeat(64),
        size: 1,
        executable: "chrome",
        build: "0".repeat(16),
        personaSchema: 1
      }
      const installable = signedList({
        issuedAt: 1,
        builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": download } }]
      })
      const { server, storage } = yield* setUp(() => [200, json, installable])
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1)
      assert.deepStrictEqual(logged, [
        `${newer}, and xrio browser update installs it where this release can use its Persona library`
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells of a build of its major version whose library is in another Persona schema as needing its release", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const download = {
        url: "b.tar.gz",
        sha256: "0".repeat(64),
        size: 1,
        executable: "chrome",
        build: "0".repeat(16),
        personaSchema: 2
      }
      const laterSchema = signedList({
        issuedAt: 1,
        builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": download } }]
      })
      const { server, storage } = yield* setUp(() => [200, json, laterSchema])
      yield* checking(storage, `${server.origin}/releases.json`)
      yield* eventually(() => logged.length === 1)
      // Not promised to xrio browser update, which installs only a build whose library this release reads.
      assert.deepStrictEqual(logged, [
        "A newer security build of Xrio Browser, 156.0.8078.95, is available for a newer release of xrio: this "
        + "Engine runs 156.0.8078.80"
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells a browser this release does not run of the newest build it runs, an older one too, as notMadeFor", () =>
    Effect.gen(function*() {
      const download = {
        url: "b.tar.gz",
        sha256: "0".repeat(64),
        size: 1,
        executable: "chrome",
        build: "0".repeat(16),
        personaSchema: 1
      }
      for (
        const [served, installs] of [
          [list, ""],
          [
            signedList({
              issuedAt: 1,
              builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": download } }]
            }),
            ", and xrio browser update installs it where this release can use its Persona library"
          ]
        ] as const
      ) {
        const { layer, logged } = warnings()
        yield* Effect.gen(function*() {
          const { report, reported } = reports()
          const { server, storage } = yield* setUp(() => [200, json, served])
          // Of a later major version than this release, made for 156, runs.
          yield* checking(
            storage,
            `${server.origin}/releases.json`,
            runningAt("157.0.8100.20"),
            "linux-x64",
            report
          )
          yield* eventually(() => logged.length === 1)
          assert.deepStrictEqual(logged, [
            "This Engine runs Xrio Browser 157.0.8100.20, which this release of xrio is not made for: the security "
            + `build 156.0.8078.95 is one it is made for${installs}`
          ])
          // Reported as a build this release is made for, not as a newer one, which it is not.
          assert.deepStrictEqual(reported.at(-1), {
            state: "notMadeFor",
            version: "156.0.8078.95",
            warning: logged[0] ?? ""
          })
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    }))

  it.effect("tells a browser this release is not made for of a newer fix beside the build it is made for, earlier or newer", () =>
    Effect.gen(function*() {
      const both = signedList({
        issuedAt: 1,
        builds: [
          { version: "156.0.8078.95", security: true, downloads: { "linux-x64": {} } },
          { version: "157.0.8100.30", security: true, downloads: { "linux-x64": {} } }
        ]
      })
      // Of a later major version than this release, made for 156, runs, and of an earlier one, whose replacement,
      // 156.0.8078.95, is newer than it: either way 157.0.8100.30 is the newer fix, for a newer release.
      for (const browser of ["157.0.8100.20", "155.0.8000.90"]) {
        const { layer, logged, versions } = warnings()
        yield* Effect.gen(function*() {
          const { report, reported } = reports()
          const { server, storage } = yield* setUp(() => [200, json, both])
          yield* checking(
            storage,
            `${server.origin}/releases.json`,
            runningAt(browser),
            "linux-x64",
            report
          )
          yield* eventually(() => logged.length === 1)
          assert.deepStrictEqual(logged, [
            "A newer security build of Xrio Browser, 157.0.8100.30, is available for a newer release of xrio: this "
            + `Engine runs ${browser}, which this release of xrio is not made for, and the security build `
            + "156.0.8078.95 is one it is made for"
          ])
          // The field gives the build the message leads with, and so does the report, as newer, which it is.
          assert.deepStrictEqual(versions, ["157.0.8100.30"])
          assert.deepStrictEqual(reported.at(-1), {
            state: "newer",
            version: "157.0.8100.30",
            warning: logged[0] ?? ""
          })
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    }))

  it.effect("names xrio browser update for no build whose download the update refuses", () =>
    Effect.gen(function*() {
      const usable = {
        url: "b.tar.gz",
        sha256: "0".repeat(64),
        size: 1,
        executable: "chrome",
        build: "0".repeat(16),
        personaSchema: 1
      }
      for (
        const [download, said] of [
          // The download as the update takes it, named, so that each below is refused for its own field alone.
          [usable, `${newer}, and xrio browser update installs it where this release can use its Persona library`],
          // On this machine over plain http, from a list at another host: the update asks nothing of it.
          [{ ...usable, url: "http://127.0.0.2:9/b.tar.gz" }, newer],
          // A NUL in its executable's path, which no path the system reads holds.
          [{ ...usable, executable: "chrome\u0000" }, newer],
          // A path that names a folder, the archive's own, or ends in one.
          [{ ...usable, executable: "./" }, newer],
          [{ ...usable, executable: "bin/." }, newer]
        ] as const
      ) {
        const { layer, logged } = warnings()
        yield* Effect.gen(function*() {
          const refused = signedList({
            issuedAt: 1,
            builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": download } }]
          })
          const { server, storage } = yield* setUp(() => [200, json, refused])
          yield* checking(storage, `${server.origin}/releases.json`)
          yield* eventually(() => logged.length === 1)
          assert.deepStrictEqual(logged, [said])
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    }))

  it.effect("tells of a build an earlier release runs, and one no version this release is made for runs, by their releases", () =>
    Effect.gen(function*() {
      for (
        const [runnable, release] of [
          [{ madeFor: "157.0.8100.9", personaSchema: 1 }, "an earlier release of xrio"],
          [{ madeFor: undefined, personaSchema: undefined }, "the release of xrio made for it"]
        ] as const
      ) {
        const { layer, logged } = warnings()
        yield* Effect.gen(function*() {
          const only = signedList({
            issuedAt: 1,
            builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": {} } }]
          })
          const { server, storage } = yield* setUp(() => [200, json, only])
          yield* checking(storage, `${server.origin}/releases.json`, { ...running, version: "155.0.8000.90", runnable })
          yield* eventually(() => logged.length === 1)
          assert.deepStrictEqual(logged, [
            `A newer security build of Xrio Browser, 156.0.8078.95, is available for ${release}: this Engine runs `
            + "155.0.8000.90"
          ])
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    }))

  it.effect("reads nothing, and reports nothing, for Xrio Browser whose version is not four whole numbers", () =>
    Effect.gen(function*() {
      const { report, reported } = reports()
      const { server, storage } = yield* setUp()
      yield* Fiber.join(
        yield* checking(
          storage,
          `${server.origin}/releases.json`,
          { ...running, version: "/opt/browser/chrome" },
          "linux-x64",
          report
        )
      )
      yield* TestClock.adjust("2 days")
      yield* settle
      assert.lengthOf(server.received, 0)
      assert.deepStrictEqual(reported, [])
    }).pipe(Effect.scoped))

  it("starts as notRead for a browser it reads the list for, and off for any other", () => {
    assert.deepStrictEqual(ReleaseCheck.startingState(running), { state: "notRead" })
    assert.deepStrictEqual(ReleaseCheck.startingState({ ...running, xrioBrowser: false }), { state: "off" })
    // Xrio Browser whose version is not four whole numbers, which no whole Engine on Linux reaches.
    for (const version of ["/opt/browser/chrome", "156.0.8078", "156.0.8078.80 "]) {
      assert.deepStrictEqual(ReleaseCheck.startingState({ ...running, version }), { state: "off" }, version)
    }
  })

  it.effect("reads nothing for a browser other than Xrio Browser", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp()
      yield* Fiber.join(
        yield* checking(storage, `${server.origin}/releases.json`, { ...running, xrioBrowser: false })
      )
      yield* TestClock.adjust("2 days")
      yield* settle
      assert.lengthOf(server.received, 0)
    }).pipe(Effect.scoped))

  // On the live clock, with a whole Engine: its Proxy Source a server on 127.0.0.1 that counts what reaches it.
  it.live("reads the list over this machine's own connection, not through the Engine's Proxy Source", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      // The Engine's Proxy Source, which takes each connection that reaches it and keeps each request's head.
      const proxy = yield* makeFakeProxy()
      // Xrio Browser, as the release check reads only for it, of the one version the Persona library is for.
      const versions = new Set(
        (yield* PersonaLibrary.read(personaLibraryFolder)).map(([, entry]) => entry.device.browserVersion)
      )
      assert.strictEqual(versions.size, 1)
      const [libraryVersion = ""] = versions
      const [major, minor, build, patch = 0] = libraryVersion.split(".").map(Number)
      const next = `${major}.${minor}.${build}.${patch + 1}`
      const server = yield* serveReleases(() => [200, json, listOf([next], ReleaseList.thisPlatform())])
      const browser = yield* makeStandInBrowser(undefined, {
        product: `HeadlessChrome/${libraryVersion}`,
        xrioBrowser: true
      })
      const built = yield* Layer.build(Engine.layer({
        // A build that carries its library, which Xrio Browser starts with where Sessions present Personas.
        browser: {
          executablePath: yield* executableOfBuildCarrying(),
          screen: { width: 1920, height: 1080 },
          environment: {}
        },
        launch: browser.launch,
        locationDatabase: yield* temporaryFile(maxMindDb([])),
        stateDirectory: yield* newStateDirectory,
        allow: [],
        jobs: { concurrency: 0 },
        // Pages read on the Engine's own thread, so that no warning of the Content workers' memory, which a machine
        // of little memory gives, joins the release check's.
        contentWorkers: 0,
        proxySource: { url: `http://user-session-route:secret@127.0.0.1:${proxy.port}` },
        releaseCheck: { list: urlOf(`${server.origin}/releases.json`) }
      }))
      yield* eventually(() => logged.length === 1)
      // Read and warned of, as a build of its major version, which this release runs with its own library.
      assert.deepStrictEqual(logged, [
        `A newer security build of Xrio Browser, ${next}, is available: this Engine runs ${libraryVersion}`
      ])
      // The Engine gives what its check has found, as it warned of it.
      const found = yield* Context.get(built, ReleaseCheck.ReleaseCheckStatus).current
      assert.deepStrictEqual(found, { state: "newer", version: next, warning: logged[0] ?? "" })
      // Asked for its own path, of the list's own server, with no proxy's form of the request.
      assert.deepStrictEqual(server.received.map(({ line }) => line), ["GET /releases.json HTTP/1.1"])
      assert.strictEqual(proxy.accepted(), 0)
      assert.deepStrictEqual(proxy.received, [])
    }).pipe(Effect.scoped, trusting(), Effect.provide(Layer.merge(layer, NodeServices.layer)))
  }, { timeout: 30_000 })

  // On the live clock, with a whole Engine whose check is on.
  it.live(
    "gives notRead for Xrio Browser until a read is known, and off for another browser, which it reads nothing for",
    () =>
      Effect.gen(function*() {
        const [libraryVersion = ""] = new Set(
          (yield* PersonaLibrary.read(personaLibraryFolder)).map(([, entry]) => entry.device.browserVersion)
        )
        // A list that cannot be read, so that no read is ever known.
        const server = yield* serveReleases(() => [500, {}, "no"])
        for (
          const [xrioBrowser, state] of [[true, "notRead"], [false, "off"]] as const
        ) {
          const browser = yield* makeStandInBrowser(undefined, {
            product: `HeadlessChrome/${libraryVersion}`,
            xrioBrowser
          })
          const before = server.received.length
          yield* Effect.gen(function*() {
            const built = yield* Layer.build(Engine.layer({
              browser: {
                executablePath: yield* executableOfBuildCarrying(),
                screen: { width: 1920, height: 1080 },
                environment: {}
              },
              launch: browser.launch,
              locationDatabase: yield* temporaryFile(maxMindDb([])),
              stateDirectory: yield* newStateDirectory,
              allow: [],
              jobs: { concurrency: 0 },
              releaseCheck: { list: urlOf(`${server.origin}/releases.json`) }
            }))
            // Xrio Browser's read is refused, and another browser's never sent; then the refusal is let settle.
            if (xrioBrowser) yield* eventually(() => server.received.length > before, "the list's read")
            yield* settle
            assert.strictEqual(server.received.length, before + (xrioBrowser ? 1 : 0))
            const found = yield* Context.get(built, ReleaseCheck.ReleaseCheckStatus).current
            assert.deepStrictEqual(found, { state }, String(xrioBrowser))
          }).pipe(Effect.scoped)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 }
  )

  it.effect("goes by the lists its own release's keys verify, on a state directory a release of another key shares", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const other = makeTestKey()
      const directory = yield* newStateDirectory
      // Each release's Engines on a connection of their own, as Engines of two releases on one state directory, whose
      // statements can meet each other's lock: so each wait moves the test clock on (`eventuallyAsTimePasses`). A
      // slow setup can draw the test clock's own warning first, which is not the check's.
      const [ours, theirs] = [yield* opened(Storage.layer(directory)), yield* opened(Storage.layer(directory))]
      // The first day's list names .95, signed by both keys; the next day's, issued later, names .99, signed by the
      // other key alone.
      const answers: Array<Answer> = [[200, json, signedList(naming(1, "156.0.8078.95"), [testKey, other])]]
      const server = yield* serveReleases(() =>
        answers.shift() ?? [200, json, signedList(naming(2, "156.0.8078.99"), [other])]
      )
      const url = `${server.origin}/releases.json`
      const theirNewer = "A newer security build of Xrio Browser, 156.0.8078.99, is available: this Engine runs "
        + "156.0.8078.80"
      yield* Effect.scoped(Effect.gen(function*() {
        // A release that trusts the test key alone reads the first day's list.
        yield* checking(ours, url)
        yield* eventuallyAsTimePasses(() => withoutTestClockWarning(logged).length === 1)
        // A release that trusts the other key alone, the same day, sends no request: it goes by that list, which
        // its key signed too.
        yield* checking(theirs, url, running, "linux-x64", undefined, [other])
        yield* eventuallyAsTimePasses(() => withoutTestClockWarning(logged).length === 2)
      }))
      assert.deepStrictEqual(withoutTestClockWarning(logged), [newer, newer])
      // The next day, the other release reads the list its key alone signed, and goes by it.
      yield* TestClock.adjust(claimApart)
      yield* checking(theirs, url, running, "linux-x64", undefined, [other])
      yield* eventuallyAsTimePasses(() => withoutTestClockWarning(logged).length === 3)
      // The first release does not read that list, and goes by the one its own key signed.
      yield* checking(ours, url)
      yield* eventuallyAsTimePasses(() => withoutTestClockWarning(logged).length === 4)
      assert.deepStrictEqual(withoutTestClockWarning(logged), [newer, newer, theirNewer, newer])
      assert.lengthOf(server.received, 2)
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layer, NodeServices.layer)))
  })

  it.effect("warns from the newest list kept, not the one it looked at first, when its read is refused as earlier", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      // Yesterday's list, issued at 2, which names .90: the day's list, issued at 1, is earlier.
      yield* withStorage(
        storage,
        (sql) =>
          Effect.andThen(
            keepList(url, ["156.0.8078.90"], 2),
            sql`INSERT INTO release_checks (list, checked_at, read_claim) VALUES (${url}, ${-Duration.toMillis(
              claimApart
            )}, ${-Duration.toMillis(claimApart)})`
          )
      )
      yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // While it reads, another keeps a list issued at 3, which names .99.
      yield* keepList(url, ["156.0.8078.99"], 3).pipe(Effect.provide(storage))
      yield* eventually(() => logged.length === 2)
      yield* settle
      assert.deepStrictEqual(logged, [
        "The release check could not read the release list",
        "A newer security build of Xrio Browser, 156.0.8078.99, is available: this Engine runs 156.0.8078.80"
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  // A write that ends its transaction, as on a full disk, as well as one that ends its statement.
  it.effect.each([["ABORT"], ["ROLLBACK"]] as const)(
    "warns from no list it read and refused, though the write of its claim then fails with %s",
    ([how]) => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const { server, storage } = yield* setUp(() => [200, json, list, 300])
        const url = `${server.origin}/releases.json`
        yield* checking(storage, url)
        yield* eventually(() => server.received.length === 1)
        // While it reads, another keeps a list issued at 2, which names .99, and the claim's write is refused.
        yield* withStorage(storage, (sql) =>
          Effect.andThen(
            keepList(url, ["156.0.8078.99"], 2),
            sql.unsafe(`CREATE TRIGGER held BEFORE UPDATE ON release_checks BEGIN SELECT RAISE(${how}, 'held'); END`)
          ))
        yield* eventually(() => logged.length === 3)
        yield* settle
        assert.deepStrictEqual(logged, [
          "The release check could not read the release list",
          "The release check could not keep what it read yet, and keeps it at its next turn",
          "A newer security build of Xrio Browser, 156.0.8078.99, is available: this Engine runs 156.0.8078.80"
        ])
        assert.notInclude(logged, newer)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }
  )

  // A refusal holds whatever a write beside it does. The list in the inbox, which the test key's row is refused, is not
  // gone by, as the check could not keep it.
  it.effect.each([["ABORT"], ["ROLLBACK"]] as const)(
    "warns from no list it read and refused, though raising its key's list to the inbox's then fails with %s",
    ([how]) => {
      const { layer, logged } = warnings()
      return Effect.gen(function*() {
        const other = makeTestKey()
        const { server, storage } = yield* setUp(() => [200, json, list, 300])
        const url = `${server.origin}/releases.json`
        yield* checking(storage, url)
        yield* eventually(() => server.received.length === 1)
        // While it reads, another Engine of its release keeps a list issued at 2, which names .99; a release of
        // another key keeps one issued at 3, which names .100 and both keys signed; and the database refuses the test
        // key's row, which the check would raise to that one.
        const both = signedList(naming(3, "156.0.8078.100"), [testKey, other])
        const read = Result.getOrThrow(ReleaseList.opened(Buffer.from(both), [other.trusted]))
        yield* withStorage(storage, (sql) =>
          Effect.all([
            keepList(url, ["156.0.8078.99"], 2),
            VerifiedLists.keepNewer(urlOf(url), read).pipe(trusting([other])),
            sql.unsafe(
              `CREATE TRIGGER held BEFORE INSERT ON release_lists WHEN NEW.key = '${testKey.trusted.id}' `
                + `BEGIN SELECT RAISE(${how}, 'held'); END`
            )
          ]))
        yield* eventually(() => logged.length === 2)
        yield* settle
        assert.deepStrictEqual(logged, [
          "The release check could not read the release list",
          "A newer security build of Xrio Browser, 156.0.8078.99, is available: this Engine runs 156.0.8078.80"
        ])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }
  )

  // What is told comes from a look after the claim is written; where that look fails, nothing new is told.
  it.effect("tells nothing of a read it could not compare with what is kept, as the database's reads fail", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // While it reads, the table of the lists kept goes, so that every read of it fails.
      yield* withStorage(storage, (sql) => sql`DROP TABLE release_lists`)
      yield* eventually(() => logged.length >= 1)
      yield* settle
      assert.deepStrictEqual(logged, [
        "The release check could not keep what it read yet, and keeps it at its next turn"
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells nothing, as it closes, of a read it could not compare with what is kept", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      const fiber = yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      yield* withStorage(storage, (sql) => sql`DROP TABLE release_lists`)
      // As `xrio fetch` ends before the list has answered.
      yield* Fiber.interrupt(fiber)
      assert.deepStrictEqual(logged, [])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells a later list another kept while its claim was written, in place of its own read", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // As another Engine keeps a list issued at 2, which names .99, as the claim is written.
      const later = signedList(naming(2, "156.0.8078.99"))
      yield* withStorage(storage, (sql) =>
        sql.unsafe(
          "CREATE TRIGGER meanwhile AFTER UPDATE ON release_checks BEGIN "
            + "INSERT OR REPLACE INTO release_lists (list, key, served) VALUES "
            + `('${VerifiedLists.keyOf(urlOf(url))}', '${testKey.trusted.id}', '${later.replaceAll("'", "''")}'); END`
        ))
      yield* eventually(() => logged.length >= 1)
      yield* settle
      assert.deepStrictEqual(logged, [
        "A newer security build of Xrio Browser, 156.0.8078.99, is available: this Engine runs 156.0.8078.80"
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("refuses its own read where another kept a later list while it read, and warns from that one", () => {
    const { layer, logged, reasons } = warnings()
    return Effect.gen(function*() {
      // The day's list, issued at 1, which names .95, answered after 300 ms of the live clock.
      const { server, storage } = yield* setUp(() => [200, json, list, 300])
      const url = `${server.origin}/releases.json`
      yield* checking(storage, url)
      yield* eventually(() => server.received.length === 1)
      // Meanwhile another, as `xrio browser update` does, keeps a list issued later, which names .90 alone.
      yield* keepList(url, ["156.0.8078.90"], 2).pipe(Effect.provide(storage))
      yield* eventually(() => logged.length === 2)
      assert.deepStrictEqual(logged, ["The release check could not read the release list", yesterdays])
      assert.strictEqual(
        reasons[0],
        "it was issued at 1970-01-01T00:00:00.001Z, before the list issued at 1970-01-01T00:00:00.002Z that was read "
          + "here earlier"
      )
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("refuses a list issued before the newest it kept, still warns from that one, and does so after a restart", () => {
    const { layer, logged, reasons } = warnings()
    return Effect.gen(function*() {
      const directory = yield* newStateDirectory
      // First a list issued at 2 that names .95; from then on one issued at 1 that names .90 alone, as an earlier
      // list served again.
      const later = signedList({
        issuedAt: 2,
        builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": {} } }]
      })
      const earlier = signedList({
        issuedAt: 1,
        builds: [{ version: "156.0.8078.90", security: true, downloads: { "linux-x64": {} } }]
      })
      const answers: Array<Answer> = [[200, json, later]]
      const server = yield* serveReleases(() => answers.shift() ?? [200, json, earlier])
      const url = `${server.origin}/releases.json`
      const refused = "The release check could not read the release list"
      const reason = "it was issued at 1970-01-01T00:00:00.001Z, before the list issued at 1970-01-01T00:00:00.002Z "
        + "that was read here earlier"
      yield* Effect.scoped(Effect.gen(function*() {
        yield* checking(yield* opened(Storage.layer(directory)), url)
        yield* eventually(() => logged.length === 1)
        yield* TestClock.adjust(claimApart)
        yield* eventually(() => logged.length === 3)
      }))
      assert.deepStrictEqual(logged, [newer, refused, newer])
      assert.strictEqual(reasons[1], reason)
      // Another Engine on the state directory, as after a restart, the next day.
      yield* TestClock.adjust(claimApart)
      yield* checking(yield* opened(Storage.layer(directory)), url)
      yield* eventually(() => logged.length === 5)
      assert.deepStrictEqual(logged.slice(3), [refused, newer])
      assert.strictEqual(reasons[3], reason)
      assert.lengthOf(server.received, 3)
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layer, NodeServices.layer)))
  })
})

/** A download for `linux-x64` that `xrio browser update` can install, as `ReleaseList.foundIn` judges it. */
const installable = (version: string) => ({
  url: `${version}.tar.gz`,
  sha256: "0".repeat(64),
  size: 1,
  executable: "chrome",
  build: "0".repeat(16),
  personaSchema: 1
})

/**
 * A list, signed by `key`, the test key by default, that names the security
 * builds `versions` for `linux-x64`, each installable unless `unusable`
 * names it, and a newer build that fixes no security issue, which nothing
 * installs.
 */
const installableList = (
  versions: ReadonlyArray<string>,
  unusable: ReadonlyArray<string> = [],
  key: TestKey = testKey
) =>
  signedList({
    issuedAt: 1,
    builds: [
      ...versions.map((version) => ({
        version,
        security: true,
        downloads: { "linux-x64": unusable.includes(version) ? {} : installable(version) }
      })),
      { version: "156.0.8078.199", security: false, downloads: { "linux-x64": installable("156.0.8078.199") } }
    ]
  }, [key])

/**
 * The check of the list at `url` on `storage`, as `checking` runs it, given
 * `autoUpdate`, which records each build it is handed, and runs `install`
 * for it, which gives the build the next Engine that starts runs in its
 * place: by default at once, none, as an install that failed.
 */
const updating = (
  storage: Layer.Layer<Storage.Storage>,
  url: string,
  browser = running,
  install: Effect.Effect<string | undefined> = Effect.succeed(undefined)
) =>
  Effect.gen(function*() {
    const handed: Array<ReleaseCheck.Update> = []
    const autoUpdate = (update: ReleaseCheck.Update) =>
      Effect.andThen(
        Effect.sync(() => {
          handed.push(update)
        }),
        install
      )
    const fiber = yield* Effect.forkScoped(
      ReleaseCheck.run({ list: urlOf(url), autoUpdate }, browser, "linux-x64").pipe(
        trusting(),
        Effect.provide(storage)
      )
    )
    yield* Effect.addFinalizer(() => stop(fiber))
    return { handed, fiber }
  })

/** A list, signed by the test key and issued at `issuedAt`, that names the installable security build `version` alone. */
const listing = (issuedAt: number, version: string) =>
  signedList({
    issuedAt,
    builds: [{ version, security: true, downloads: { "linux-x64": installable(version) } }]
  })

/** Keeps `served`, a signed list as read from `url`, as a read of a release that trusts the test key keeps it. */
const keepServed = (url: string, served: string) =>
  Effect.gen(function*() {
    const read = Result.getOrThrow(ReleaseList.opened(Buffer.from(served), [testKey.trusted]))
    const refused = yield* VerifiedLists.keepNewer(urlOf(url), read).pipe(trusting())
    if (refused !== undefined) assert.fail(`the list to keep was refused: ${refused}`)
  })

describe("ReleaseCheck's autoUpdate", () => {
  it.effect("is handed the newest newer security build this release runs, from the list it read, once a day", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const served = installableList(["156.0.8078.80", "156.0.8078.90", "156.0.8078.95", "157.0.8100.10"])
      const { server, storage } = yield* setUp(() => [200, json, served])
      const url = `${server.origin}/releases.json`
      // Its build known, so that a newer version is seen to replace no build by its identifier.
      const { handed } = yield* updating(storage, url, { ...running, build: "b".repeat(16) })
      yield* eventually(() => handed.length === 1, "the build handed")
      const [update] = handed
      assert.strictEqual(update?.version, "156.0.8078.95")
      assert.strictEqual(update?.replaces, "156.0.8078.80")
      assert.isUndefined(update?.replacesBuild)
      assert.strictEqual(update?.platform, "linux-x64")
      assert.strictEqual(update?.listUrl.href, url)
      // The claim it is handed under, this Engine's own read's.
      const [row] = yield* withStorage(
        storage,
        (sql) => sql<{ readonly checked_at: number }>`SELECT checked_at FROM release_checks`
      )
      assert.strictEqual(update?.claim, row?.checked_at)
      assert.strictEqual(update?.listKey, VerifiedLists.keyOf(urlOf(url)))
      // The list as the check verified and kept it, which its download is read from.
      assert.deepStrictEqual(update?.list.builds.map(({ version }) => version), [
        "156.0.8078.80",
        "156.0.8078.90",
        "156.0.8078.95",
        "157.0.8100.10",
        "156.0.8078.199"
      ])
      // Once that day, however long the Engine runs: the turns of the day hand it no more.
      yield* TestClock.adjust("23 hours")
      yield* settle
      assert.lengthOf(handed, 1)
      // Handed again the next day, at its turn, so that an install that failed is tried again.
      yield* TestClock.adjust(Duration.subtract(claimApart, Duration.hours(23)))
      yield* eventually(() => handed.length === 2, "the next day's build")
      assert.strictEqual(handed[1]?.version, "156.0.8078.95")
      assert.lengthOf(server.received, 2)
      assert.lengthOf(logged, 2)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("warns of a rebuild of the browser's version listed before its build, and is handed it by its identifier", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const [rebuilt, built] = ["a".repeat(16), "b".repeat(16)]
      // The list's writer puts a rebuild of a version before the build it replaces.
      const served = signedList({
        issuedAt: 1,
        builds: [rebuilt, built].map((build) => ({
          version: "156.0.8078.80",
          security: true,
          downloads: { "linux-x64": { ...installable("156.0.8078.80"), build } }
        }))
      })
      const { server, storage } = yield* setUp(() => [200, json, served])
      const url = `${server.origin}/releases.json`
      const { handed } = yield* updating(storage, url, { ...running, build: built })
      yield* eventually(() => handed.length === 1, "the rebuild handed")
      assert.strictEqual(handed[0]?.version, "156.0.8078.80")
      assert.strictEqual(handed[0]?.build, rebuilt)
      assert.strictEqual(handed[0]?.replaces, "156.0.8078.80")
      assert.strictEqual(handed[0]?.replacesBuild, built)
      yield* eventually(() => logged.length === 1, "the warning")
      assert.deepStrictEqual(logged, [
        `A newer security build of Xrio Browser 156.0.8078.80, its build ${rebuilt}, is available: this Engine runs its `
        + `build ${built}, and xrio browser update installs it where this release can use its Persona library`
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("tells of a rebuild of the browser's version in a later Persona schema as needing a newer release", () =>
    Effect.gen(function*() {
      const [rebuilt, built] = ["a".repeat(16), "b".repeat(16)]
      const served = signedList({
        issuedAt: 1,
        builds: [[rebuilt, 2], [built, 1]].map(([build, personaSchema]) => ({
          version: "156.0.8078.80",
          security: true,
          downloads: { "linux-x64": { ...installable("156.0.8078.80"), build, personaSchema } }
        }))
      })
      const { report, reported } = reports()
      const { server, storage } = yield* setUp(() => [200, json, served])
      yield* checking(storage, `${server.origin}/releases.json`, { ...running, build: built }, "linux-x64", report)
      yield* eventually(() => reported.length > 0, "a report")
      assert.deepStrictEqual(reported.at(-1), {
        state: "newer",
        version: "156.0.8078.80",
        warning: `A newer security build of Xrio Browser 156.0.8078.80, its build ${rebuilt}, is available for a newer `
          + `release of xrio: this Engine runs its build ${built}`
      })
    }).pipe(Effect.scoped))

  it.effect("tells of no rebuild to the rebuild itself or to a browser whose build is not known", () =>
    Effect.gen(function*() {
      const [rebuilt, built] = ["a".repeat(16), "b".repeat(16)]
      const served = signedList({
        issuedAt: 1,
        builds: [rebuilt, built].map((build) => ({
          version: "156.0.8078.80",
          security: true,
          downloads: { "linux-x64": { ...installable("156.0.8078.80"), build } }
        }))
      })
      for (const build of [rebuilt, undefined]) {
        const { report, reported } = reports()
        yield* Effect.gen(function*() {
          const { server, storage } = yield* setUp(() => [200, json, served])
          const url = `${server.origin}/releases.json`
          yield* checking(storage, url, { ...running, build }, "linux-x64", report)
          yield* eventually(() => reported.length > 0, "a report")
          assert.deepStrictEqual(reported.at(-1), { state: "current" }, build)
        }).pipe(Effect.scoped)
      }
    }))

  it.effect("is handed a build another Engine's read kept, with no read of its own", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.95"])])
      const url = `${server.origin}/releases.json`
      // Another Engine read the list today, and kept it.
      const first = yield* updating(storage, url)
      yield* eventually(() => first.handed.length === 1, "the first Engine's build")
      const second = yield* updating(storage, url)
      yield* eventually(() => second.handed.length === 1, "the second Engine's build")
      assert.strictEqual(second.handed[0]?.version, "156.0.8078.95")
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped))

  it.effect("is handed nothing that replaces no browser, needs another release, cannot be installed, or is on a list it does not trust", () => {
    const cases: ReadonlyArray<readonly [string, string, ReleaseCheck.RunningBrowser]> = [
      ["the newest build of all, as new", installableList(["156.0.8078.95"]), runningAt("156.0.8078.95")],
      ["a later major version's build alone", installableList(["157.0.8100.10"]), running],
      ["a build whose download cannot be installed", installableList(["156.0.8078.95"], ["156.0.8078.95"]), running],
      [
        "an installable build older than the newest, whose download cannot be",
        installableList(["156.0.8078.90", "156.0.8078.95"], ["156.0.8078.95"]),
        running
      ],
      ["a list signed by a key it does not trust", installableList(["156.0.8078.95"], [], makeTestKey()), running]
    ]
    return Effect.gen(function*() {
      for (const [what, served, browser] of cases) {
        const { layer } = warnings()
        yield* Effect.gen(function*() {
          const { server, storage } = yield* setUp(() => [200, json, served])
          const { handed } = yield* updating(storage, `${server.origin}/releases.json`, browser)
          yield* eventually(() => server.received.length === 1, `the read, for ${what}`)
          yield* settle
          assert.deepStrictEqual(handed, [], what)
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    })
  })

  it.effect("runs the install it was handed beside its turns, handed nothing more while it runs, and a close interrupts it", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.95"])])
      let interrupted = false
      const { fiber, handed } = yield* updating(
        storage,
        `${server.origin}/releases.json`,
        running,
        Effect.never.pipe(Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          })
        ))
      )
      yield* eventually(() => handed.length === 1, "the build handed")
      // The next day's claim comes when it is due while it installs, and hands nothing while it does.
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => server.received.length === 2, "the next day's read")
      yield* settle
      assert.lengthOf(handed, 1)
      yield* stop(fiber)
      assert.isTrue(interrupted)
    }).pipe(Effect.scoped))

  it.effect("hands one build once for each claim, a turn while another Engine's read is under way included", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.95"])])
      const url = `${server.origin}/releases.json`
      // An earlier day's read kept the list; today another Engine has claimed the day's read, under way.
      yield* withStorage(storage, (sql) =>
        Effect.andThen(
          keepServed(url, installableList(["156.0.8078.95"])),
          sql`INSERT INTO release_checks (list, checked_at) VALUES (${VerifiedLists.keyOf(urlOf(url))}, 0)`
        ))
      const { handed } = yield* updating(storage, url)
      // Handed from the list kept before, while that read is under way; the install fails.
      yield* eventually(() => handed.length === 1, "the build handed")
      // That read is kept, and the next turn finds it: under the same claim, nothing more is handed.
      yield* withStorage(storage, (sql) => sql`UPDATE release_checks SET read_claim = checked_at`)
      yield* TestClock.adjust("5 seconds")
      yield* settle
      yield* TestClock.adjust("5 seconds")
      yield* settle
      assert.lengthOf(handed, 1)
      assert.lengthOf(server.received, 0)
      // The next day's claim, this Engine's own read, hands it again.
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => handed.length === 2, "the next day's build")
      assert.lengthOf(server.received, 1)
    }).pipe(Effect.scoped))

  it.effect("keeps the next day's claim due while an install runs past it, and hands the build again once it has ended", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.95"])])
      const { handed } = yield* updating(
        storage,
        `${server.origin}/releases.json`,
        running,
        Effect.as(Effect.sleep("30 hours"), undefined)
      )
      yield* eventually(() => handed.length === 1, "the build handed")
      // Due a day and the lock's wait after the claim, while the install still runs.
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => server.received.length === 2, "the next day's read")
      assert.lengthOf(handed, 1)
      // Once it has ended, the next turn hands the build under that day's claim.
      yield* TestClock.adjust("6 hours")
      yield* settle
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => handed.length === 2, "the build handed under the next claim")
    }).pipe(Effect.scoped))

  it.effect("warns, once a build that stands for it is the default, that it was made the default, as done", () => {
    return Effect.gen(function*() {
      // As autoUpdate installed it, and as another install made a newer one the default already.
      for (const current of ["156.0.8078.95", "156.0.8078.99"]) {
        const { layer, logged } = warnings()
        yield* Effect.gen(function*() {
          const { report, reported } = reports()
          const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.95"])])
          const url = `${server.origin}/releases.json`
          const fiber = yield* Effect.forkScoped(
            ReleaseCheck.run(
              { list: urlOf(url), autoUpdate: () => Effect.succeed(current) },
              running,
              "linux-x64",
              report
            ).pipe(trusting(), Effect.provide(storage))
          )
          yield* Effect.addFinalizer(() => stop(fiber))
          const installed = `${newer}, and Xrio Browser ${current} was made the default for the Engines that start `
            + "after it: xrio browser path names the default now"
          yield* eventually(() => logged.length === 2, "the warning of the build installed")
          assert.deepStrictEqual(logged, [
            `${newer}, and xrio browser update installs it where this release can use its Persona library`,
            installed
          ])
          assert.deepStrictEqual(reported.at(-1), { state: "newer", version: "156.0.8078.95", warning: installed })
        }).pipe(Effect.scoped, Effect.provide(layer))
      }
    })
  })

  it.effect("warns of a defect of the install, and goes on checking", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.95"])])
      const { handed } = yield* updating(storage, `${server.origin}/releases.json`, running, Effect.die("broken"))
      yield* eventually(() => logged.includes("autoUpdate failed, and the release check goes on"), "the warning")
      yield* TestClock.adjust(claimApart)
      yield* eventually(() => server.received.length === 2, "the next day's read")
      yield* eventually(() => handed.length === 2, "the next day's build")
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("hands no build twice under one claim, whichever lists name it between", () =>
    Effect.gen(function*() {
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.90"])])
      const url = `${server.origin}/releases.json`
      // An earlier day's read kept a list naming .90; today another Engine has claimed the day's read, under way.
      yield* withStorage(storage, (sql) =>
        Effect.andThen(
          keepServed(url, installableList(["156.0.8078.90"])),
          sql`INSERT INTO release_checks (list, checked_at) VALUES (${VerifiedLists.keyOf(urlOf(url))}, 0)`
        ))
      const { handed } = yield* updating(storage, url)
      yield* eventually(() => handed.length === 1, "the first build handed")
      // A later list names .95, as an update kept meanwhile; then a later one names .90 alone again.
      yield* withStorage(storage, () => keepServed(url, listing(2, "156.0.8078.95")))
      yield* TestClock.adjust("5 seconds")
      yield* eventually(() => handed.length === 2, "the second build handed")
      yield* withStorage(storage, () => keepServed(url, listing(3, "156.0.8078.90")))
      yield* TestClock.adjust("5 seconds")
      yield* settle
      yield* TestClock.adjust("5 seconds")
      yield* settle
      assert.deepStrictEqual(handed.map(({ version }) => version), ["156.0.8078.90", "156.0.8078.95"])
    }).pipe(Effect.scoped))

  it.effect("tells, once an install has ended, what the list kept since it began names, not the one it was handed from", () => {
    const { layer, logged } = warnings()
    return Effect.gen(function*() {
      const { report, reported } = reports()
      const { server, storage } = yield* setUp(() => [200, json, installableList(["156.0.8078.90"])])
      const url = `${server.origin}/releases.json`
      // An earlier day's read kept a list naming .90; today another Engine has claimed the day's read, under way.
      yield* withStorage(storage, (sql) =>
        Effect.andThen(
          keepServed(url, installableList(["156.0.8078.90"])),
          sql`INSERT INTO release_checks (list, checked_at) VALUES (${VerifiedLists.keyOf(urlOf(url))}, 0)`
        ))
      const ends = yield* Deferred.make<string | undefined>()
      const handed: Array<string> = []
      const autoUpdate = (update: ReleaseCheck.Update) =>
        Effect.andThen(Effect.sync(() => handed.push(update.version)), Deferred.await(ends))
      const fiber = yield* Effect.forkScoped(
        ReleaseCheck.run({ list: urlOf(url), autoUpdate }, running, "linux-x64", report).pipe(
          trusting(),
          Effect.provide(storage)
        )
      )
      yield* Effect.addFinalizer(() => stop(fiber))
      yield* eventually(() => handed.length === 1, "the build handed")
      // While it installs, that read is kept, naming .95 alone, and the next turn tells of it.
      yield* withStorage(storage, (sql) =>
        Effect.andThen(
          keepServed(url, listing(2, "156.0.8078.95")),
          sql`UPDATE release_checks SET read_claim = checked_at`
        ))
      yield* TestClock.adjust("5 seconds")
      const later = `${newer}, and xrio browser update installs it where this release can use its Persona library`
      yield* eventually(() => logged.at(-1) === later, "the later list's warning")
      // The install of .90 ends: what is told stays the later list's.
      yield* Deferred.succeed(ends, "156.0.8078.90")
      yield* settle
      assert.strictEqual(logged.at(-1), later)
      assert.deepStrictEqual(reported.at(-1), { state: "newer", version: "156.0.8078.95", warning: later })
      assert.deepStrictEqual(handed, ["156.0.8078.90"])
    }).pipe(Effect.scoped, Effect.provide(layer))
  })
})

// A look that takes 20 ms, as a pause of 5 ms and the look after it can on a
// slow runner, so that 500 such looks take 12.5 s.
const slowly = (holds: () => boolean) => () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  return holds()
}

describe("these tests' eventually", () => {
  it.live("gives up at its deadline, however long each look takes", () =>
    Effect.gen(function*() {
      const started = Date.now()
      const exit = yield* Effect.exit(eventually(slowly(() => false), "a condition that never holds", 500))
      assert.isTrue(Exit.isFailure(exit))
      assert.isBelow(Date.now() - started, 2_000)
    }))

  it.live("waits for a condition that holds before its deadline, however long each look takes", () =>
    Effect.gen(function*() {
      const holdsAt = Date.now() + 1_000
      yield* eventually(slowly(() => Date.now() >= holdsAt), "a condition that holds after a second", 3_000)
    }))

  // On Windows, where a pause of 5 ms takes about 15 ms, its default wait is
  // past what 1,000 looks take there, the count it once gave up after. The
  // case may take as long as that wait, whatever limit the run gives others.
  it.live.runIf(process.platform === "win32")(
    "waits past 1,000 looks on Windows, for one that holds on the next 100",
    () =>
      Effect.gen(function*() {
        let looks = 0
        yield* eventually(() => ++looks > 1_100, "a condition that holds on its 1,101st look")
      }),
    waitLimit + 10_000
  )
})
