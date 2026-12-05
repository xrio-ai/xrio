// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema
} from "effect"
import { createHash } from "node:crypto"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as Storage from "../src/Storage.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import { type Answer, serveReleases } from "./ReleaseServer.ts"
import { makeTestKey, signedList, type TestKey, testKey, trusting } from "./ReleaseSigning.ts"

const url = Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)("https://releases.test/releases.json")

const [first, second, stranger, fourth] = [testKey, makeTestKey(), makeTestKey(), makeTestKey()]

/** A list issued at `issuedAt`, naming the security build `version` for `linux-x64`. */
const listAt = (issuedAt: number, version: string): ReleaseList.ReleaseList => ({
  issuedAt,
  builds: [{ version, security: true, downloads: { "linux-x64": {} } }]
})

/** `served`, a served list, as a release that trusts `keys` reads it. */
const readBy = (keys: ReadonlyArray<TestKey>, served: string) =>
  Result.getOrThrow(ReleaseList.opened(Buffer.from(served), keys.map(({ trusted }) => trusted)))

/**
 * Keeps `list`, signed by `signers`, as a release that trusts `keys` reads
 * and keeps it (`VerifiedLists.keepNewer`), and gives why it was not kept,
 * if it was not.
 */
const keptBy = (keys: ReadonlyArray<TestKey>, list: ReleaseList.ReleaseList, signers = keys) =>
  VerifiedLists.keepNewer(url, readBy(keys, signedList(list, signers))).pipe(trusting(keys))

/** The list a release trusting `keys` goes by (`VerifiedLists.newest`), as its list alone. */
const newestFor = (keys: ReadonlyArray<TestKey>) =>
  VerifiedLists.newest(url).pipe(trusting(keys), Effect.map(Option.map(({ list }) => list)))

/** As `newestFor`, as a release trusting `keys` looks, taking what it finds (`VerifiedLists.newestKept`). */
const lookedBy = (keys: ReadonlyArray<TestKey>) =>
  VerifiedLists.newestKept(url).pipe(trusting(keys), Effect.map(Option.map(({ list }) => list)))

/** One opening of `storage`, for the test's scope, which each use given it shares. */
const opened = <E, R>(storage: Layer.Layer<Storage.Storage, E, R>) =>
  Effect.map(Layer.build(storage), (context) => Layer.succeed(Storage.Storage, Context.get(context, Storage.Storage)))

/**
 * `live`, for a step that meets another Engine's lock, but for two things.
 * A sleep of up to `longestLockRetrySleep` tells `met` and only yields: it is
 * taken as one of Storage's sleeps between its tries of what met a lock by
 * its length, which holds since on a step's path no other sleep is that
 * short (VerifiedLists sleeps nowhere). And its monotonic time stands still,
 * so that Storage's wait for the lock, which ends `Storage.lockWait` after it
 * began on that time, lasts as long as that Engine holds the lock. So the
 * step says it met the lock, and its write lands once the other's steps
 * commit, whatever a system's timer makes of a sleep of 1 ms and however
 * slowly the machine runs.
 */
const tellingLocks = (live: Clock.Clock, met: Deferred.Deferred<void>): Clock.Clock => {
  const at = live.monotonicTimeNanosUnsafe()
  return {
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
    currentTimeMillis: live.currentTimeMillis,
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
    currentTimeNanos: live.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => at,
    monotonicTimeNanos: Effect.succeed(at),
    sleep: (duration) =>
      Duration.toMillis(duration) <= Duration.toMillis(Storage.longestLockRetrySleep)
        ? Effect.andThen(Deferred.succeed(met, undefined), Effect.yieldNow)
        : live.sleep(duration)
  }
}

/** A pause on the live clock, as while a server answers. */
const pause = (ms: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, ms)))

/**
 * Runs `effect` on `storage` in a transaction, which holds the database's
 * write lock from its start, and holds it open once `effect` has run until
 * the returned `release` lets it commit; `done` waits for that commit.
 */
