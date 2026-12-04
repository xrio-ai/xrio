// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Context, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Result, Schema } from "effect"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as Storage from "../src/Storage.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import { type Answer, serveReleases } from "./ReleaseServer.ts"
import { makeTestKey, signedList, type TestKey, testKey, trusting } from "./ReleaseSigning.ts"

const url = Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)("https://releases.test/releases.json")

const [first, second, stranger] = [testKey, makeTestKey(), makeTestKey()]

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

/** The newest list kept that a release trusting `keys` reads, as its list alone. */
const newestFor = (keys: ReadonlyArray<TestKey>) =>
  VerifiedLists.newest(url).pipe(trusting(keys), Effect.map(Option.map(({ list }) => list)))

/** As `newestFor`, as a release trusting `keys` looks at it, keeping it for its keys (`VerifiedLists.newestKept`). */
const lookedBy = (keys: ReadonlyArray<TestKey>) =>
  VerifiedLists.newestKept(url).pipe(trusting(keys), Effect.map(Option.map(({ list }) => list)))

/** One opening of `storage`, for the test's scope, which each use given it shares. */
const opened = <E, R>(storage: Layer.Layer<Storage.Storage, E, R>) =>
  Effect.map(Layer.build(storage), (context) => Layer.succeed(Storage.Storage, Context.get(context, Storage.Storage)))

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

/** A trigger that refuses every row written for `key`. */
const refusingRowsOf = (key: TestKey) =>
  Effect.flatMap(Storage.Storage, ({ sql }) =>
    sql.unsafe(
      `CREATE TRIGGER held BEFORE INSERT ON release_lists WHEN NEW.key = '${key.trusted.id}' `
        + "BEGIN SELECT RAISE(ABORT, 'held'); END"
    ))

const refusal = (read: number, kept: number) =>
  `it was issued at ${new Date(read).toISOString()}, before the list issued at ${new Date(kept).toISOString()} that `
  + "was read here earlier"

