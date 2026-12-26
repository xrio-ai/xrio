// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Path,
  Random,
  Ref,
  Schedule,
  Schema,
  Scope
} from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { ResolvedMode, Verdict } from "xrio-contract"
import * as Playbook from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import {
  assertRefusedForNewer,
  countingStatements,
  findNewer,
  migrateAsNewer,
  passesOf,
  readAsNewer
} from "./NewerEngine.ts"
import { newStateDirectory } from "./Paths.ts"
import { messageOf, openPlaybooks } from "./Playbooks.ts"
import { floorFor, setRoom } from "./SmallDisk.ts"

const acme = Site.Site.make("acme.example")
const news = Site.Site.make("example-news.co.uk")

/** Storage in a new database in memory, until the scope closes. */
const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** The Playbooks, with `settings`, on a new database in memory, until the scope closes. */
const playbooks = (settings: Playbook.PlaybookSettingsInput = {}) =>
  Effect.flatMap(memoryStorage, (storage) => openPlaybooks(storage, settings))

/** Records an attempt at `site` in `mode` with `verdict` for each of `verdicts`, in order. */
const recordAll = (
  service: Playbook.Playbooks["Service"],
  site: Site.Site,
  mode: ResolvedMode,
  verdicts: ReadonlyArray<Verdict>
) => Effect.forEach(verdicts, (verdict) => service.record({ site, mode, verdict }), { discard: true })

/** What Storage holds of `site`: its attempts, and whether it has a latest attempt's time, as a count. */
const keptOf = (storage: Storage.Storage["Service"], site: Site.Site) =>
  Effect.map(
    storage.sql<{ readonly attempts: number; readonly sites: number }>`SELECT
      (SELECT COUNT(*) FROM playbook_attempts WHERE site = ${site}) AS attempts,
      (SELECT COUNT(*) FROM playbook_sites WHERE site = ${site}) AS sites`,
    ([counts]) => counts
  )

/** What Storage holds of `site`, as `keptOf` gives it, and its early reads, as a count. */
const everythingKeptOf = (storage: Storage.Storage["Service"], site: Site.Site) =>
  Effect.map(
    storage.sql<{ readonly attempts: number; readonly earlyReads: number; readonly sites: number }>`SELECT
      (SELECT COUNT(*) FROM playbook_attempts WHERE site = ${site}) AS attempts,
      (SELECT COUNT(*) FROM playbook_early_reads WHERE site = ${site}) AS earlyReads,
      (SELECT COUNT(*) FROM playbook_sites WHERE site = ${site}) AS sites`,
    ([counts]) => counts
  )

/** Moves the test clock on by `duration`, then lets the fibers it woke run. */
const later = (duration: Duration.Input) => TestClock.adjust(duration).pipe(Effect.andThen(Effect.yieldNow))

/**
 * A logger that counts the warnings logged with `message`, and a way to read
 * the count.
 */
const warningsOf = (message: string) => {
  let count = 0
  const logger = Logger.make(({ logLevel, message: logged }) => {
    if (logLevel === "Warn" && messageOf(logged) === message) count++
  })
  return { logger: Logger.layer([logger]), count: Effect.sync(() => count) }
}

const hour = 60 * 60 * 1_000

