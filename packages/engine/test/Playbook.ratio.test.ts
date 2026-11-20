// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import * as Storage from "../src/Storage.ts"
import { messageOf, openPlaybooks } from "./Playbooks.ts"
import { middle, spentSince } from "./ProcessorTime.ts"
import { hour } from "./WallClock.ts"

// A ratio of processor times, run in a project of its own, after the unit
// tests and with nothing beside it, as vitest.config.ts says.
describe("Playbooks", () => {
  it.effect(
    "keeps the middle processor time between a Fetch's turns below 12 times a plain removal of one Site while it forgets many Sites",
    () =>
      Effect.gen(function*() {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        // 5,040 Sites with 60 attempts each, recorded one attempt at each
        // Site in turn, under names whose order has nothing to do with that
        // turn, and their times filled as Storage's step that added them
        // fills them, all at once: as a look finds them 30 days after an
        // upgrade, taking the Sites in an order unrelated to where their
        // attempts lie.
        // Built in SQL, so that making them leaves no garbage for a collection
        // to clear while the look is measured. A multiplicative hash of each
        // number names its Site.
        yield* storage.sql`WITH RECURSIVE
          site(number) AS (SELECT 0 UNION ALL SELECT number + 1 FROM site WHERE number < 5039),
          round(number) AS (SELECT 0 UNION ALL SELECT number + 1 FROM round WHERE number < 59)
          INSERT INTO playbook_attempts (site, mode, verdict)
          SELECT printf('%08x.example', (site.number * 2654435761) % 4294967296),
            CASE round.number % 3 WHEN 0 THEN 'http' WHEN 1 THEN 'headless' ELSE 'headed' END, 'ok'
          FROM round, site ORDER BY round.number, site.number`
        yield* storage.sql`INSERT INTO playbook_sites (site, last_attempt_at)
          SELECT DISTINCT site, 0 FROM playbook_attempts`
        // The last 40 were attempted lately, so the look keeps them, and they
        // are removed one at a time beside it, as the reference below.
        const reserved = yield* storage.sql<{ readonly site: string }>`WITH RECURSIVE
          site(number) AS (SELECT 5000 UNION ALL SELECT number + 1 FROM site WHERE number < 5039)
          SELECT printf('%08x.example', (number * 2654435761) % 4294967296) AS site FROM site`
        yield* storage.sql`UPDATE playbook_sites SET last_attempt_at = ${2 * hour}
          WHERE ${storage.sql.in("site", reserved.map(({ site }) => site))}`
        // The log of all that is copied into the database first, and the
        // clock moved on, so that Storage's own checkpoint, which the clock
        // wakes, has nothing of it left to copy while the look is measured.
        yield* storage.sql`PRAGMA wal_checkpoint(TRUNCATE)`
        yield* TestClock.setTime(2 * hour)
        // Each time is the processor time this process spends, which waiting
        // for a processor on a busy machine does not add to.
        // A plain removal of one reserved Site's attempts and its row, in a
        // transaction of its own: the same kind of work as the look's, rows
        // scattered across the table removed and overwritten. Each is made
        // beside the look, after every 50 ms of the look's time and up to 40,
        // so that the removals and the waits share the machine's state as it
        // changes, where removals made before the look did not. Measured
        // quiet, they reach about nine tenths of the look's turns in the CI
        // runner's image on an AMD EPYC 9455, and its first third to half on
        // an Apple M4 Pro, whose look is longer.
        const removals: Array<number> = []
        const removeOne = Effect.fn("PlaybooksRatio.removeOne")(function*(site: string) {
          const before = process.cpuUsage()
          yield* storage.sql.withTransaction(Effect.gen(function*() {
            yield* storage.sql`DELETE FROM playbook_attempts WHERE site = ${site}`
            yield* storage.sql`DELETE FROM playbook_sites WHERE site = ${site}`
          }))
          removals.push(spentSince(before))
        })
        // A fiber beside the look, as a Fetch would be, notes the processor
        // time spent between each of its turns while the look forgets the
        // other Sites, mostly one transaction's each, and leaves out its own
        // removals.
        const waits: Array<number> = []
        const look = { running: true }
        const beside = yield* Effect.forkChild(Effect.gen(function*() {
          let sinceRemoval = 0
          let last = process.cpuUsage()
          while (look.running) {
            yield* Effect.yieldNow
            // The look may have ended while this fiber waited for its turn.
            if (!look.running) break
            const wait = spentSince(last)
            waits.push(wait)
            sinceRemoval += wait
            if (sinceRemoval >= 50_000 && removals.length < reserved.length) {
              yield* removeOne(reserved[removals.length]!.site)
              sinceRemoval = 0
            }
            last = process.cpuUsage()
          }
        }))
        // The look ends with its line in the log: that it forgot the Sites, or
        // that it could not, which fails the test at once with its reason.
        const ended = yield* Deferred.make<void, string>()
        const logger = Logger.make(({ message }) => {
          if (messageOf(message) === "The Playbooks forgot the Sites with no recent attempt") {
            look.running = false
            Deferred.doneUnsafe(ended, Effect.void)
          } else if (messageOf(message) === "The Playbooks could not forget the Sites with no recent attempt") {
            look.running = false
            Deferred.doneUnsafe(ended, Effect.fail(String(Array.isArray(message) ? message[1] : message)))
          }
        })
        yield* openPlaybooks(storage, { forgetAfterMs: hour }).pipe(Effect.provide(Logger.layer([logger])))
        yield* Deferred.await(ended)
        yield* Fiber.join(beside)
        // At least nine removals, made after the look on a machine so fast
        // that its time gave fewer.
        const duringTheLook = removals.length
        while (removals.length < 9) yield* removeOne(reserved[removals.length]!.site)
        // Only the reserved Sites not yet removed are left, each with all its
        // attempts.
        const left = yield* storage.sql<{ readonly site: string; readonly attempts: number }>`SELECT site,
          COUNT(*) AS attempts FROM playbook_attempts GROUP BY site ORDER BY site`
        assert.deepStrictEqual(
          left,
          reserved.slice(removals.length).map(({ site }) => ({ site, attempts: 60 })).toSorted((a, b) =>
            a.site < b.site ? -1 : 1
          )
        )
        // The middle of each, which a few readings slowed by a busy machine or
        // a garbage collection do not move, unlike the longest wait.
        const readings = {
          wait: middle(waits),
          removal: middle(removals),
          turns: waits.length,
          removals: removals.length,
          duringTheLook
        }
        // Forgetting 5 Sites a transaction, the middle wait is 3.2 to 4.5 times
        // a removal of one Site on an Apple M4 Pro at loads up to 67, and 3.7
        // to 4.5 in the CI runner's image on an AMD EPYC 9455 beside 64 busy
        // processes. At 100 Sites a transaction, as the look first did, it is
        // 40 to 48 times it on the Mac and 31 to 41 in the image. The bound is
        // more than twice the first and less than half the second.
        assert.isBelow(readings.wait / readings.removal, 12, JSON.stringify(readings))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )
})