describe("VerifiedLists", () => {
  it.effect("keeps a list for each key that verified it, and gives each release the newest its own keys verify", () =>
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

  it.effect("gives a release the list another read, signed by a key it trusts, though that one verified another key", () =>
    Effect.gen(function*() {
      const both = listAt(1, "156.0.8078.95")
      // Read by a release that trusts the first key alone, of the two that signed it.
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
      assert.deepStrictEqual(yield* newestFor([stranger]), Option.none())
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("keeps for a release the list another read that it has looked at, once a later read replaces the list read last", () =>
    Effect.gen(function*() {
      // The second key's own list, issued at 10; then a list issued at 20 that both keys signed, read by a release
      // of the first key alone.
      assert.isUndefined(yield* keptBy([second], listAt(10, "156.0.8078.80")))
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      // A release of the second key looks, and goes by it.
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      // A later list the first key alone signed replaces the list read last.
      assert.isUndefined(yield* keptBy([first], listAt(30, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
      assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("keeps for a release the list another read that refuses its own, once a later read replaces the list read last", () =>
    Effect.gen(function*() {
      // A list issued at 20 that both keys signed, read by a release of the first key alone.
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      // A release of the second key, which has not looked, reads a list issued at 15: refused by that one.
      assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
      // A later list the first key alone signed replaces the list read last: the second release keeps the list
      // that refused its own.
      assert.isUndefined(yield* keptBy([first], listAt(30, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("writes nothing as a release looks at a list it keeps already, and keeps one at a later look where its write is refused", () =>
    Effect.gen(function*() {
      const { sql } = yield* Storage.Storage
      const rows = sql`SELECT key, kept FROM release_lists ORDER BY key`
      assert.isUndefined(yield* keptBy([first], listAt(1, "156.0.8078.90")))
      const before = yield* rows
      assert.deepStrictEqual(yield* lookedBy([first]), Option.some(listAt(1, "156.0.8078.90")))
      assert.deepStrictEqual(yield* rows, before)
      // A list both keys signed, read by a release of the first key alone; a release of the second looks at it while
      // the database refuses writes, and then once it takes them.
      const both = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      yield* sql`CREATE TRIGGER held BEFORE INSERT ON release_lists BEGIN SELECT RAISE(ABORT, 'held'); END`
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      assert.deepStrictEqual((yield* rows).map(({ key }) => key), ["*", first.trusted.id].toSorted())
      yield* sql`DROP TRIGGER held`
      assert.deepStrictEqual(yield* lookedBy([second]), Option.some(both))
      // Kept for its key at the later look: a later list the first key alone signed, read last, leaves it the second
      // release's.
      assert.isUndefined(yield* keptBy([first], listAt(3, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
    }).pipe(Effect.provide(Storage.layerMemory)))

  // The rule's first clause: every path that writes a key's list reads which is newest, and writes it, in one
  // transaction.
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
      // not hold, and it waits for the lock to keep it.
      const looking = yield* Effect.forkChild(lookedBy([second]).pipe(Effect.provide(ours)))
      yield* pause(300)
      assert.isUndefined(looking.pollUnsafe())
      yield* keeping.release
      assert.isUndefined(yield* keeping.done)
      assert.deepStrictEqual(yield* Fiber.join(looking), Option.some(later))
      // A later list the first key alone signed replaces the list read last: the second release goes by the list
      // issued at 25, and refuses one issued at 22.
      assert.isUndefined(yield* keptBy([first], listAt(30, "156.0.8078.100")).pipe(Effect.provide(ours)))
      assert.deepStrictEqual(yield* newestFor([second]).pipe(Effect.provide(ours)), Option.some(later))
      assert.strictEqual(
        yield* keptBy([second], listAt(22, "156.0.8078.90")).pipe(Effect.provide(ours)),
        refusal(22, 25)
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // The rule's second clause: a look that writes nothing takes no lock.
  // On the live clock, by which Storage waits for the lock.
  it.live("looks with no lock where its key's row holds the newest list, while another Engine holds the lock", () =>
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

  // The rule's third clause: a refusal is returned whatever a write beside it does.
  it.effect("gives its refusal though keeping the newer list for this release's key then fails", () =>
    Effect.gen(function*() {
      // A list issued at 20 that both keys signed, read by a release of the first key alone.
      const both = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], both, [first, second]))
      // A release of the second key reads a list issued at 15, while the database refuses its key's row.
      yield* refusingRowsOf(second)
      assert.strictEqual(yield* keptBy([second], listAt(15, "156.0.8078.90")), refusal(15, 20))
      // Nothing of the refused list is kept.
      const { sql } = yield* Storage.Storage
      yield* sql`DROP TRIGGER held`
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(both))
    }).pipe(Effect.provide(Storage.layerMemory)))

  // The rule's fourth clause: every row of a key that verified the list kept takes the number of its read.
  it.effect("keeps a list read again as the later read on every row of its key, of two lists issued at once", () =>
    Effect.gen(function*() {
      const [again, other] = [listAt(2, "156.0.8078.90"), listAt(2, "156.0.8078.95")]
      assert.isUndefined(yield* keptBy([first], again))
      assert.isUndefined(yield* keptBy([second], other))
      // The first key's release reads its list again, after the second key's.
      assert.isUndefined(yield* keptBy([first], again))
      // A release of another key replaces the list read last.
      assert.isUndefined(yield* keptBy([stranger], listAt(2, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([first, second]), Option.some(again))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("keeps a list for another key with the number of the read it came from, behind a later read", () =>
    Effect.gen(function*() {
      // A list issued at 5 that both keys signed, read by a release of the first key alone; then one issued at the
      // same time, read later by a release of another key.
      const earlierRead = listAt(5, "156.0.8078.90")
      assert.isUndefined(yield* keptBy([first], earlierRead, [first, second]))
      const laterRead = listAt(5, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([stranger], laterRead))
      // A release of both keys refuses a list issued at 3, and keeps the one issued at 5 for the second key as it does.
      assert.strictEqual(yield* keptBy([first, second], listAt(3, "156.0.8078.80")), refusal(3, 5))
      // Of the two issued at 5, the one read later stays the newer.
      assert.deepStrictEqual(yield* newestFor([second, stranger]), Option.some(laterRead))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("refuses a list issued before the newest this release reads, and takes one of the same time in its place", () =>
    Effect.gen(function*() {
      const later = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], later))
      assert.strictEqual(yield* keptBy([first], listAt(1, "156.0.8078.90")), refusal(1, 2))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(later))
      const again = listAt(2, "156.0.8078.99")
      assert.isUndefined(yield* keptBy([first], again))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(again))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("never replaces a key's list with an earlier one another release keeps, nor with one that key did not sign", () =>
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
      assert.deepStrictEqual(yield* newestFor([second]), Option.some(earlier))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(listAt(3, "156.0.8078.99")))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("judges which list is newest by the time each signed list holds, not by the order kept beside it", () =>
    Effect.gen(function*() {
      const earlier = listAt(1, "156.0.8078.90")
      const later = listAt(2, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([second], earlier))
      assert.isUndefined(yield* keptBy([first], later))
      const { sql } = yield* Storage.Storage
      yield* sql`UPDATE release_lists SET kept = 99 WHERE key = ${second.trusted.id}`
      assert.deepStrictEqual(yield* newestFor([first, second]), Option.some(later))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("replaces a key's list by the time each signed list holds, and one it no longer reads, and reads it back", () =>
    Effect.gen(function*() {
      assert.isUndefined(yield* keptBy([first], listAt(10, "156.0.8078.90")))
      const later = listAt(20, "156.0.8078.95")
      assert.isUndefined(yield* keptBy([first], later))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(later))
      // Its rows changed where they are kept, under their signature: a list it no longer reads, replaced by the
      // next it keeps, whenever that was issued.
      const { sql } = yield* Storage.Storage
      yield* sql`UPDATE release_lists SET served = replace(served, '156.0.8078.95', '156.0.8078.96')`
      const next = listAt(15, "156.0.8078.99")
      assert.isUndefined(yield* keptBy([first], next))
      assert.deepStrictEqual(yield* newestFor([first]), Option.some(next))
      assert.strictEqual(yield* keptBy([first], listAt(12, "156.0.8078.80")), refusal(12, 15))
    }).pipe(Effect.provide(Storage.layerMemory)))

  it.effect("takes, of two lists issued at once under two keys, the one kept later", () =>
    Effect.gen(function*() {
      // The key read first, by its identifier as the rows are ordered, keeps the list kept first.
      const [low = first, high = second] = [first, second].toSorted((a, b) => a.trusted.id.localeCompare(b.trusted.id))
      const [keptFirst, keptLater] = [listAt(2, "156.0.8078.90"), listAt(2, "156.0.8078.95")]
      assert.isUndefined(yield* keptBy([low], keptFirst))
      assert.isUndefined(yield* keptBy([high], keptLater))
      // The list read last, by a release of another key, which neither reads.
      assert.isUndefined(yield* keptBy([stranger], listAt(2, "156.0.8078.99")))
      assert.deepStrictEqual(yield* newestFor([low, high]), Option.some(keptLater))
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

  it("refuses a list issued before the one kept, and takes one of the same time or with none kept", () => {
    const kept = readBy([first], signedList(listAt(2, "156.0.8078.95")))
    const at = (issuedAt: number) => readBy([first], signedList(listAt(issuedAt, "156.0.8078.99")))
    assert.strictEqual(VerifiedLists.issuedBefore(at(1), Option.some(kept)), refusal(1, 2))
    assert.isUndefined(VerifiedLists.issuedBefore(at(2), Option.some(kept)))
    assert.isUndefined(VerifiedLists.issuedBefore(at(3), Option.some(kept)))
    assert.isUndefined(VerifiedLists.issuedBefore(at(1), Option.none()))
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