describe("Playbooks", () => {
  it.effect("has no Modes or checks for a Site with no attempts", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      assert.deepStrictEqual(yield* service.show(acme), {
        site: acme,
        pinnedMode: undefined,
        modes: {},
        checks: undefined,
        earlyReads: undefined
      })
    }).pipe(Effect.scoped))

  it.effect("gives a Site's success rate in each Mode, a success being an `ok` Verdict", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "http", ["ok", "blocked", "ok", "empty"])
      yield* recordAll(service, acme, "headless", ["ok", "ok"])
      const { modes } = yield* service.show(acme)
      assert.deepStrictEqual(modes, {
        http: { attempts: 4, succeeded: 2, successRate: 0.5 },
        headless: { attempts: 2, succeeded: 2, successRate: 1 }
      })
    }).pipe(Effect.scoped))

  it.effect("learns from the latest 20 attempts in each Mode, whatever the other Modes' attempts", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "headless", ["captcha", "ok", "ok"])
      // Five refusals, then twenty successes: the refusals are forgotten.
      yield* recordAll(service, acme, "http", Array.from({ length: 5 }, () => "blocked"))
      yield* recordAll(service, acme, "http", Array.from({ length: Playbook.attemptsKept }, () => "ok"))
      const { modes } = yield* service.show(acme)
      assert.deepStrictEqual(modes.http, { attempts: 20, succeeded: 20, successRate: 1 })
      assert.deepStrictEqual(modes.headless, { attempts: 3, succeeded: 2, successRate: 2 / 3 })
    }).pipe(Effect.scoped))

  it.effect("keeps each Site's attempts apart", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* recordAll(service, acme, "headless", ["ok"])
      yield* recordAll(service, news, "headless", ["blocked", "blocked"])
      assert.deepStrictEqual((yield* service.show(acme)).modes, {
        headless: { attempts: 1, succeeded: 1, successRate: 1 }
      })
      assert.deepStrictEqual((yield* service.show(news)).modes, {
        headless: { attempts: 2, succeeded: 0, successRate: 0 }
      })
    }).pipe(Effect.scoped))

  it.effect("gives how long a Site's checks took to clear, from the attempts it keeps", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      for (const clearedAfterMs of [3_000, 1_000, 5_000, 2_000]) {
        yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs })
      }
      yield* recordAll(service, acme, "headless", ["ok", "challenge"])
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 4, medianMs: 2_500, longestMs: 5_000 })
      yield* service.record({ site: acme, mode: "http", verdict: "ok", clearedAfterMs: 4_000 })
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 5, medianMs: 3_000, longestMs: 5_000 })
      // A check's time is forgotten with its attempt.
      yield* recordAll(service, acme, "headless", Array.from({ length: Playbook.attemptsKept }, () => "ok"))
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 1, medianMs: 4_000, longestMs: 4_000 })
    }).pipe(Effect.scoped))

  it.effect("gives the mean of the two middle times as it is, a fraction included", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      for (const clearedAfterMs of [1_000, 1_001]) {
        yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs })
      }
      assert.deepStrictEqual((yield* service.show(acme)).checks, { cleared: 2, medianMs: 1_000.5, longestMs: 1_001 })
    }).pipe(Effect.scoped))

  it.effect("refuses an attempt it cannot keep, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      const error = yield* Effect.flip(
        service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs: -1 })
      )
      assert.instanceOf(error, Playbook.PlaybookFailed)
      assert.isFalse(error.locked)
      assert.deepStrictEqual((yield* service.show(acme)).modes, {})
    }).pipe(Effect.scoped))

  it.effect("keeps nothing of an attempt at a Site past the most a DNS name takes, which no host can have", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, {})
      const long = Site.Site.make(`${"a".repeat(Site.maxSiteBytes - 3)}.com`)
      yield* service.record({ site: long, mode: "headless", verdict: "ok" })
      assert.deepStrictEqual(yield* keptOf(storage, long), { attempts: 0, sites: 0 })
      // One of the most a Site takes is kept.
      const longest = Site.Site.make(`${"a".repeat(Site.maxSiteBytes - 4)}.com`)
      yield* service.record({ site: longest, mode: "headless", verdict: "ok" })
      assert.deepStrictEqual(yield* keptOf(storage, longest), { attempts: 1, sites: 1 })
    }).pipe(Effect.scoped))

  it.effect("forgets a Site's attempts on reset, and only that Site's", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage)
      yield* recordAll(service, acme, "http", ["ok", "blocked"])
      yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs: 1_000 })
      yield* recordAll(service, news, "headless", ["ok"])
      assert.strictEqual(yield* service.reset(acme), 3)
      assert.deepStrictEqual(yield* service.show(acme), {
        site: acme,
        pinnedMode: undefined,
        modes: {},
        checks: undefined,
        earlyReads: undefined
      })
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
      assert.strictEqual((yield* service.show(news)).modes.headless?.attempts, 1)
      assert.strictEqual(yield* service.reset(acme), 0)
    }).pipe(Effect.scoped))

  it.effect("gives how a Site's early reads held: pages scored, known, held at half, and the known coverages' mean and lowest", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      for (const coverage of [0.9, undefined, 0.5, 0.2, 1]) {
        yield* service.recordEarlyRead(
          coverage === undefined ? { site: acme } : { site: acme, coverage },
          service.markScored()
        )
      }
      yield* service.recordEarlyRead({ site: news, coverage: 0 }, service.markScored())
      assert.deepStrictEqual((yield* service.show(acme)).earlyReads, {
        scored: 5,
        known: 4,
        held: 3,
        coverage: { mean: (0.9 + 0.5 + 0.2 + 1) / 4, lowest: 0.2 }
      })
      assert.deepStrictEqual((yield* service.show(news)).earlyReads, {
        scored: 1,
        known: 1,
        held: 0,
        coverage: { mean: 0, lowest: 0 }
      })
    }).pipe(Effect.scoped))

  it.effect("counts a page whose early read was never set against the browser's as scored, with no coverage", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      yield* service.recordEarlyRead({ site: acme }, service.markScored())
      yield* service.recordEarlyRead({ site: acme }, service.markScored())
      assert.deepStrictEqual((yield* service.show(acme)).earlyReads, {
        scored: 2,
        known: 0,
        held: 0,
        coverage: undefined
      })
    }).pipe(Effect.scoped))

  it.effect("learns from a Site's latest 20 early reads, apart from its attempts", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      // Five that held nothing, then twenty that held whole: the first five are forgotten.
      for (let page = 0; page < 5; page++) {
        yield* service.recordEarlyRead({ site: acme, coverage: 0 }, service.markScored())
      }
      for (let page = 0; page < Playbook.earlyReadsKept; page++) {
        yield* service.recordEarlyRead({ site: acme, coverage: 1 }, service.markScored())
      }
      const playbook = yield* service.show(acme)
      assert.deepStrictEqual(playbook.earlyReads, {
        scored: 20,
        known: 20,
        held: 20,
        coverage: { mean: 1, lowest: 1 }
      })
      assert.deepStrictEqual(playbook.modes, {})
    }).pipe(Effect.scoped))

  it.effect(
    "keeps a Site's 20 pages scored latest, whichever was recorded first, with the clock still or set back",
    () =>
      Effect.gen(function*() {
        for (const between of [Effect.void, TestClock.setTime(0)]) {
          const service = yield* playbooks()
          yield* later("1 hour")
          // An early page whose reads were set against each other only after a later page's had been recorded, the
          // clock not moving between the two, or moving back.
          const earlier = service.markScored()
          yield* between
          yield* service.recordEarlyRead({ site: acme, coverage: 1 }, service.markScored())
          yield* service.recordEarlyRead({ site: acme, coverage: 0.1 }, earlier)
          for (let page = 1; page < Playbook.earlyReadsKept; page++) {
            yield* service.recordEarlyRead({ site: acme, coverage: 1 }, service.markScored())
          }
          // The early page is the one forgotten: the latest 20 scored all held whole.
          assert.deepStrictEqual(yield* service.earlyReads(acme), {
            scored: 20,
            known: 20,
            held: 20,
            coverage: { mean: 1, lowest: 1 }
          })
        }
      }).pipe(Effect.scoped)
  )

  it.effect("numbers the pages scored after a restart after those kept from before it, and keeps no time of them", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const before = yield* openPlaybooks(storage)
      for (let page = 0; page < Playbook.earlyReadsKept; page++) {
        yield* before.recordEarlyRead({ site: acme, coverage: 0.1 }, before.markScored())
      }
      // A page scored by the next Engine on the same state directory is later than every page kept, though its own
      // count starts again.
      const after = yield* openPlaybooks(storage)
      yield* after.recordEarlyRead({ site: acme, coverage: 1 }, after.markScored())
      assert.deepStrictEqual((yield* after.earlyReads(acme))?.coverage, { mean: (19 * 0.1 + 1) / 20, lowest: 0.1 })
      const columns = yield* storage.sql`SELECT name FROM pragma_table_info('playbook_early_reads')`
      assert.deepStrictEqual(columns.map((column) => column["name"]), ["sequence", "site", "scored", "coverage"])
    }).pipe(Effect.scoped))

  it.effect("refuses a coverage outside 0 to 1, and keeps nothing of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage)
      for (const coverage of [-0.1, 1.5, Number.NaN]) {
        const error = yield* Effect.flip(service.recordEarlyRead({ site: acme, coverage }, service.markScored()))
        assert.instanceOf(error, Playbook.PlaybookFailed)
      }
      assert.isUndefined((yield* service.show(acme)).earlyReads)
      assert.deepStrictEqual(yield* everythingKeptOf(storage, acme), { attempts: 0, earlyReads: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("keeps nothing of an early read at a Site past the most a DNS name takes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage)
      const long = Site.Site.make(`${"a".repeat(Site.maxSiteBytes - 3)}.com`)
      yield* service.recordEarlyRead({ site: long, coverage: 1 }, service.markScored())
      assert.deepStrictEqual(yield* everythingKeptOf(storage, long), { attempts: 0, earlyReads: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("forgets a Site's early reads on reset, answering with its attempts alone, and keeps another Site's", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage)
      yield* recordAll(service, acme, "headless", ["ok"])
      yield* service.recordEarlyRead({ site: acme, coverage: 0.7 }, service.markScored())
      yield* service.recordEarlyRead({ site: acme }, service.markScored())
      yield* service.recordEarlyRead({ site: news, coverage: 0.7 }, service.markScored())
      assert.strictEqual(yield* service.reset(acme), 1)
      assert.isUndefined((yield* service.show(acme)).earlyReads)
      assert.deepStrictEqual(yield* everythingKeptOf(storage, acme), { attempts: 0, earlyReads: 0, sites: 0 })
      assert.strictEqual((yield* service.show(news)).earlyReads?.scored, 1)
    }).pipe(Effect.scoped))

  it.effect("keeps no early read read before a reset of its Site, and keeps one read after it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage)
      // As a Fetch marks a page as its early read is scored, and records once Content has set the two reads against
      // each other, by which time the Site was reset.
      const before = service.markScored()
      assert.strictEqual(yield* service.reset(acme), 0)
      yield* service.recordEarlyRead({ site: acme, coverage: 0.7 }, before)
      assert.deepStrictEqual(yield* everythingKeptOf(storage, acme), { attempts: 0, earlyReads: 0, sites: 0 })
      // Another Site's count is its own.
      yield* service.recordEarlyRead({ site: news, coverage: 0.7 }, service.markScored())
      assert.strictEqual((yield* service.show(news)).earlyReads?.known, 1)
      yield* service.recordEarlyRead({ site: acme, coverage: 0.7 }, service.markScored())
      assert.deepStrictEqual(yield* service.earlyReads(acme), (yield* service.show(acme)).earlyReads)
      assert.strictEqual((yield* service.earlyReads(acme))?.known, 1)
    }).pipe(Effect.scoped))

  it.effect("keeps a Site's latest reset for an hour, for the early reads read before it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage)
      const before = service.markScored()
      yield* service.reset(acme)
      yield* later("59 minutes")
      yield* service.recordEarlyRead({ site: acme, coverage: 0.7 }, before)
      assert.isUndefined(yield* service.earlyReads(acme))
      // Past the hour, no recording begun before the reset can still come: the reset is no longer kept.
      yield* later("2 minutes")
      yield* service.recordEarlyRead({ site: acme, coverage: 0.7 }, before)
      assert.strictEqual((yield* service.earlyReads(acme))?.known, 1)
    }).pipe(Effect.scoped))

  it.effect("chooses the Mode to start in from a Site's attempts alone, whatever its early reads' table holds", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { probeShare: 0 })
      yield* recordAll(service, acme, "http", Array(20).fill("ok"))
      // A table that cannot be read fails what reads it, which the choice of Mode is not.
      yield* storage.sql`DROP TABLE playbook_early_reads`
      assert.instanceOf(yield* Effect.flip(service.earlyReads(acme)), Playbook.PlaybookFailed)
      assert.strictEqual(yield* service.startingMode(acme), "http")
    }).pipe(Effect.scoped))

  it.effect("forgets a Site's early reads with it, keeping the Site for forgetAfterMs from its latest early read", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      yield* recordAll(service, acme, "headless", ["ok"])
      yield* later("50 minutes")
      yield* service.recordEarlyRead({ site: acme, coverage: 0.7 }, service.markScored())
      yield* later("50 minutes")
      assert.deepStrictEqual(yield* everythingKeptOf(storage, acme), { attempts: 1, earlyReads: 1, sites: 1 })
      yield* later("10 minutes")
      assert.deepStrictEqual(yield* everythingKeptOf(storage, acme), { attempts: 0, earlyReads: 0, sites: 0 })
      assert.isUndefined((yield* service.show(acme)).earlyReads)
    }).pipe(Effect.scoped))

  it.effect("gives the Mode the settings pin a Site's attempts to start in, which a reset keeps", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({ pinnedModes: { "acme.example": "headless", "127.0.0.1": "http" } })
      yield* recordAll(service, acme, "http", ["blocked"])
      assert.strictEqual((yield* service.show(acme)).pinnedMode, "headless")
      assert.strictEqual((yield* service.show(Site.Site.make("127.0.0.1"))).pinnedMode, "http")
      assert.strictEqual((yield* service.show(news)).pinnedMode, undefined)
      yield* service.reset(acme)
      assert.strictEqual((yield* service.show(acme)).pinnedMode, "headless")
    }).pipe(Effect.scoped))

  it.effect("refuses a pin on anything but a Site, naming the Site of a host", () =>
    Effect.gen(function*() {
      const cases = [
        ["shop.acme.example", "shop.acme.example is not a Site; its Site is acme.example"],
        ["Acme.example", "Acme.example is not a Site; its Site is acme.example"],
        ["acme.example:8080", "acme.example:8080 is not a Site; its Site is acme.example"],
        ["acme.example/deals", "acme.example/deals is not a host name"],
        ["", " is not a host name"],
        ["two words", "two words is not a host name"],
        ["@acme.example", "@acme.example is not a host name"]
      ] as const
      for (const [key, reason] of cases) {
        const error = yield* Effect.flip(playbooks({ pinnedModes: { [key]: "http" } }))
        assert.instanceOf(error, Playbook.InvalidPlaybookSettings, key)
        assert.strictEqual(error.reason, reason, key)
      }
    }).pipe(Effect.scoped))

  it.effect("forgets a Site with no attempt for forgetAfterMs, removing it from Storage, and only it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      yield* recordAll(service, acme, "http", ["ok", "blocked"])
      yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs: 1_000 })
      yield* later("20 minutes")
      yield* recordAll(service, news, "headless", ["ok"])
      // The Playbooks look once a minute, from their start.
      yield* later("39 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 3, sites: 1 })
      yield* later("1 minute")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
      assert.deepStrictEqual(yield* service.show(acme), {
        site: acme,
        pinnedMode: undefined,
        modes: {},
        checks: undefined,
        earlyReads: undefined
      })
      assert.deepStrictEqual(yield* keptOf(storage, news), { attempts: 1, sites: 1 })
      yield* later("20 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, news), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("waits to forget a Site while the file system could not hold the log of its removal beside the floor, and forgets it once it can", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      // Short of the pages a removal writes, beside what a removal leaves of
      // the floor on the file system.
      const kept = Storage.keptBesideRemoval(floorBytes, Storage.writtenBytesOfRemoval(Site.maxSiteBytes))
      const { set, room } = yield* setRoom(storage, { fileSystem: kept, database: 0 })
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour }, yield* floorFor(floorBytes, room))
      yield* service.record({ site: acme, mode: "http", verdict: "ok" })
      yield* later("61 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 1, sites: 1 })
      yield* Ref.set(set, { fileSystem: 100_000_000, database: 0 })
      yield* later("1 minute")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("waits to forget a Site while the room the items running keep, or a file being written, would be spent, and forgets it once that ends", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const floorBytes = 2 ** 20
      const kept = Storage.keptBesideRemoval(floorBytes, Storage.writtenBytesOfRemoval(Site.maxSiteBytes))
      const item = Storage.writtenBytesOfValue(0)
      // What removing a Site of 3 attempts writes, as the Playbooks count it.
      const removal = Storage.writtenBytesOfScatteredRows(4 * (Buffer.byteLength(acme) + 64), 4)
      // One item running, in the job queue's tables.
      yield* storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'running', 0)`
      yield* storage.sql`INSERT INTO job_items (job_id, position, status, lease, lease_expires_at)
        VALUES ('j', 0, 'running', 'live', 0)`
      const { set, room } = yield* setRoom(storage, { fileSystem: removal + kept + item - 1, database: 0 })
      const floor = yield* floorFor(floorBytes, room)
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour }, floor)
      yield* recordAll(service, acme, "http", ["ok", "blocked", "ok"])
      yield* later("61 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 3, sites: 1 })
      // The item ended: room without it, short of a file of 1,000 bytes being written.
      yield* storage.sql`DELETE FROM job_items`
      yield* Ref.set(set, { fileSystem: removal + kept + 1_000 - 1, database: 0 })
      const writing = yield* Scope.make()
      yield* floor.pending.hold(() => Effect.succeed(1_000)).pipe(Scope.provide(writing))
      yield* later("1 minute")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 3, sites: 1 })
      // The file written: the Site is forgotten.
      yield* Scope.close(writing, Exit.void)
      yield* later("1 minute")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("keeps a Site for forgetAfterMs from its latest attempt, in any Mode", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      yield* recordAll(service, acme, "http", ["ok"])
      yield* later("50 minutes")
      yield* recordAll(service, acme, "headless", ["blocked"])
      yield* later("50 minutes")
      // Both Modes' attempts stay while the latest is recent.
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 2, sites: 1 })
      yield* later("10 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("learns a forgotten Site again from its next attempts, as it learns a new one, keeping its pin", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({ pinnedModes: { "acme.example": "headless" }, forgetAfterMs: hour })
      yield* recordAll(service, acme, "http", ["blocked", "blocked"])
      yield* service.record({ site: acme, mode: "headless", verdict: "ok", clearedAfterMs: 1_000 })
      yield* later("61 minutes")
      yield* recordAll(service, acme, "http", ["ok"])
      assert.deepStrictEqual(yield* service.show(acme), {
        site: acme,
        pinnedMode: "headless",
        modes: { http: { attempts: 1, succeeded: 1, successRate: 1 } },
        checks: undefined,
        earlyReads: undefined
      })
    }).pipe(Effect.scoped))

  it.effect("forgets a Site in its own look, never in an attempt's recording", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      yield* later("30 seconds")
      yield* recordAll(service, acme, "http", ["ok"])
      // Past acme.example's time, but before the next look: recording another
      // Site's attempt, as a Fetch does, leaves it to that look.
      yield* later("60 minutes")
      yield* recordAll(service, news, "http", ["ok"])
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 1, sites: 1 })
      yield* later("30 seconds")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
      assert.deepStrictEqual(yield* keptOf(storage, news), { attempts: 1, sites: 1 })
    }).pipe(Effect.scoped))

  it.effect("forgets more Sites at once than one transaction takes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      const sites = Array.from({ length: 250 }, (_, index) => Site.Site.make(`site${index}.example`))
      for (const site of sites) yield* recordAll(service, site, "http", ["ok"])
      yield* later("61 minutes")
      const [left] = yield* storage.sql`SELECT
        (SELECT COUNT(*) FROM playbook_attempts) AS attempts,
        (SELECT COUNT(*) FROM playbook_sites) AS sites`
      assert.deepStrictEqual(left, { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("logs a look that fails, goes on learning, and forgets at the next look that can", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The Playbooks could not forget the Sites with no recent attempt")
      const storage = yield* memoryStorage
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour }).pipe(Effect.provide(warnings.logger))
      yield* recordAll(service, acme, "http", ["ok"])
      // Something else on the database refuses every removal of a Site.
      yield* storage.sql`CREATE TEMP TRIGGER refuse BEFORE DELETE ON playbook_sites
        BEGIN SELECT RAISE(ABORT, 'refused'); END`
      yield* later("61 minutes")
      assert.isAtLeast(yield* warnings.count, 1)
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 1, sites: 1 })
      yield* recordAll(service, news, "http", ["ok"])
      assert.strictEqual((yield* service.show(news)).modes.http?.attempts, 1)
      yield* storage.sql`DROP TRIGGER refuse`
      yield* later("1 minute")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("forgets nothing more once Storage finds a newer Engine's version of the database", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const counted = countingStatements(storage)
      const passes = passesOf("Playbooks.forget")
      // Forked from the case's own scope, so that a failure before its close below closes it too.
      const forgetting = yield* Scope.fork(yield* Scope.Scope)
      yield* Playbook.layer().pipe(
        Layer.provide(Layer.succeed(Storage.Storage, counted.storage)),
        Layer.buildWithScope(forgetting),
        Effect.provide(passes.layer)
      )
      // Its first look for Sites to forget, as it opens, and then its next a minute on, each counted once it has ended.
      yield* later("1 second")
      yield* passes.ended(1)
      const first = yield* counted.statements
      assert.isAbove(first, 0)
      yield* later("1 minute")
      yield* passes.ended(2)
      const second = yield* counted.statements
      assert.isAbove(second, first)
      yield* findNewer(directory, storage)
      yield* later("10 minutes")
      // Closed, so that any look it had begun has ended before the count is read.
      yield* Scope.close(forgetting, Exit.void)
      assert.strictEqual(yield* counted.statements, second)
      assert.strictEqual(passes.count(), 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("records, resets and reads nothing once a newer Engine has migrated the database", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const service = yield* openPlaybooks(storage)
      yield* recordAll(service, acme, "http", ["ok"])
      yield* migrateAsNewer(directory)
      assertRefusedForNewer(
        yield* Effect.exit(service.record({ site: acme, mode: "headless", verdict: "ok" })),
        "A recording"
      )
      assertRefusedForNewer(yield* Effect.exit(service.reset(acme)), "A reset")
      assertRefusedForNewer(yield* Effect.exit(service.show(acme)), "A read")
      assert.deepStrictEqual(readAsNewer(directory, "SELECT site, mode, verdict FROM playbook_attempts"), [
        { site: acme, mode: "http", verdict: "ok" }
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("never waits for another Engine's write lock in a look that finds nothing to forget", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The Playbooks could not forget the Sites with no recent attempt")
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const onDisk = Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const storage = yield* onDisk
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour }).pipe(Effect.provide(warnings.logger))
      yield* recordAll(service, acme, "http", ["ok"])
      // Storage empties its write-ahead log within a minute, so that its
      // checkpoints after that, with nothing written, never wait either.
      yield* later("1 minute")
      // Another connection, which runs no checkpoint of its own and writes
      // nothing as it opens, holds the write lock, as another Engine's job
      // queue or Playbooks do in each of their transactions.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      // Each of the 58 looks until acme.example's time finds nothing to
      // forget, so takes no write lock: had one waited, it would have given
      // up after Storage's wait for a lock, which the 58 minutes pass, and
      // warned.
      yield* later("58 minutes")
      assert.strictEqual(yield* warnings.count, 0)
      other.exec("ROLLBACK")
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("logs a look another Engine's lock keeps from forgetting, fails no recording, and forgets at the next look", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("The Playbooks could not forget the Sites with no recent attempt")
      const directory = yield* newStateDirectory
      const onDisk = Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const storage = yield* onDisk
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour }).pipe(Effect.provide(warnings.logger))
      yield* recordAll(service, acme, "http", ["ok"])
      yield* later("59 minutes")
      // Another Engine holds the write lock for longer than a statement
      // waits, as acme.example's time comes.
      const other = yield* onDisk
      yield* other.sql`BEGIN IMMEDIATE`
      yield* later("1 minute")
      assert.strictEqual(yield* warnings.count, 0)
      yield* later(Storage.lockWait)
      assert.strictEqual(yield* warnings.count, 1)
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 1, sites: 1 })
      yield* other.sql`ROLLBACK`
      // The Playbooks go on: a recording, as a Fetch makes, and the next
      // look, which forgets acme.example.
      yield* recordAll(service, news, "http", ["ok"])
      yield* later("1 minute")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
      assert.strictEqual((yield* service.show(news)).modes.http?.attempts, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails a recording with PlaybookFailed once another Engine's lock outlasts its wait, and records the next", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const service = yield* openPlaybooks(storage, { forgetAfterMs: hour })
      // Another Engine holds the write lock for longer than a statement
      // waits. The Fetch logs the failure and returns its page
      // (`FetcherCrashes.integration.test.ts`).
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const recording = yield* Effect.forkScoped(Effect.flip(recordAll(service, acme, "http", ["ok"])))
      yield* later(Storage.lockWait)
      const error = yield* Fiber.join(recording)
      assert.instanceOf(error, Playbook.PlaybookFailed)
      assert.isTrue(error.locked)
      other.exec("ROLLBACK")
      yield* recordAll(service, acme, "http", ["ok"])
      assert.strictEqual((yield* service.show(acme)).modes.http?.attempts, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("forgets by the shortest setting of the Engines that share a database", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const keeping = yield* openPlaybooks(storage, { forgetAfterMs: 10 * hour })
      // Another Engine on the same database, which forgets after an hour.
      yield* openPlaybooks(storage, { forgetAfterMs: hour })
      yield* recordAll(keeping, acme, "http", ["ok"])
      yield* later("59 minutes")
      assert.strictEqual((yield* keeping.show(acme)).modes.http?.attempts, 1)
      yield* later("2 minutes")
      assert.deepStrictEqual((yield* keeping.show(acme)).modes, {})
    }).pipe(Effect.scoped))

  it.effect("keeps a Site whose attempts came before its database knew their times as one attempted then", () =>
    Effect.gen(function*() {
      // A database at the version before the step that keeps each Site's
      // latest attempt, with a Site attempted then.
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 5))
      yield* storage.sql`INSERT INTO playbook_attempts (site, mode, verdict) VALUES ('acme.example', 'http', 'ok')`
      yield* later("5 hours")
      yield* Storage.migrate(Storage.migrations).pipe(Effect.provideService(SqlClient.SqlClient, storage.sql))
      yield* openPlaybooks(storage, { forgetAfterMs: hour })
      yield* later("59 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 1, sites: 1 })
      yield* later("2 minutes")
      assert.deepStrictEqual(yield* keptOf(storage, acme), { attempts: 0, sites: 0 })
    }).pipe(Effect.scoped))

  it.effect("forgets after 30 days by default, and takes any whole number of milliseconds from 0", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* Schema.decodeEffect(Playbook.PlaybookSettings)({})).forgetAfterMs, 30 * 24 * hour)
      for (const forgetAfterMs of [-1, 2.5, Infinity, Number.NaN]) {
        const error = yield* Effect.flip(playbooks({ forgetAfterMs }))
        assert.instanceOf(error, Playbook.InvalidPlaybookSettings, String(forgetAfterMs))
      }
      for (const forgetAfterMs of [0, Number.MAX_SAFE_INTEGER]) yield* playbooks({ forgetAfterMs })
    }).pipe(Effect.scoped))

  it.effect("starts a Site in headless until 18 of its latest 20 attempts in http succeeded, then in http", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({ probeShare: 0 })
      assert.strictEqual(yield* service.startingMode(acme), "headless")
      // Successes in headless teach nothing of http.
      yield* recordAll(service, acme, "headless", Array(20).fill("ok"))
      yield* recordAll(service, acme, "http", Array(17).fill("ok"))
      assert.strictEqual(yield* service.startingMode(acme), "headless")
      yield* recordAll(service, acme, "http", ["ok"])
      assert.strictEqual(yield* service.startingMode(acme), "http")
      // Two failures among the latest 20 still start in http; a third, which
      // pushes out an older success, does not.
      yield* recordAll(service, acme, "http", ["blocked", "empty"])
      assert.strictEqual(yield* service.startingMode(acme), "http")
      yield* recordAll(service, acme, "http", ["challenge"])
      assert.deepStrictEqual((yield* service.show(acme)).modes.http, {
        attempts: 20,
        succeeded: 17,
        successRate: 17 / 20
      })
      assert.strictEqual(yield* service.startingMode(acme), "headless")
      assert.strictEqual(yield* service.startingMode(news), "headless")
    }).pipe(Effect.scoped))

  it.effect("counts an http page that shows fewer than 500 characters as no success, and such a page in a browser Mode by its Verdict", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({ probeShare: 0 })
      const record = (mode: ResolvedMode, shownCharacters: number) =>
        service.record({ site: acme, mode, verdict: "ok", shownCharacters })
      yield* Effect.forEach(Array.from({ length: 18 }), () => record("http", 499), { discard: true })
      yield* Effect.forEach(Array.from({ length: 3 }), () => record("headless", 12), { discard: true })
      // Its Verdict `ok` teaches nothing of http, which would return the same near-empty page.
      assert.deepStrictEqual((yield* service.show(acme)).modes, {
        http: { attempts: 18, succeeded: 0, successRate: 0 },
        headless: { attempts: 3, succeeded: 3, successRate: 1 }
      })
      assert.strictEqual(yield* service.startingMode(acme), "headless")
      // From 500 on, and for an attempt with no count, as a PDF's, the Verdict counts.
      yield* Effect.forEach(Array.from({ length: 17 }), () => record("http", 500), { discard: true })
      yield* recordAll(service, acme, "http", ["ok"])
      assert.deepStrictEqual((yield* service.show(acme)).modes.http, {
        attempts: 20,
        succeeded: 18,
        successRate: 0.9
      })
      assert.strictEqual(yield* service.startingMode(acme), "http")
      // Two more near-empty pages push out the two oldest, which were near-empty too; a third pushes out a success.
      yield* record("http", 0)
      assert.strictEqual(yield* service.startingMode(acme), "http")
      yield* record("http", 0)
      assert.strictEqual(yield* service.startingMode(acme), "http")
      yield* record("http", 0)
      assert.strictEqual(yield* service.startingMode(acme), "headless")
    }).pipe(Effect.scoped))

  it.effect("counts an attempt kept before its page's characters were, by its Verdict alone", () =>
    Effect.gen(function*() {
      // A database at the version before the step that keeps what each attempt's page showed.
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 9))
      yield* Effect.forEach(
        Array.from({ length: 18 }),
        () => storage.sql`INSERT INTO playbook_attempts (site, mode, verdict) VALUES ('acme.example', 'http', 'ok')`,
        {
          discard: true
        }
      )
      yield* Storage.migrate(Storage.migrations).pipe(Effect.provideService(SqlClient.SqlClient, storage.sql))
      const service = yield* openPlaybooks(storage, { probeShare: 0 })
      assert.deepStrictEqual((yield* service.show(acme)).modes.http, { attempts: 18, succeeded: 18, successRate: 1 })
      assert.strictEqual(yield* service.startingMode(acme), "http")
    }).pipe(Effect.scoped))

  it.effect("refuses a count of characters that is not a whole number from 0", () =>
    Effect.gen(function*() {
      const service = yield* playbooks()
      for (const shownCharacters of [-1, 2.5]) {
        const error = yield* Effect.flip(service.record({ site: acme, mode: "http", verdict: "ok", shownCharacters }))
        assert.instanceOf(error, Playbook.PlaybookFailed, String(shownCharacters))
      }
      assert.deepStrictEqual((yield* service.show(acme)).modes, {})
    }).pipe(Effect.scoped))

  it.effect("probes the Mode just cheaper than the one a Site is expected to succeed in, by its share of requests", () =>
    Effect.gen(function*() {
      const always = yield* playbooks({ probeShare: 1 })
      assert.strictEqual(yield* always.startingMode(acme), "http")
      // Nothing is cheaper than http.
      yield* recordAll(always, acme, "http", Array(18).fill("ok"))
      assert.strictEqual(yield* always.startingMode(acme), "http")

      const byDefault = yield* playbooks()
      const draws = 4_000
      let probes = 0
      for (let draw = 0; draw < draws; draw++) {
        if ((yield* byDefault.startingMode(news)) === "http") probes++
      }
      // One in 20 by default: 200 expected, and 150 to 250 is more than
      // five standard deviations either side.
      assert.isAbove(probes, 150)
      assert.isBelow(probes, 250)
    }).pipe(Effect.scoped, Random.withSeed("probes")))

  it.effect("starts a pinned Site in its pinned Mode, headed among them, never probing it", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({
        probeShare: 1,
        pinnedModes: { "acme.example": "headless", "example-news.co.uk": "http", "example.com": "headed" }
      })
      yield* recordAll(service, acme, "http", Array(20).fill("ok"))
      yield* recordAll(service, news, "http", Array(20).fill("blocked"))
      assert.strictEqual(yield* service.startingMode(acme), "headless")
      assert.strictEqual(yield* service.startingMode(news), "http")
      assert.strictEqual(yield* service.startingMode(Site.Site.make("example.com")), "headed")
      // Read from the settings alone, for a Site with attempts or without.
      assert.deepStrictEqual(
        [acme, news, Site.Site.make("example.com"), Site.Site.make("other.example")].map(service.pinnedMode),
        ["headless", "http", "headed", undefined]
      )
    }).pipe(Effect.scoped))

  it.effect("never starts a Site in headed unless it is pinned there, whatever its attempts there taught", () =>
    Effect.gen(function*() {
      const service = yield* playbooks({ probeShare: 0 })
      yield* recordAll(service, acme, "headless", Array(20).fill("blocked"))
      yield* recordAll(service, acme, "headed", Array(20).fill("ok"))
      assert.strictEqual(yield* service.startingMode(acme), "headless")
    }).pipe(Effect.scoped))

  it.effect("probes one request in 20 by default, and takes any share from 0 to 1", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* Schema.decodeEffect(Playbook.PlaybookSettings)({})).probeShare, 1 / 20)
      for (const probeShare of [-0.1, 1.5, Infinity, Number.NaN]) {
        const error = yield* Effect.flip(playbooks({ probeShare }))
        assert.instanceOf(error, Playbook.InvalidPlaybookSettings, String(probeShare))
      }
      for (const probeShare of [0, 0.25, 1]) yield* playbooks({ probeShare })
    }).pipe(Effect.scoped))

  // A model of what the Playbook keeps: each Mode's latest 20 attempts.
  it.effect.prop(
    "gives, for any attempts, the success rate of the latest 20 in each Mode",
    [Schema.Array(Schema.Struct({ mode: ResolvedMode, verdict: Verdict }))],
    ([attempts]) =>
      Effect.gen(function*() {
        const service = yield* playbooks()
        for (const { mode, verdict } of attempts) yield* service.record({ site: acme, mode, verdict })
        const { modes } = yield* service.show(acme)
        for (const mode of ResolvedMode.literals) {
          const kept = attempts.filter((attempt) => attempt.mode === mode).slice(-Playbook.attemptsKept)
          const succeeded = kept.filter((attempt) => attempt.verdict === "ok").length
          assert.deepStrictEqual(
            modes[mode],
            kept.length === 0 ? undefined : { attempts: kept.length, succeeded, successRate: succeeded / kept.length },
            mode
          )
        }
      }).pipe(Effect.scoped)
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Playbooks, on disk", (it) => {
  it.effect(
    "writes no more to the log as it forgets Sites whose attempts lie apart than it counts for their removal",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        // 300 Sites of 60 attempts each, in Modes of 20, recorded in turns, so
        // that each Site's attempts lie apart in their table.
        yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 17999)
        INSERT INTO playbook_attempts (site, mode, verdict)
        SELECT 'site' || printf('%03d', i % 300) || '.test',
          CASE (i / 300) / 20 WHEN 0 THEN 'http' WHEN 1 THEN 'headless' ELSE 'headed' END, 'ok' FROM n`
        yield* storage.sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 299)
        INSERT INTO playbook_sites (site, last_attempt_at) SELECT 'site' || printf('%03d', i) || '.test', 0 FROM n`
        // The log's growth in each of the Playbooks' transactions, never folded back.
        yield* storage.sql.unsafe("PRAGMA wal_autocheckpoint = 0")
        yield* storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
        const logFile = join(directory, `${Storage.databaseFile}-wal`)
        const logBytes = () => statSync(logFile, { throwIfNoEntry: false })?.size ?? 0
        let most = 0
        const measured = new Proxy(storage.sql, {
          get: (target, property, receiver) =>
            property === "withTransaction"
              ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.suspend(() => {
                  const before = logBytes()
                  return target.withTransaction(effect).pipe(
                    Effect.tap(() => Effect.sync(() => (most = Math.max(most, logBytes() - before))))
                  )
                })
              : Reflect.get(target, property, receiver)
        })
        yield* openPlaybooks(Storage.Storage.of({ sql: measured, newer: Storage.neverNewer }), { forgetAfterMs: 0 })
        yield* Effect.repeat(
          storage.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM playbook_sites`,
          { until: ([row]) => row?.n === 0, schedule: Schedule.spaced("20 millis") }
        ).pipe(Effect.timeout("20 seconds"))
        // What one removal of 5 Sites is counted to write: their 305 rows.
        const bytes = 305 * (Buffer.byteLength("site000.test") + 64)
        assert.isAtMost(most, Storage.writtenBytesOfScatteredRows(bytes, 305))
        // More than a removal of rows that lie together is counted to write.
        assert.isAbove(most, Storage.writtenBytesOfRemoval(bytes))
      }).pipe(Effect.scoped),
    30_000
  )

  it.effect("keeps what they learned in the state directory from one Engine to the next", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const open = Playbook.layer().pipe(
        Layer.provide(Storage.layer(directory)),
        Layer.build,
        Effect.map(Context.get(Playbook.Playbooks))
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const service = yield* open
        yield* service.record({ site: acme, mode: "http", verdict: "ok", clearedAfterMs: 1_200 })
      }))
      const service = yield* open
      const playbook = yield* service.show(acme)
      assert.deepStrictEqual(playbook.modes, { http: { attempts: 1, succeeded: 1, successRate: 1 } })
      assert.deepStrictEqual(playbook.checks, { cleared: 1, medianMs: 1_200, longestMs: 1_200 })
    }).pipe(Effect.scoped))
})