const holdingLock = <A, E>(storage: Layer.Layer<Storage.Storage>, effect: Effect.Effect<A, E, Storage.Storage>) =>
  Effect.gen(function*() {
    const held = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const holder = yield* Effect.forkChild(
      Effect.flatMap(Storage.Storage, ({ sql }) =>
        sql.withTransaction(
          Effect.andThen(effect, Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
        )).pipe(Effect.provide(storage))
    )
    yield* Deferred.await(held)
    return { release: Deferred.succeed(release, undefined), done: Fiber.join(holder) }
  })

/** Two connections to one database file, as Engines on one state directory each have their own. */
const twoEngines = Effect.gen(function*() {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  return [yield* opened(Storage.layer(directory)), yield* opened(Storage.layer(directory))] as const
})

/** The triggers `refusing` adds, each with the statement it refuses. */
const heldTriggers = [["held_insert", "INSERT"], ["held_update", "UPDATE"]] as const

/**
 * Triggers that make the database refuse every row written for `key`, a
 * key's identifier or the inbox's `*`, or for any key where it is none, as
 * `how` says: `ABORT`, which ends the statement, or `ROLLBACK`, which ends
 * the transaction too, as SQLite does on a full disk. `refusingNoMore` drops
 * them.
 */
const refusing = (key: string | undefined, how: "ABORT" | "ROLLBACK" = "ABORT") =>
  Effect.flatMap(Storage.Storage, ({ sql }) => {
    const when = key === undefined ? "" : `WHEN NEW.key = '${key}' `
    const body = `${when}BEGIN SELECT RAISE(${how}, 'held'); END`
    return Effect.forEach(
      heldTriggers,
      ([name, statement]) => sql.unsafe(`CREATE TRIGGER ${name} BEFORE ${statement} ON release_lists ${body}`),
      { discard: true }
    )
  })

/** Drops `refusing`'s triggers, each by `DROP TRIGGER` with `clause`. */
const droppingHeld = (clause: "" | "IF EXISTS ") =>
  Effect.flatMap(
    Storage.Storage,
    ({ sql }) =>
      Effect.forEach(heldTriggers, ([name]) => sql.unsafe(`DROP TRIGGER ${clause}${name}`), { discard: true })
  )

const refusingNoMore = droppingHeld("")

const refusal = (read: number, kept: number) =>
  `it was issued at ${new Date(read).toISOString()}, before the list issued at ${new Date(kept).toISOString()} that `
  + "was read here earlier"

/** The SHA-256 of `list`'s text as `signedList` signs it, worked out apart from `VerifiedLists`. */
const digestOf = (list: ReleaseList.ReleaseList) => createHash("sha256").update(JSON.stringify(list)).digest("hex")

/** `effect` on a database of its own, in memory. */
const fresh = <A, E>(effect: Effect.Effect<A, E, Storage.Storage>) => Effect.provide(effect, Storage.layerMemory)

describe("VerifiedLists", () => {
  it.effect("keeps a list for each key that verified it, and gives each release the greatest its own keys keep", () =>
    Effect.gen(function*() {
      const both = listAt(1, "156.0.8078.90")
      const later = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first, second], both))
      assert.isUndefined(yield* keptBy([second], later))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(both))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(later))
      assert.deepStrictEqual(yield* newestFor([first, second]), Option.some(later))
      assert.deepStrictEqual(yield* newestFor([stranger]), Option.none())
      assert.deepStrictEqual(yield* newestFor([]), Option.none())
      // Another list's name keeps nothing of this one.
      const elsewhere = Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)("https://releases.test/other.json")
      assert.deepStrictEqual(yield* VerifiedLists.newest(elsewhere).pipe(trusting([first])), Option.none())
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("gives a release that looks the list another read, signed by a key it trusts, though that one verified another key", () =>
    Effect.gen(function*() {
      const both = listAt(1, "156.0.8078.95")
      // Read by a release that trusts the first key alone, of the two that signed it.
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      // In the inbox alone, until a release of the second key looks.
      assert.deepStrictEqual(yield* newestFor([second]), Option.none())
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
      assert.deepStrictEqual(yield* lookedBy([stranger]), Option.none())
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("keeps for a release the list another read that it has looked at, once a later read replaces the inbox", () =>
    Effect.gen(function*() {
      // The second key's own list, issued at 10; then a list issued at 20 that both keys signed, read by a release
      // of the first key alone.
      assert.isUndefined(yield* keptBy([second], listAt(10, "156.0.8078.80")))
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      // A release of the second key looks, and goes by it.
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      // A later list the first key alone signed replaces the inbox's.
      assert.isUndefined(yield* keptBy([first], listAt(30, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
      assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("keeps for a release the list another read that refuses its own, once a later read replaces the inbox", () =>
    Effect.gen(function*() {
      // A list issued at 20 that both keys signed, read by a release of the first key alone.
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      // A release of the second key, which has not looked, reads a list issued at 15: refused by that one.
      assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
      // A later list the first key alone signed replaces the inbox's: the second release keeps the list that
      // refused its own.
      assert.isUndefined(yield* keptBy([first], listAt(30, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("writes nothing as a release looks at a list it keeps already, and goes by none it could not keep", () =>
    Effect.gen(function*() {
      const { sql } = yield* Storage.Storage
      const rows = sql`SELECT key, served FROM release_lists ORDER BY key`
      assert.isUndefined(yield* keptBy([first], listAt(1, "156.0.8078.90")))
      const before = yield* rows
      assert.deepStrictEqual(yield* lookedBy([first]), Option.some(listAt(1, "156.0.8078.90")))
      assert.deepStrictEqual(yield* rows, before)
      // A list both keys signed, read by a release of the first key alone; a release of the second looks at it while
      // the database refuses writes, and then once it takes them.
      const both = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      yield* refusing(undefined)
      // Not kept for its key, so not gone by.
      assert.deepStrictEqual(yield* lookedBy([second]), Option.none())
      assert.deepStrictEqual((yield* rows).map(({ key }) => key), ["*", first.trusted.id].toSorted())
      yield* refusingNoMore
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      // Kept for its key at the later look: a later list the first key alone signed, read last, leaves it the second
      // release's.
      assert.isUndefined(yield* keptBy([first], listAt(3, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
    }).pipe(Effect.provide(Storage.layerMemory)))

  // A look's write never puts an earlier list over a later one another Engine keeps meanwhile.
  // On the live clock, by which Storage waits for the lock.
  it.live("keeps for a key no list earlier than one another Engine keeps for it while it looks", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      // The second key's own list, issued at 10; then a list issued at 20 that both keys signed, read by a release
      // of the first key alone.
      assert.isUndefined(yield* keptBy([second], listAt(10, "156.0.8078.80")).pipe(Effect.provide(ours)))
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]).pipe(Effect.provide(ours)))
      // Another Engine of a release of the second key keeps a list issued at 25, its transaction still open.
      const later = listAt(25, "156.0.8078.99")
      const keeping = yield* holdingLock(theirs, keptBy([second], later))
      // A release of the second key looks meanwhile: its look finds the list issued at 20, which its key's row does
      // not hold, and it waits for the lock to raise its row.
      const looking = yield* Effect.forkChild(lookedBy([second]).pipe(Effect.provide(ours)))
      yield* pause(300)
      assert.isUndefined(looking.pollUnsafe())
      yield* keeping.release
      assert.isUndefined(yield* keeping.done)
      assert.deepStrictEqual(yield* Fiber.join(looking), Option.some(later))
      // A later list the first key alone signed replaces the inbox's: the second release goes by the list issued at
      // 25, and refuses one issued at 22.
      assert.isUndefined(yield* keptBy([first], listAt(30, "156.0.8078.100")).pipe(Effect.provide(ours)))
      assert.deepStrictEqual(yield* newestFor([second]).pipe(Effect.provide(ours)), Option.some(later))
      assert.strictEqual(
        yield* keptBy([second], listAt(22, "156.0.8078.90")).pipe(Effect.provide(ours)),
        refusal(22, 25)
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A look keeps what it verified, though the inbox is replaced while it waits for the lock.
  // On the live clock, by which Storage waits for the lock.
  it.live("keeps for a key the list its look verified, though a later read replaces the inbox while it waits", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      assert.isUndefined(yield* keptBy([second], listAt(10, "156.0.8078.80")).pipe(Effect.provide(ours)))
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]).pipe(Effect.provide(ours)))
      // Another Engine, of a release of the first key alone, replaces the inbox's list with one only that key
      // signed, its transaction still open.
      const replacing = yield* holdingLock(theirs, keptBy([first], listAt(30, "156.0.8078.99")))
      const looking = yield* Effect.forkChild(lookedBy([second]).pipe(Effect.provide(ours)))
      yield* pause(300)
      assert.isUndefined(looking.pollUnsafe())
      yield* replacing.release
      assert.isUndefined(yield* replacing.done)
      assert.deepStrictEqual(yield* Fiber.join(looking), Option.some(both))
      assert.deepStrictEqual(yield* newestFor([second]).pipe(Effect.provide(ours)), Option.some(both))
      assert.strictEqual(
        yield* keptBy([second], listAt(15, "156.0.8078.90")).pipe(Effect.provide(ours)),
        refusal(15, 20)
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A read is compared again after its write, which waited while another Engine kept a later list. On the live
  // clock, by which Storage waits for the lock.
  it.live("refuses a read once another Engine keeps a later list while its write waits for the lock", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      assert.isUndefined(yield* keptBy([second], listAt(10, "156.0.8078.80")).pipe(Effect.provide(ours)))
      // Another Engine of the second key's release keeps a list issued at 20, its transaction still open.
      const later = listAt(20, "156.0.8078.95")
      const keeping = yield* holdingLock(theirs, keptBy([second], later))
      // Meanwhile a read issued at 15, later than what this Engine finds kept, waits for the lock to be kept.
      const reading = yield* Effect.forkChild(keptBy([second], listAt(15, "156.0.8078.90")).pipe(Effect.provide(ours)))
      yield* pause(300)
      assert.isUndefined(reading.pollUnsafe())
      yield* keeping.release
      assert.isUndefined(yield* keeping.done)
      assert.strictEqual(yield* Fiber.join(reading), refusal(15, 20))
      assert.deepStrictEqual(yield* newestFor([second]).pipe(Effect.provide(ours)), Option.some(later))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A look raises the inbox's list for each of its keys that holds less, not only to the greatest its release keeps.
  it.effect("raises each key of the inbox's list that holds less, whatever its release keeps under another key", () =>
    Effect.gen(function*() {
      const own = listAt(30, "156.0.8078.99")
      assert.isUndefined(yield* keptBy([first], own))
      // A list issued at 20 that the second key and the stranger's signed, read by a release of the stranger's alone.
      const inInbox = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([stranger], inInbox, [second, stranger]))
      // A release of the first and second keys looks: it goes by the list issued at 30, and keeps the one issued at 20
      // for the second key.
      assert.deepStrictEqual(yield* lookedBy([first, second]), Option.some(own))
      // A release of a fourth key replaces the inbox's list: a release of the second key alone refuses 15.
      assert.isUndefined(yield* keptBy([fourth], listAt(1, "156.0.8078.80")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(inInbox))
      assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
    }).pipe(Effect.provide(Storage.layerMemory)))

  // A look whose raise fails gives what is kept, read again, not what it saw before. On the live clock, by which
  // Storage waits for the lock.
  it.live("goes by what its keys keep, read again, where its raise fails after another Engine kept a later list", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      // The first key's list, issued at 5; the second's, at 10; one issued at 20 that the three keys signed, read by a
      // release of the stranger's alone, in the inbox.
      assert.isUndefined(yield* keptBy([first], listAt(5, "156.0.8078.70")).pipe(Effect.provide(ours)))
      assert.isUndefined(yield* keptBy([second], listAt(10, "156.0.8078.80")).pipe(Effect.provide(ours)))
      assert.isUndefined(
        yield* keptBy([stranger], listAt(20, "156.0.8078.90"), [first, second, stranger]).pipe(Effect.provide(ours))
      )
      // Another Engine keeps a list issued at 30 for the second key, and has the first key's row refused, its
      // transaction still open.
      const later = listAt(30, "156.0.8078.99")
      const keeping = yield* holdingLock(theirs, Effect.andThen(keptBy([second], later), refusing(first.trusted.id)))
      // A release of the first and second keys looks meanwhile: it finds 20 to raise both its keys to, and waits.
      const looking = yield* Effect.forkChild(lookedBy([first, second]).pipe(Effect.provide(ours)))
      yield* pause(300)
      assert.isUndefined(looking.pollUnsafe())
      yield* keeping.release
      yield* keeping.done
      // Its raise of the first key's row is refused: it goes by what its keys keep now.
      assert.deepStrictEqual(yield* Fiber.join(looking), Option.some(later))
      yield* refusingNoMore.pipe(Effect.provide(ours))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A read refused after its write leaves the inbox's list. On the live clock, by which Storage waits for the lock.
  it.live("keeps a read refused after its write out of the inbox, which keeps the list another release needs", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      // Another Engine, of a release of the first key alone, keeps a list issued at 20 that both keys signed, its
      // transaction still open.
      const both = listAt(20, "156.0.8078.95")
      const keeping = yield* holdingLock(theirs, keptBy([first], both, [first, second]))
      // Meanwhile an update of a release of the first key alone reads a list issued at 15, and waits to keep it.
      const reading = yield* Effect.forkChild(keptBy([first], listAt(15, "156.0.8078.90")).pipe(Effect.provide(ours)))
      yield* pause(300)
      assert.isUndefined(reading.pollUnsafe())
      yield* keeping.release
      assert.isUndefined(yield* keeping.done)
      assert.strictEqual(yield* Fiber.join(reading), refusal(15, 20))
      // A release of the second key alone, which has not looked, still finds the list issued at 20.
      assert.deepStrictEqual(yield* lookedBy([second]).pipe(Effect.provide(ours)), Option.some(both))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A look that writes nothing takes no lock. On the live clock, by which Storage waits for the lock.
  it.live("looks with no lock where its key's row holds the greatest list, while another Engine holds the lock", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      const kept = listAt(1, "156.0.8078.90")
      assert.isUndefined(yield* keptBy([first], kept).pipe(Effect.provide(ours)))
      const holding = yield* holdingLock(theirs, Effect.void)
      // Well within the wait for the lock, which a look that took it would spend.
      const within = Duration.millis(Duration.toMillis(Storage.lockWait) / 5)
      for (const look of [lookedBy([first]), newestFor([first])]) {
        assert.deepStrictEqual(
          yield* look.pipe(Effect.provide(ours), Effect.timeoutOption(within)),
          Option.some(Option.some(kept))
        )
      }
      yield* holding.release
      yield* holding.done
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A read earlier than a list another Engine kept is refused while yet another holds the lock past its wait. On the
  // live clock, by which Storage waits for the lock.
  it.live("refuses a list earlier than one another Engine kept, with no lock, while another holds the lock", () =>
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      assert.isUndefined(yield* keptBy([second], listAt(20, "156.0.8078.95")).pipe(Effect.provide(theirs)))
      const holding = yield* holdingLock(theirs, Effect.void)
      const within = Duration.millis(Duration.toMillis(Storage.lockWait) / 5)
      assert.deepStrictEqual(
        yield* keptBy([second], listAt(15, "156.0.8078.90")).pipe(Effect.provide(ours), Effect.timeoutOption(within)),
        Option.some(refusal(15, 20))
      )
      yield* holding.release
      yield* holding.done
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A refusal holds whatever a write beside it does.
  it.effect.each([["ABORT"], ["ROLLBACK"]] as const)(
    "gives its refusal though raising its key's list to a later one in the inbox then fails, with %s",
    ([how]) =>
      Effect.gen(function*() {
        // The second key's own list, issued at 20; then a list issued at 25 that both keys signed, read by a release
        // of the first key alone, which the second key's row is refused.
        const own = listAt(20, "156.0.8078.95")
        assert.isUndefined(yield* keptBy([second], own))
        const both = listAt(25, "156.0.8078.99")
        assert.isUndefined(yield* keptBy([first], both, [first, second]))
        yield* refusing(second.trusted.id, how)
        assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
        yield* refusingNoMore
        // Nothing of the refused list is kept; the inbox's list is the second release's once its look keeps it.
        assert.deepStrictEqual(yield* newestFor([second]), Option.some(own))
        assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      }).pipe(Effect.provide(Storage.layerMemory))
  )

  it.effect.each([["ABORT"], ["ROLLBACK"]] as const)(
    "fails, and keeps none of it, a read whose write fails with %s where nothing refuses it",
    ([how]) =>
      Effect.gen(function*() {
        assert.isUndefined(yield* keptBy([first], listAt(1, "156.0.8078.90")))
        yield* refusing(undefined, how)
        const failed = yield* Effect.exit(keptBy([first], listAt(2, "156.0.8078.95")))
        assert.isTrue(Exit.isFailure(failed))
        yield* refusingNoMore
        assert.deepStrictEqual(yield* newestFor([first]), Option.some(listAt(1, "156.0.8078.90")))
      }).pipe(Effect.provide(Storage.layerMemory))
  )

  // Two lists issued at once are ordered by their signed text alone.
  it.effect("takes, of two lists issued at once, the one whose signed text's SHA-256 is greater, in any order read", () =>
    Effect.gen(function*() {
      const [x, y] = [listAt(2, "156.0.8078.90"), listAt(2, "156.0.8078.95")]
      // Worked out here, from the text each is signed as.
      const greatest = digestOf(x) > digestOf(y) ? x : y
      // Each list kept for each of two keys in turn, read in both orders, the first read again after the second.
      for (const [a, b] of [[x, y], [y, x]] as const) {
        for (
          const order of [
            [keptBy([first], a), keptBy([second], b), keptBy([first], a)],
            [keptBy([second], b), keptBy([first], a), keptBy([second], b)]
          ]
        ) {
          const goesBy = yield* fresh(Effect.andThen(Effect.all(order), newestFor([first, second])))
          assert.deepStrictEqual(goesBy, Option.some(greatest))
        }
      }
      // One list, signed by the first and second keys, read by the first key's release; the other, the stranger's; the
      // first read again by the second key's release; the first key's release looks; a release of a fourth key replaces
      // the inbox. A release of the first key and the stranger's goes by the greater.
      for (const [a, b] of [[x, y], [y, x]] as const) {
        for (
          const order of [
            [keptBy([first], a, [first, second]), keptBy([stranger], b)],
            [keptBy([stranger], b), keptBy([first], a, [first, second])]
          ]
        ) {
          const goesBy = yield* fresh(
            Effect.andThen(
              Effect.all([
                ...order,
                keptBy([second], a, [first, second]),
                lookedBy([first]),
                keptBy([fourth], listAt(1, "156.0.8078.80"))
              ]),
              newestFor([first, stranger])
            )
          )
          assert.deepStrictEqual(goesBy, Option.some(greatest))
        }
      }
    }))

  it.effect("refuses a list earlier than the one a release goes by, and takes that list read again", () =>
    Effect.gen(function*() {
      const later = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], later))
      assert.strictEqual(yield* keptBy([first], listAt(1, "156.0.8078.90")), refusal(1, 2))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(later))
      assert.isUndefined(yield* keptBy([first], later))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(later))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("never lowers a key's list to an earlier one another release keeps, nor to one that key did not sign", () =>
    Effect.gen(function*() {
      const later = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], later))
      // A release that trusts the second key alone reads none of what was kept, so it takes an earlier list that both
      // keys signed: the first key's list stays the later one.
      const earlier = listAt(1, "156.0.8078.90")
      assert.isUndefined(yield* keptBy([second], earlier, [first, second]))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(later))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(earlier))
      // A later list the first key signed, served with a signature under the second key's identifier that does not
      // verify: the second key's own list stays the one it signed.
      const text = JSON.stringify(listAt(3, "156.0.8078.99"))
      const forged = { key: second.trusted.id, signature: second.sign("another text").signature }
      const served = ReleaseList.servedText(text, [first.sign(text), forged])
      assert.isUndefined(yield* VerifiedLists.keepNewer(url, readBy([first], served)).pipe(trusting([first])))
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(earlier))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(listAt(3, "156.0.8078.99")))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("takes a key's list as none once it no longer verifies, and raises it again, by the signed lists alone", () =>
    Effect.gen(function*() {
      assert.isUndefined(yield* keptBy([first], listAt(10, "156.0.8078.90")))
      const later = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], later))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(later))
      // Its rows changed where they are kept, under their signature: a list it no longer reads, raised by the next it
      // keeps, whenever that was issued.
      const { sql } = yield* Storage.Storage
      yield* sql`UPDATE release_lists SET served = replace(served, '156.0.8078.95', '156.0.8078.96')`
      const next = listAt(15, "156.0.8078.99")
      assert.isUndefined(yield* keptBy([first], next))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(next))
      assert.strictEqual(yield* keptBy([first], listAt(12, "156.0.8078.80")), refusal(12, 15))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("passes over a kept list that no longer verifies with the keys of the release reading it", () =>
    Effect.gen(function*() {
      const earlier = listAt(1, "156.0.8078.90")
      assert.isUndefined(yield* keptBy([first, second], earlier))
      assert.isUndefined(yield* keptBy([first], listAt(2, "156.0.8078.95")))
      // The later list changed where it is kept, under its signature.
      const { sql } = yield* Storage.Storage
      yield* sql`UPDATE release_lists SET served = replace(served, '156.0.8078.95', '156.0.8078.99')`
      assert.deepStrictEqual(yield* newestFor([first]), Option.none())
      assert.deepStrictEqual(yield* newestFor([first, second]), Option.some(earlier))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it("refuses a list issued before the one gone by, or at once with a lesser signed text, and takes the same list", () => {
    const kept = readBy([first], signedList(listAt(2, "156.0.8078.95")))
    const at = (issuedAt: number, version = "156.0.8078.99") => readBy([first], signedList(listAt(issuedAt, version)))
    assert.strictEqual(VerifiedLists.refusalOf(at(1), Option.some(kept)), refusal(1, 2))
    assert.isUndefined(VerifiedLists.refusalOf(at(2, "156.0.8078.95"), Option.some(kept)))
    assert.isUndefined(VerifiedLists.refusalOf(at(3), Option.some(kept)))
    assert.isUndefined(VerifiedLists.refusalOf(at(1), Option.none()))
    // Issued at once, another text: refused where it is the lesser, taken where it is the greater.
    const other = at(2)
    assert.strictEqual(
      VerifiedLists.refusalOf(other, Option.some(kept)),
      VerifiedLists.greater(kept, other)
        ? `it was issued at ${new Date(2).toISOString()}, as was another list read here earlier, which is the one kept`
        : undefined
    )
    assert.isTrue(VerifiedLists.greater(kept, other) !== VerifiedLists.greater(other, kept))
  })

  it.effect("reads and keeps a list, and refuses an earlier one served after it, after a restart too", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const later = listAt(2, "156.0.8078.95")
      const answers: Array<Answer> = [[200, {}, signedList(later)]]
      const server = yield* serveReleases(() => answers.shift() ?? [200, {}, signedList(listAt(1, "156.0.8078.90"))])
      const at = Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(`${server.origin}/releases.json`)
      const readOn = (storage: Layer.Layer<Storage.Storage>) =>
        VerifiedLists.readNewer(at).pipe(trusting(), Effect.provide(storage))
      const before = yield* opened(Storage.layer(directory))
      assert.deepStrictEqual((yield* readOn(before)).list, later)
      const refused = new ReleaseList.ReleaseUnavailable({ reason: refusal(1, 2) })
      assert.deepStrictEqual(yield* Effect.flip(readOn(before)), refused)
      // Another opening of the state directory, as after a restart.
      const after = yield* opened(Storage.layer(directory))
      assert.deepStrictEqual(yield* Effect.flip(readOn(after)), refused)
      assert.deepStrictEqual(
        yield* VerifiedLists.newest(at).pipe(
          trusting(),
          Effect.provide(after),
          Effect.map(Option.map(({ list }) => list))
        ),
        Option.some(later)
      )
      assert.lengthOf(server.received, 3)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a list whose read began before another kept a later one, which it never replaces", () =>
    Effect.gen(function*() {
      // Answered after 300 ms of the live clock, while a list issued later is kept.
      const server = yield* serveReleases(() => [200, {}, signedList(listAt(2, "156.0.8078.95")), 300])
      const at = Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(`${server.origin}/releases.json`)
      const reading = yield* Effect.forkChild(VerifiedLists.readNewer(at).pipe(trusting()))
      while (server.received.length === 0) yield* pause(5)
      const later = listAt(3, "156.0.8078.99")
      assert.isUndefined(
        yield* VerifiedLists.keepNewer(at, readBy([first], signedList(later))).pipe(trusting())
      )
      assert.deepStrictEqual(
        yield* Effect.flip(Fiber.join(reading)),
        new ReleaseList.ReleaseUnavailable({ reason: refusal(2, 3) })
      )
      assert.deepStrictEqual(
        yield* VerifiedLists.newest(at).pipe(trusting(), Effect.map(Option.map(({ list }) => list))),
        Option.some(later)
      )
    }).pipe(Effect.scoped, Effect.provide(Storage.layerMemory)))
})

/** The releases of the property test, each by the keys it trusts: some share a key, and two share none. */
const releases: ReadonlyArray<ReadonlyArray<TestKey>> = [[first], [second], [first, second], [second, stranger], [
  stranger
]]

/** Each key's set of signers the property test's lists are signed by: one key or more. */
const signerSets: ReadonlyArray<ReadonlyArray<TestKey>> = [
  [first],
  [second],
  [stranger],
  [first, second],
  [second, stranger],
  [first, stranger],
  [first, second, stranger]
]

/** The property test's lists: three times of issue, two texts at each, so that some are issued at once. */
const lists = [1, 2, 3].flatMap((issuedAt) => [listAt(issuedAt, "156.0.8078.90"), listAt(issuedAt, "156.0.8078.95")])

/** Each list of `lists` as each set of `signerSets` signs it. */
const served = lists.map((list) => signerSets.map((signers) => signedList(list, signers)))

const Step = Schema.Struct({
  release: Schema.Literals([0, 1, 2, 3, 4]),
  action: Schema.Literals(["read", "look"]),
  list: Schema.Literals([0, 1, 2, 3, 4, 5]),
  signers: Schema.Literals([0, 1, 2, 3, 4, 5, 6]),
  // Which writes the database refuses during the step: none, a key's, the inbox's, or every one.
  refused: Schema.Literals(["none", "key", "inbox", "all"]),
  refusedKey: Schema.Literals([0, 1, 2]),
  how: Schema.Literals(["ABORT", "ROLLBACK"]),
  // How many of the steps after this one another Engine runs, whole, under the database's lock, which it takes
  // before this step starts and holds through them: so this step looks before them, and writes after them. Such
  // a step and those steps have no write refused.
  overlap: Schema.Literals([0, 1, 2])
})

const keyIds = [first, second, stranger].map(({ trusted }) => trusted.id)

const Served = Schema.Array(Schema.Struct({ served: Schema.String }))

/** The inbox's list as a release trusting `keys` reads it, if its keys verify it. */
const inboxAs = (keys: ReadonlyArray<TestKey>) =>
  Effect.flatMap(
    Storage.Storage,
    ({ sql }) =>
      sql`SELECT served FROM release_lists WHERE list = ${VerifiedLists.keyOf(url)} AND key = '*'`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Served)),
        Effect.map(([row]) => {
          if (row === undefined) return undefined
          const readable = ReleaseList.opened(Buffer.from(row.served), keys.map(({ trusted }) => trusted))
          return Result.isSuccess(readable) ? readable.success : undefined
        })
      )
  )

/** The key whose rows a step refuses, by its `refused` and `refusedKey`: none for every key's. */
const refusedOf = (step: typeof Step.Type) =>
  step.refused === "key" ? keyIds[step.refusedKey] : step.refused === "inbox" ? "*" : undefined

const SchemaRows = Schema.Array(
  Schema.Struct({ type: Schema.String, name: Schema.String, sql: Schema.NullOr(Schema.String) })
)

/**
 * Every table, index and trigger of the database, as SQLite records them, and
 * every row of each table but SQLite's own.
 */
const contentsOf = Effect.gen(function*() {
  const { sql } = yield* Storage.Storage
  const schema = yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY type, name`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SchemaRows))
  )
  const tables = schema.filter(({ type, name }) => type === "table" && !name.startsWith("sqlite_"))
  const rows = yield* Effect.forEach(tables, ({ name }) => sql.unsafe(`SELECT * FROM "${name}"`))
  return { schema, rows: Object.fromEntries(tables.map(({ name }, at) => [name, rows[at]])) }
})

/**
 * The property's two Engines on one state directory, each with its
 * connection, opened once for the case: opening a Storage makes its state
 * directory and database and runs the migrations, which on a slow file
 * system took most of each run's time. `opening` is what the database held
 * as it was opened, which each run starts from again (`startedAfresh`).
 */
class PropertyEngines extends Context.Service<PropertyEngines, {
  readonly ours: Layer.Layer<Storage.Storage>
  readonly theirs: Layer.Layer<Storage.Storage>
  readonly opening: Effect.Success<typeof contentsOf>
}>()("test/VerifiedListsPropertyEngines") {
  static readonly layer = Layer.effect(
    PropertyEngines,
    Effect.gen(function*() {
      const [ours, theirs] = yield* twoEngines
      const opening = yield* contentsOf.pipe(Effect.provide(ours))
      // A new Storage keeps no list.
      assert.deepStrictEqual(opening.rows["release_lists"], [])
      return { ours, theirs, opening }
    })
  ).pipe(Layer.provide(NodeServices.layer))
}

/**
 * Brings the property's database back to what it held as it was opened,
 * before each run, and reads it back through each connection: so each run
 * starts as on a new state directory, whatever the runs before it wrote. A
 * run that failed may have left its refusing triggers, and the property's
 * runner runs smaller cases after it to shrink it. Reading back every table
 * and the schema keeps anything else a run writes from reaching the next
 * unseen. A run's fibers end with its scope, so none of them writes after
 * this.
 */
const startedAfresh = Effect.gen(function*() {
  const { ours, theirs, opening } = yield* PropertyEngines
  yield* droppingHeld("IF EXISTS ").pipe(
    Effect.andThen(Effect.flatMap(Storage.Storage, ({ sql }) => sql`DELETE FROM release_lists`)),
    Effect.provide(ours)
  )
  for (const [connection, storage] of [["ours", ours], ["theirs", theirs]] as const) {
    const now = yield* contentsOf.pipe(Effect.provide(storage))
    const unlike = now.schema.filter((entry) =>
      !opening.schema.some((was) => JSON.stringify(was) === JSON.stringify(entry))
    )
    assert.deepStrictEqual(
      now.schema,
      opening.schema,
      `the schema at a run's start, read through ${connection}, against the opening's; not in it: ${
        JSON.stringify(unlike)
      }`
    )
    for (const [table, rows] of Object.entries(opening.rows)) {
      assert.deepStrictEqual(
        now.rows[table],
        rows,
        `${table} at a run's start, read through ${connection}: ${JSON.stringify(now.rows[table])}`
      )
    }
  }
})

layer(PropertyEngines.layer, { excludeTestServices: true })("VerifiedLists properties", (it) => {
  // The block leaves out the test services, so this runs on the live clock, by which Storage waits for the lock, but
  // for a step that waits behind the other Engine's lock, which runs on `tellingLocks`.
  it.effect.prop(
    "never lowers the list a release goes by, nor takes a list once refused, nor loses an inbox's list it looked at, whatever the order of reads, looks and failed writes",
    [Schema.Array(Step).check(Schema.isMaxLength(12))],
    ([steps]) =>
      Effect.gen(function*() {
        yield* startedAfresh
        // Two Engines on one state directory, each with its connection.
        const { ours, theirs } = yield* PropertyEngines
        const live = yield* Clock.Clock
        // What each release has gone by, and the texts refused for it.
        const wentBy: Array<ReleaseList.Verified | undefined> = releases.map(() => undefined)
        const refusedFor: Array<Set<string>> = releases.map(() => new Set())
        // Each key that verified an inbox's list a release looked at, with that list, which it holds from then on.
        const raisedFor: Array<{ readonly key: TestKey; readonly list: ReleaseList.Verified }> = []
        /**
         * Runs `step`, the `index`th, on `storage`, and checks what it gives
         * against what its release went by, as it ends: the list it goes by
         * is never earlier, no list once refused for it is taken, and a list
         * taken is the greatest its keys keep as it ends.
         */
        const run = (
          step: typeof Step.Type,
          index: number,
          storage: Layer.Layer<Storage.Storage>,
          writesRefused: boolean
        ) =>
          Effect.gen(function*() {
            const keys = releases[step.release] ?? []
            const why = `step ${index} of ${JSON.stringify(steps)}`
            const before = wentBy[step.release]
            if (step.action === "look") {
              // The inbox's list as the look finds it, which a look that can write keeps for each key that verified it.
              const offered = yield* inboxAs(keys)
              const looked = yield* VerifiedLists.newestKept(url).pipe(trusting(keys))
              if (offered !== undefined && !writesRefused) {
                for (const id of offered.signedBy) {
                  const key = keys.find(({ trusted }) => trusted.id === id)
                  if (key !== undefined) raisedFor.push({ key, list: offered })
                }
              }
              if (Option.isNone(looked)) return
              assert.isFalse(before !== undefined && VerifiedLists.greater(before, looked.value), why)
              wentBy[step.release] = looked.value
              return
            }
            const readable = ReleaseList.opened(
              Buffer.from(served[step.list]?.[step.signers] ?? ""),
              keys.map(({ trusted }) => trusted)
            )
            // A list the release's keys do not verify is no list it reads.
            if (Result.isFailure(readable)) return
            const read = readable.success
            const kept = yield* Effect.exit(VerifiedLists.keepNewer(url, read).pipe(trusting(keys)))
            if (Exit.isFailure(kept)) return
            if (kept.value !== undefined) {
              refusedFor[step.release]?.add(read.text)
              return
            }
            assert.isFalse(refusedFor[step.release]?.has(read.text), why)
            assert.isFalse(before !== undefined && VerifiedLists.greater(before, read), why)
            const greatest = yield* VerifiedLists.newest(url).pipe(trusting(keys))
            assert.isTrue(Option.isSome(greatest) && !VerifiedLists.greater(greatest.value, read), why)
            wentBy[step.release] = read
          }).pipe(Effect.provide(storage))
        let index = 0
        while (index < steps.length) {
          const step = steps[index]
          if (step === undefined) break
          const during = steps.slice(index + 1, index + 1 + step.overlap)
          // Writes are refused in a step run alone: in the other Engine's transaction, a write that ends the
          // transaction would undo steps of it that already ended, as no path of the Engine's nests them.
          const refused = during.length === 0 && step.refused !== "none"
          if (refused) yield* refusing(refusedOf(step), step.how).pipe(Effect.provide(ours))
          if (during.length === 0) {
            yield* run(step, index, ours, refused)
          } else {
            // The other Engine takes the lock first; this step then looks at what is committed, and its write waits
            // until the other's steps are committed.
            const held = yield* Deferred.make<void>()
            const go = yield* Deferred.make<void>()
            const at = index
            // Both fibers are forked into the run's scope, which ends them, as when an assertion of the other's
            // steps fails while this step waits for the lock: forked as children of the fiber that runs every case,
            // they would live on into the next case, and this step's write could land after its reset.
            const holder = yield* Effect.forkScoped(
              Effect.flatMap(Storage.Storage, ({ sql }) =>
                sql.withTransaction(
                  Effect.andThen(
                    Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(go)),
                    Effect.forEach(during, (each, offset) => run(each, at + 1 + offset, theirs, false), {
                      discard: true
                    })
                  )
                )).pipe(Effect.provide(theirs))
            )
            yield* Deferred.await(held)
            // The other's steps go once this step has met its lock, which Storage's first sleep between tries
            // tells, or has ended without, as a step that writes nothing does.
            const met = yield* Deferred.make<void>()
            const waiting = yield* Effect.forkScoped(
              run(step, index, ours, false).pipe(
                Effect.ensuring(Deferred.succeed(met, undefined)),
                Effect.provideService(Clock.Clock, tellingLocks(live, met))
              )
            )
            yield* Deferred.await(met)
            yield* Deferred.succeed(go, undefined)
            yield* Fiber.join(holder)
            yield* Fiber.join(waiting)
          }
          if (refused) yield* refusingNoMore.pipe(Effect.provide(ours))
          // Whatever any release did, what each has gone by is still kept for it.
          for (const [release, keysOf] of releases.entries()) {
            const went = wentBy[release]
            if (went === undefined) continue
            const kept = yield* VerifiedLists.newest(url).pipe(trusting(keysOf), Effect.provide(ours))
            assert.isTrue(
              Option.isSome(kept) && !VerifiedLists.greater(went, kept.value),
              `after step ${index} of ${JSON.stringify(steps)}, release ${release}`
            )
          }
          // Each key that verified an inbox's list a release looked at holds it, or a greater list.
          for (const { key, list } of raisedFor) {
            const kept = yield* VerifiedLists.newest(url).pipe(trusting([key]), Effect.provide(ours))
            assert.isTrue(
              Option.isSome(kept) && !VerifiedLists.greater(list, kept.value),
              `after step ${index} of ${JSON.stringify(steps)}, key ${keyIds.indexOf(key.trusted.id)}`
            )
          }
          index += 1 + during.length
        }
      }),
    { arbitrary: { runs: 60 } }
  )
})
