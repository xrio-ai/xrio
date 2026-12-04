// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Redacted,
  Ref,
  References,
  Schema
} from "effect"
import { TestClock } from "effect/testing"
import { DatabaseSync } from "node:sqlite"
import { CrawlWebhook, JobId, webhookDeliveryId } from "xrio-contract"
import * as JobQueue from "../src/JobQueue.ts"
import { maxSiteBytes } from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import * as WebhookOutbox from "../src/WebhookOutbox.ts"
import { assertRefusedForNewer, migrateAsNewer, readAsNewer } from "./NewerEngine.ts"
import { floorFor, setRoom } from "./SmallDisk.ts"

/** A secret in the Standard Webhooks form, of 32 bytes. */
const secretText = `whsec_${Buffer.alloc(32, 7).toString("base64")}`

/** Another secret in the same form. */
const otherSecretText = `whsec_${Buffer.alloc(32, 9).toString("base64")}`

/** A Crawl's webhook to `url`, sent the kinds `events` names, every kind when none, signed with `secret`. */
const webhookOf = (url: string, events?: ReadonlyArray<string>, secret = secretText) =>
  Schema.decodeUnknownSync(CrawlWebhook)({ url, secret, ...(events === undefined ? {} : { events }) })

/** Storage in memory, open until the scope closes. */
const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** An outbox on `storage`, as one Engine's, open until the scope closes. */
const outboxOn = (storage: Storage.Storage["Service"], options?: WebhookOutbox.WebhookOutboxOptions) =>
  WebhookOutbox.layer(options).pipe(
    Layer.provide(Layer.succeed(Storage.Storage, storage)),
    Layer.build,
    Effect.map(Context.get(WebhookOutbox.WebhookOutbox))
  )

/** A job of `kind` kept in `storage`, running. */
const addJob = (storage: Storage.Storage["Service"], id: string, kind = "crawl") =>
  Effect.as(
    storage.sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES (${id}, ${kind}, 'running', 0)`,
    JobId.make(id)
  )

/** Events of `job`, numbered after its last, of the job queue's `types`. */
const addEvents = (storage: Storage.Storage["Service"], job: JobId, types: ReadonlyArray<string>) =>
  Effect.forEach(types, (type) =>
    storage.sql`INSERT INTO job_events (job_id, sequence, type, position)
      VALUES (${job}, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM job_events WHERE job_id = ${job}), ${type},
        ${type === "ItemEnded" ? 0 : null})`, { discard: true })

/** A Crawl's progress, `fields` and the rest as a Crawl's that has sent nothing. */
const progressWith = (fields: Partial<WebhookOutbox.Progress>): WebhookOutbox.Progress => ({
  settledThrough: 0,
  givenUp: 0,
  givenUpAt: undefined,
  unreadable: false,
  pending: false,
  ...fields
})

/** The jobs and event numbers of `deliveries`. */
const placesOf = (deliveries: ReadonlyArray<WebhookOutbox.Delivery>) =>
  deliveries.map((delivery) => [delivery.job, delivery.sequence])

/** Which of the database's files in `directory` hold `text`. */
const filesHolding = (directory: string, text: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const holding: Array<string> = []
    for (const name of [Storage.databaseFile, `${Storage.databaseFile}-wal`, `${Storage.databaseFile}-shm`]) {
      const file = path.join(directory, name)
      if (!(yield* fileSystem.exists(file))) continue
      if (Buffer.from(yield* fileSystem.readFile(file)).includes(text)) holding.push(name)
    }
    return holding
  })

describe("WebhookOutbox, keeping a webhook", () => {
  it.effect("keeps a Crawl's webhook beside its job, its secret once, and refuses a job that is no Crawl or none", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const crawl = yield* addJob(storage, "c")
      const batch = yield* addJob(storage, "b", "batch")
      yield* outbox.keep(crawl, webhookOf("https://receiver.test/hook?token=t", ["crawlPageEnded", "jobEnded"]))
      assert.deepStrictEqual(yield* storage.sql`SELECT job_id, url, events, secret FROM crawl_webhooks`, [{
        job_id: "c",
        url: "https://receiver.test/hook?token=t",
        events: JSON.stringify(["crawlPageEnded", "jobEnded"]),
        secret: secretText
      }])
      assert.deepStrictEqual(
        yield* storage.sql`SELECT job_id, sent_through, tries, given_up_at FROM webhook_deliveries`,
        [{ job_id: "c", sent_through: 0, tries: 0, given_up_at: null }]
      )
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(crawl)),
        progressWith({})
      )

      for (const job of [batch, JobId.make("missing")]) {
        const refused = yield* Effect.flip(outbox.keep(job, webhookOf("https://receiver.test/")))
        assert.strictEqual(refused._tag, "JobNotFound")
        assert.deepStrictEqual(yield* storage.sql`SELECT job_id FROM crawl_webhooks WHERE job_id = ${job}`, [])
        assert.deepStrictEqual(yield* storage.sql`SELECT job_id FROM webhook_deliveries WHERE job_id = ${job}`, [])
      }
      // A second webhook for the same Crawl, which no submit makes, is refused, and its reason holds no secret.
      const twice = yield* Effect.flip(outbox.keep(crawl, webhookOf("https://other.test/")))
      assert.strictEqual(twice._tag, "WebhookOutboxFailed")
      assert.notInclude(String(twice), secretText.slice("whsec_".length))
      assert.deepStrictEqual(yield* storage.sql`SELECT url FROM crawl_webhooks`, [{
        url: "https://receiver.test/hook?token=t"
      }])
    }).pipe(Effect.scoped))
})

describe("WebhookOutbox, its lease", () => {
  it.effect("refuses a lease shorter than 1 second or longer than 1 day, as the outbox is built", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      assert.deepStrictEqual(
        [Duration.toMillis(WebhookOutbox.minWebhookLease), Duration.toMillis(WebhookOutbox.maxWebhookLease)],
        [1_000, 86_400_000]
      )
      for (const lease of [0, -1, 999, 86_400_001, 1e19, Duration.infinity] as const) {
        const refused = yield* Effect.flip(outboxOn(storage, { lease }))
        assert.strictEqual(refused._tag, "InvalidWebhookLease")
      }
      for (const lease of ["1 second", "1 day"] as const) {
        const outbox = yield* outboxOn(storage, { lease })
        assert.deepStrictEqual(yield* outbox.take(1), [])
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a longest try under 1 millisecond or longer than half the lease, in whole milliseconds, and takes half the lease by default", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      for (const longestTry of [0, -1, 0.5, 501, 1_000, 1_001, Duration.infinity] as const) {
        const refused = yield* Effect.flip(outboxOn(storage, { lease: "1 second", longestTry }))
        assert.strictEqual(refused._tag, "InvalidWebhookLease")
      }
      // Compared as `begin` uses them: a lease of 1,000.5 milliseconds is 1,000, and a longest try of 500.5 is 501.
      for (const longestTry of [1_000.5, 500.5] as const) {
        const refused = yield* Effect.flip(outboxOn(storage, { lease: 1_000.5, longestTry }))
        assert.strictEqual(refused._tag, "InvalidWebhookLease")
      }
      for (const longestTry of [1, 499.5, 500] as const) {
        const outbox = yield* outboxOn(storage, { lease: "1 second", longestTry })
        assert.strictEqual(Duration.toMillis(outbox.longestTry), Math.ceil(longestTry))
      }
      assert.strictEqual(Duration.toMillis((yield* outboxOn(storage)).longestTry), 30_000)
      assert.strictEqual(Duration.toMillis((yield* outboxOn(storage, { lease: "1 second" })).longestTry), 500)
      assert.strictEqual(Duration.toMillis((yield* outboxOn(storage, { lease: 1_001 })).longestTry), 500)
    }).pipe(Effect.scoped))

  it.effect("begins a try with the longest try it is built with, half the lease, until half the lease after the look", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: 1_000.5, longestTry: 499.5 })
      const [first, second] = yield* Effect.forEach(["a", "b"], (id) => addJob(storage, id))
      for (const job of [first!, second!]) {
        yield* outbox.keep(job, webhookOf("https://receiver.test/"))
        yield* addEvents(storage, job, ["ItemEnded"])
      }
      const lookedAt = yield* Clock.currentTimeMillis
      const [early, late] = yield* outbox.take(2)
      // It ends 1 millisecond before its lease does, when another Engine's look may take the delivery.
      yield* TestClock.adjust("499 millis")
      assert.deepStrictEqual(yield* outbox.begin(early!), Option.some(lookedAt + 999))
      // One that would end as its lease does is not begun.
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* outbox.begin(late!), Option.none())
    }).pipe(Effect.scoped))
})

describe("WebhookOutbox, giving out deliveries", () => {
  it.effect("gives out each Crawl's events in order, one at a time, each with its id and the webhook's", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      const webhook = webhookOf("https://receiver.test/hook")
      yield* outbox.keep(job, webhook)
      assert.deepStrictEqual(yield* outbox.take(10), [])
      yield* addEvents(storage, job, ["ItemEnded", "JobWaiting", "JobResumed", "ItemEnded", "JobEnded"])

      for (const sequence of [1, 2, 3, 4, 5]) {
        const [delivery, ...more] = yield* outbox.take(10)
        assert.deepStrictEqual(more, [])
        assert.isDefined(delivery)
        assert.strictEqual(delivery.sequence, sequence)
        assert.strictEqual(delivery.id, webhookDeliveryId(job, sequence))
        assert.strictEqual(delivery.tries, 0)
        assert.strictEqual(delivery.url, webhook.url)
        assert.strictEqual(Redacted.value(delivery.secret), secretText)
        // Its next is not given out while it is out.
        assert.deepStrictEqual(yield* outbox.take(10), [])
        assert.deepStrictEqual(yield* outbox.settle(delivery, "taken"), { _tag: "Taken" })
      }
      assert.deepStrictEqual(yield* outbox.take(10), [])
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 5 })
      )
    }).pipe(Effect.scoped))

  it.effect("passes over the events of kinds its webhook does not name, and reads them no more", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/", ["crawlWaiting", "jobEnded"]))
      yield* addEvents(storage, job, ["ItemEnded", "ItemEnded", "ItemEnded"])
      assert.deepStrictEqual(yield* outbox.take(10), [])
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 3 })
      )
      yield* addEvents(storage, job, ["ItemEnded", "JobWaiting", "ItemEnded", "JobEnded"])
      assert.isTrue(Option.getOrThrow(yield* outbox.progress(job)).pending)
      const [waiting] = yield* outbox.take(10)
      assert.strictEqual(waiting?.sequence, 5)
      // The page's end before it is passed over too, while it is out.
      assert.strictEqual(Option.getOrThrow(yield* outbox.progress(job)).settledThrough, 4)
      yield* outbox.settle(waiting!, "taken")
      const [ended] = yield* outbox.take(10)
      assert.strictEqual(ended?.sequence, 7)
      yield* outbox.settle(ended!, "taken")
      assert.deepStrictEqual(yield* outbox.take(10), [])
    }).pipe(Effect.scoped))

  it.effect("gives out one delivery of each Crawl, in turns, so one Crawl's holds no other's", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const first = yield* addJob(storage, "a")
      const second = yield* addJob(storage, "b")
      for (const job of [first, second]) {
        yield* outbox.keep(job, webhookOf("https://receiver.test/"))
        yield* addEvents(storage, job, ["ItemEnded", "ItemEnded", "ItemEnded"])
      }
      assert.deepStrictEqual(placesOf(yield* outbox.take(10)), [[first, 1], [second, 1]])
      // Neither is given out again while out; settled, each Crawl's next is due.
      assert.deepStrictEqual(yield* outbox.take(10), [])
      yield* TestClock.adjust("1 minute")
      const again = yield* outbox.take(10)
      assert.deepStrictEqual(placesOf(again), [[first, 1], [second, 1]])
      // The first's delivery stays out, as a slow receiver's would: the second's go on.
      yield* outbox.settle(again[1]!, "taken")
      yield* TestClock.adjust("1 second")
      const [secondNext, ...none] = yield* outbox.take(10)
      assert.deepStrictEqual(none, [])
      assert.deepStrictEqual(placesOf([secondNext!]), [[second, 2]])
      yield* outbox.settle(secondNext!, "taken")
      yield* outbox.settle(again[0]!, "taken")
      // Both due: the one given out longer ago first, whichever its id.
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(placesOf(yield* outbox.take(1)), [[first, 2]])
      assert.deepStrictEqual(placesOf(yield* outbox.take(1)), [[second, 3]])
    }).pipe(Effect.scoped))
})

describe("WebhookOutbox, turns", () => {
  it.effect("gives a Crawl kept later its turn after one whose last delivery went out before it was kept", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const older = yield* addJob(storage, "b")
      yield* outbox.keep(older, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, older, ["ItemEnded"])
      const [first] = yield* outbox.take(10)
      yield* outbox.settle(first!, "taken")
      yield* TestClock.adjust("10 seconds")
      // Its id sorts first, and it has never had a turn: its turn came as it was kept.
      const later = yield* addJob(storage, "a")
      yield* outbox.keep(later, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, later, ["ItemEnded"])
      yield* addEvents(storage, older, ["ItemEnded"])
      yield* TestClock.adjust("10 seconds")
      assert.deepStrictEqual(placesOf(yield* outbox.take(1)), [[older, 2]])
      assert.deepStrictEqual(placesOf(yield* outbox.take(1)), [[later, 1]])
    }).pipe(Effect.scoped))
})

describe("WebhookOutbox, what it cannot send", () => {
  it.effect("gives out none for a limit under 1", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded"])
      assert.deepStrictEqual(yield* outbox.take(0), [])
      assert.deepStrictEqual(yield* outbox.take(-1), [])
      assert.deepStrictEqual(placesOf(yield* outbox.take(1)), [[job, 1]])
    }).pipe(Effect.scoped))

  it.effect("marks a webhook kept in a form it cannot read, once, logging its job and none of what it holds, and gives out the others' in the same look", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      // Ids that sort before the readable Crawl's, so that each comes first in the look.
      const unreadableJobs = {
        a: storage.sql`secret = ${`whsec_short-${secretText.slice("whsec_".length)}`}`,
        b: storage.sql`events = '["crawlPageEnded"'`,
        c: storage.sql`events = '[]'`,
        d: storage.sql`events = '["crawlPageEnded", "crawlPageEnded"]'`,
        e: storage.sql`events = '["crawlPageEnded", "Other"]'`,
        f: storage.sql`events = '{"kind": "crawlPageEnded"}'`,
        // The job queue's name for a kind, which the outbox keeps by the webhook's.
        g: storage.sql`events = '["ItemEnded"]'`
      }
      const unreadable = yield* Effect.forEach(Object.keys(unreadableJobs), (id) => addJob(storage, id))
      const other = yield* addJob(storage, "z")
      for (const crawl of [...unreadable, other]) {
        yield* outbox.keep(crawl, webhookOf("https://receiver.test/"))
        yield* addEvents(storage, crawl, ["ItemEnded"])
      }
      for (const [job, change] of Object.entries(unreadableJobs)) {
        yield* storage.sql`UPDATE crawl_webhooks SET ${change} WHERE job_id = ${job}`
      }
      const lines: Array<string> = []
      const logger = Logger.make(({ fiber, message }) => {
        lines.push(JSON.stringify({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) }))
      })
      const logged = Effect.provide(Logger.layer([logger]))
      // A look of one passes them all to give out the readable Crawl's.
      assert.deepStrictEqual(placesOf(yield* outbox.take(1).pipe(logged)), [[other, 1]])
      assert.deepStrictEqual(lines.map((line) => JSON.parse(line).annotations.job), Object.keys(unreadableJobs))
      for (const line of lines) assert.notInclude(line, secretText.slice("whsec_".length))
      // Their later events, their ends among them, are not given out, nor logged again.
      for (const job of unreadable) yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      assert.deepStrictEqual(yield* outbox.take(10).pipe(logged), [])
      assert.strictEqual(lines.length, unreadable.length)
      for (const job of unreadable) {
        assert.deepStrictEqual(Option.getOrUndefined(yield* outbox.progress(job)), progressWith({ unreadable: true }))
      }
    }).pipe(Effect.scoped))
})

describe("WebhookOutbox, a failed delivery", () => {
  it.effect("is tried again after each named delay, then given up, and each later delivery is tried again before the next", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      const other = yield* addJob(storage, "d")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "ItemEnded", "JobEnded"])
      yield* outbox.keep(other, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, other, ["ItemEnded", "JobEnded"])
      assert.deepStrictEqual(WebhookOutbox.webhookRetryDelaysMs, [
        5_000,
        30_000,
        120_000,
        600_000,
        1_800_000,
        3_600_000,
        7_200_000
      ])
      assert.strictEqual(WebhookOutbox.maxWebhookTries, 8)
      assert.strictEqual(WebhookOutbox.webhookTriesAfterGiveUp, 3)
      // Fails each try of `sequence`, `allowed` of them, each at its time and not before, the other Crawl's going
      // on meanwhile, and gives what the last settled.
      const failEach = (sequence: number, allowed: number) =>
        Effect.gen(function*() {
          for (let tries = 0;; tries++) {
            const delivery = (yield* outbox.take(10)).find((given) => given.job === job)
            assert.isDefined(delivery)
            assert.deepStrictEqual([delivery.sequence, delivery.tries, delivery.triesAllowed], [
              sequence,
              tries,
              allowed
            ])
            const delay = tries + 1 < allowed ? WebhookOutbox.webhookRetryDelaysMs[tries] : undefined
            const settled = yield* outbox.settle(delivery, "failed")
            if (delay === undefined) return settled
            const now = yield* Clock.currentTimeMillis
            assert.deepStrictEqual(settled, { _tag: "Retrying", at: now + delay })
            yield* TestClock.adjust(delay - 1)
            const early = yield* outbox.take(10)
            assert.isFalse(early.some((given) => given.job === job))
            yield* Effect.forEach(early, (given) => outbox.settle(given, "taken"), { discard: true })
            yield* TestClock.adjust(1)
          }
        })
      assert.deepStrictEqual(yield* failEach(1, 8), { _tag: "GivenUp" })
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 1, givenUp: 1, givenUpAt: 1, pending: true })
      )
      // The next page's delivery is given out at once, and tried at once, after 5 and after 30 seconds, the
      // Crawl's end not before; then given up too.
      assert.deepStrictEqual(yield* failEach(2, 3), { _tag: "GivenUp" })
      // So is the Crawl's end: failed, the summary tells it from one taken.
      assert.deepStrictEqual(yield* failEach(3, 3), { _tag: "GivenUp" })
      assert.deepStrictEqual(yield* outbox.take(10), [])
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 3, givenUp: 3, givenUpAt: 3 })
      )
      assert.deepStrictEqual(Option.getOrUndefined(yield* outbox.progress(other)), progressWith({ settledThrough: 2 }))
    }).pipe(Effect.scoped))

  it.effect("sends the later deliveries a receiver takes after one it refused, each with all its tries once one is taken", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "ItemEnded", "ItemEnded", "JobEnded"])
      for (let tries = 0; tries < WebhookOutbox.maxWebhookTries; tries++) {
        const [refused] = yield* outbox.take(1)
        assert.strictEqual(refused?.sequence, 1)
        yield* outbox.settle(refused!, "failed")
        yield* TestClock.adjust("1 day")
      }
      const [second] = yield* outbox.take(1)
      assert.deepStrictEqual([second?.sequence, second?.triesAllowed], [2, 3])
      assert.deepStrictEqual(yield* outbox.settle(second!, "taken"), { _tag: "Taken" })
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 2, givenUp: 1, pending: true })
      )
      const [third] = yield* outbox.take(1)
      assert.deepStrictEqual([third?.sequence, third?.triesAllowed], [3, 8])
      yield* outbox.settle(third!, "taken")
      const [end] = yield* outbox.take(1)
      assert.deepStrictEqual([end?.sequence, end?.triesAllowed], [4, 8])
      yield* outbox.settle(end!, "taken")
      // Its end taken: one given up, none since the last taken.
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 4, givenUp: 1 })
      )
    }).pipe(Effect.scoped))

  it.effect("counts against nothing a lease that runs out before its try begins, however many times", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      // As an Engine that stops each time between giving the delivery out and beginning its try, more times than
      // it has tries.
      for (let lapse = 0; lapse < 3 * WebhookOutbox.maxWebhookTries; lapse++) {
        const [delivery, ...none] = yield* outbox.take(10)
        assert.deepStrictEqual(none, [])
        assert.deepStrictEqual([delivery?.sequence, delivery?.tries], [1, 0])
        yield* TestClock.adjust("1 second")
      }
      // An Engine that keeps running then sends it, with all its tries.
      const [delivery] = yield* outbox.take(10)
      assert.deepStrictEqual([delivery?.sequence, delivery?.tries, delivery?.triesAllowed], [1, 0, 8])
      assert.isTrue(Option.isSome(yield* outbox.begin(delivery!)))
      assert.deepStrictEqual(yield* outbox.settle(delivery!, "taken"), { _tag: "Taken" })
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 1, pending: true })
      )
    }).pipe(Effect.scoped))

  it.effect("counts a lease that runs out after its try began as a failed try, ended as the lease did", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      // As an Engine that stops each time after beginning its try.
      for (let tries = 0; tries < WebhookOutbox.maxWebhookTries; tries++) {
        const [delivery] = yield* outbox.take(10)
        assert.deepStrictEqual([delivery?.sequence, delivery?.tries], [1, tries])
        assert.isTrue(Option.isSome(yield* outbox.begin(delivery!)))
        yield* TestClock.adjust("1 second")
        // The look that finds its lease run out counts the try, which is tried again after its delay from then.
        const delay = WebhookOutbox.webhookRetryDelaysMs[tries]
        if (delay === undefined) break
        assert.deepStrictEqual(yield* outbox.take(10), [])
        yield* TestClock.adjust(delay - 1)
        assert.deepStrictEqual(yield* outbox.take(10), [])
        yield* TestClock.adjust(1)
      }
      // Its eighth try's lease run out, it is given up, and the Crawl's end is given out in the same look.
      const [end, ...none] = yield* outbox.take(10)
      assert.deepStrictEqual(none, [])
      assert.deepStrictEqual([end?.sequence, end?.tries, end?.triesAllowed], [2, 0, 3])
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* outbox.progress(job)),
        progressWith({ settledThrough: 1, givenUp: 1, givenUpAt: 1, pending: true })
      )
    }).pipe(Effect.scoped))

  it.effect("begins a try only while its lease is the delivery's and has not run out", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      const [late] = yield* outbox.take(1)
      yield* TestClock.adjust("1 second")
      assert.isTrue(Option.isNone(yield* outbox.begin(late!)))
      // Not begun, its lease counts against nothing: given out again, its old lease begins nothing.
      const [again] = yield* outbox.take(1)
      assert.deepStrictEqual([again?.sequence, again?.tries], [1, 0])
      assert.isTrue(Option.isNone(yield* outbox.begin(late!)))
      assert.isTrue(Option.isSome(yield* outbox.begin(again!)))
      yield* outbox.settle(again!, "taken")
      assert.isTrue(Option.isNone(yield* outbox.begin(again!)))
    }).pipe(Effect.scoped))

  it.effect("still makes the last try of a delivery whose Engine stopped between giving it out and sending it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      for (let tries = 0; tries < WebhookOutbox.maxWebhookTries - 1; tries++) {
        const [delivery] = yield* outbox.take(1)
        assert.isDefined(delivery)
        yield* outbox.settle(delivery, "failed")
        yield* TestClock.adjust("1 day")
      }
      // Given out for its last try, and its lease runs out unsent.
      const [unsent] = yield* outbox.take(1)
      assert.deepStrictEqual([unsent?.sequence, unsent?.tries], [1, 7])
      yield* TestClock.adjust("1 second")
      const [last] = yield* outbox.take(1)
      assert.deepStrictEqual([last?.sequence, last?.tries], [1, 7])
      assert.deepStrictEqual(yield* outbox.settle(last!, "failed"), { _tag: "GivenUp" })
    }).pipe(Effect.scoped))

  it.effect("goes back to the next try's count after a delivery is taken", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "ItemEnded"])
      const [first] = yield* outbox.take(1)
      yield* outbox.settle(first!, "failed")
      yield* TestClock.adjust(WebhookOutbox.webhookRetryDelaysMs[0]!)
      const [again] = yield* outbox.take(1)
      assert.strictEqual(again?.tries, 1)
      yield* outbox.settle(again!, "taken")
      const [next] = yield* outbox.take(1)
      assert.deepStrictEqual([next?.sequence, next?.tries], [2, 0])
    }).pipe(Effect.scoped))
})

describe("WebhookOutbox, between Engines", () => {
  it.effect("leaves a delivery to the Engine that took it until its lease runs out, and then to another", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const one = yield* outboxOn(storage)
      const another = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      yield* one.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      const [held] = yield* one.take(10)
      assert.strictEqual(held?.sequence, 1)
      // Its lease ends at the minute: not before.
      yield* TestClock.adjust(Duration.toMillis(WebhookOutbox.defaultWebhookLease) - 1)
      assert.deepStrictEqual(yield* another.take(10), [])
      yield* TestClock.adjust(1)
      const [taken] = yield* another.take(10)
      assert.deepStrictEqual([taken?.sequence, taken?.id], [1, held?.id])
      // The first Engine's late answer settles nothing.
      assert.deepStrictEqual(yield* one.settle(held!, "taken"), { _tag: "Lost" })
      assert.deepStrictEqual(yield* one.settle(held!, "failed"), { _tag: "Lost" })
      assert.deepStrictEqual(Option.getOrThrow(yield* one.progress(job)).settledThrough, 0)
      assert.deepStrictEqual(yield* another.settle(taken!, "taken"), { _tag: "Taken" })
      assert.deepStrictEqual(Option.getOrThrow(yield* one.progress(job)).settledThrough, 1)
    }).pipe(Effect.scoped))

  it.effect("settles a delivery whose lease ran out while no other Engine took it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded"])
      const [delivery] = yield* outbox.take(1)
      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(yield* outbox.settle(delivery!, "taken"), { _tag: "Taken" })
      assert.deepStrictEqual(yield* outbox.take(1), [])
    }).pipe(Effect.scoped))

  it.effect("keeps, gives out and settles nothing once a newer Engine has migrated the database, leaving a delivery given out to its lease", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      yield* outbox.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "ItemEnded"])
      const [delivery] = yield* outbox.take(1)
      assert.isDefined(delivery)
      const progress = "SELECT job_id, sent_through, tries, lease, lease_expires_at, begun FROM webhook_deliveries"
      const before = readAsNewer(directory, progress)
      yield* addJob(storage, "d")
      yield* migrateAsNewer(directory)
      assertRefusedForNewer(yield* Effect.exit(outbox.begin(delivery!)), "A try's start")
      assertRefusedForNewer(yield* Effect.exit(outbox.settle(delivery!, "taken")), "A settling")
      assertRefusedForNewer(yield* Effect.exit(outbox.take(1)), "A look")
      assertRefusedForNewer(
        yield* Effect.exit(outbox.keep(JobId.make("d"), webhookOf("https://receiver.test/"))),
        "A webhook's keeping"
      )
      // The delivery given out is still under its lease, which runs out for
      // the newer Engine to give it out again.
      assert.deepStrictEqual(readAsNewer(directory, progress), before)
      assert.deepStrictEqual(readAsNewer(directory, "SELECT job_id FROM crawl_webhooks"), [{ job_id: job }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts a lease once the claim holds the write lock, however long another connection held it", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const one = yield* outboxOn(storage, { lease: "1 second" })
      const another = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* one.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded"])
      // Another Engine's transaction holds the write lock for two seconds, past the lease.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const taking = yield* Effect.forkScoped(one.take(1))
      for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      yield* TestClock.adjust("2 seconds")
      other.exec("ROLLBACK")
      yield* TestClock.adjust("25 millis")
      const [held] = yield* Fiber.join(taking)
      assert.strictEqual(held?.sequence, 1)
      // Its lease runs a second from its claim, not from the call.
      assert.deepStrictEqual(yield* another.take(1), [])
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(placesOf(yield* another.take(1)), [[job, 1]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("counts a lease from when it is written, however long the look before it took", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const one = yield* outboxOn(storage, { lease: "1 second" })
      const another = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* one.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded"])
      // A look that takes 1.5 seconds after its first reading of the clock in milliseconds, as one over a long
      // backlog can. Only that reading steps it: the spans' readings in nanoseconds do not.
      const base = yield* Clock.Clock
      let offset = 0
      let scan = 0
      const wall = () => base.currentTimeMillisUnsafe() + offset
      const stepping: Clock.Clock = {
        currentTimeMillisUnsafe: wall,
        currentTimeMillis: Effect.sync(() => {
          const now = wall()
          offset += scan
          scan = 0
          return now
        }),
        currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration)
      }
      scan = 1_500
      const [held] = yield* one.take(1).pipe(Effect.provideService(Clock.Clock, stepping))
      assert.strictEqual(held?.sequence, 1)
      // At the look's end its lease still has a second to run.
      assert.deepStrictEqual(yield* another.take(1).pipe(Effect.provideService(Clock.Clock, stepping)), [])
    }).pipe(Effect.scoped))

  it.effect("counts every lease of a look from one reading of the clock at its end, so slow work after the first claim spends none of it", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const one = yield* outboxOn(storage, { lease: "1 second" })
      const another = yield* outboxOn(storage, { lease: "1 second" })
      // Ids in the look's order: a Crawl to claim, one whose webhook cannot be read, and one more to claim.
      const [first, unreadable, last] = yield* Effect.forEach(["a", "b", "c"], (id) => addJob(storage, id))
      for (const job of [first!, unreadable!, last!]) {
        yield* one.keep(job, webhookOf("https://receiver.test/"))
        yield* addEvents(storage, job, ["ItemEnded"])
      }
      yield* storage.sql`UPDATE crawl_webhooks SET events = '[]' WHERE job_id = ${unreadable!}`
      // The warning for the unreadable Crawl, after the first claim, takes 1.5 seconds, as slow work in a look can.
      const base = yield* Clock.Clock
      let offset = 0
      const wall = () => base.currentTimeMillisUnsafe() + offset
      const stepping: Clock.Clock = {
        currentTimeMillisUnsafe: wall,
        currentTimeMillis: Effect.sync(wall),
        currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration)
      }
      const slow = Logger.make(() => {
        offset += 1_500
      })
      const claimed = yield* one.take(2).pipe(
        Effect.provide(Logger.layer([slow])),
        Effect.provideService(Clock.Clock, stepping)
      )
      assert.deepStrictEqual(placesOf(claimed), [[first, 1], [last, 1]])
      assert.strictEqual(offset, 1_500)
      // As the look returns, the first claim's lease still has its second to run.
      assert.deepStrictEqual(yield* another.take(2).pipe(Effect.provideService(Clock.Clock, stepping)), [])
    }).pipe(Effect.scoped))

  it.effect("begins a try only while more than its longest time is left on its lease, so that it ends before it does", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage, { lease: "1 second", longestTry: "500 millis" })
      const [first, second] = yield* Effect.forEach(["a", "b"], (id) => addJob(storage, id))
      for (const job of [first!, second!]) {
        yield* outbox.keep(job, webhookOf("https://receiver.test/"))
        yield* addEvents(storage, job, ["ItemEnded"])
      }
      const [early, late] = yield* outbox.take(2)
      // At 400 milliseconds, 600 left: begun. At 600, 400 left: not, nor 1 millisecond before the lease's end.
      yield* TestClock.adjust("400 millis")
      assert.isTrue(Option.isSome(yield* outbox.begin(early!)))
      yield* TestClock.adjust("200 millis")
      assert.isTrue(Option.isNone(yield* outbox.begin(late!)))
      yield* TestClock.adjust("399 millis")
      assert.isTrue(Option.isNone(yield* outbox.begin(late!)))
      // At the lease's end the begun try is counted failed, and the one never begun counts against nothing.
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(
        (yield* outbox.take(2)).map((delivery) => [delivery.job, delivery.sequence, delivery.tries]),
        [[second, 1, 0]]
      )
    }).pipe(Effect.scoped))

  it.effect("ends a try its longest time after begin's reading of the clock, however long its commit took", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const one = yield* outboxOn(storage, { lease: "1 second", longestTry: "500 millis" })
      const another = yield* outboxOn(storage, { lease: "1 second", longestTry: "500 millis" })
      const job = yield* addJob(storage, "c")
      yield* one.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      const lookedAt = yield* Clock.currentTimeMillis
      const [held] = yield* one.take(1)
      yield* TestClock.adjust("400 millis")
      // A begin whose commit, after its reading of the clock, takes 300 milliseconds. Only that reading steps it:
      // the spans' readings in nanoseconds do not.
      const base = yield* Clock.Clock
      let offset = 0
      let commit = 300
      const wall = () => base.currentTimeMillisUnsafe() + offset
      const stepping: Clock.Clock = {
        currentTimeMillisUnsafe: wall,
        currentTimeMillis: Effect.sync(() => {
          const now = wall()
          offset += commit
          commit = 0
          return now
        }),
        currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration)
      }
      const endsBy = yield* one.begin(held!).pipe(Effect.provideService(Clock.Clock, stepping))
      // Counted from the reading at 400 milliseconds, not from its return at 700: 200 left, and within the lease.
      assert.deepStrictEqual(endsBy, Option.some(lookedAt + 900))
      assert.strictEqual(wall(), lookedAt + 700)
      // Until the lease's end, no other Engine is given the Crawl's next delivery; at it, the try is counted failed.
      // These last checks hold whatever `begin` gave, since they read the lease itself: the fix's check is the end
      // above.
      yield* TestClock.adjust(offset + 299)
      assert.deepStrictEqual(yield* another.take(1), [])
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* another.take(1), [])
      assert.deepStrictEqual(
        yield* storage.sql`SELECT sent_through, tries, lease FROM webhook_deliveries`,
        [{ sent_through: 0, tries: 1, lease: null }]
      )
    }).pipe(Effect.scoped))

  it.effect("begins no try once its lease has run out, however long it waited for the write lock", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const one = yield* outboxOn(storage, { lease: "1 second" })
      const another = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* one.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      const [held] = yield* one.take(1)
      // Another Engine's transaction holds the write lock from before the lease's end to after it.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const beginning = yield* Effect.forkScoped(one.begin(held!))
      // The case tests the fix only if `begin` has met the lock before the clock moves. Twenty turns are enough
      // today: with the clock read before the lock is held, as before the fix, the case fails. A change to Storage
      // or Effect that needs more turns to reach the lock would let the case pass with that fix taken out, so after
      // one, run that check again.
      for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      yield* TestClock.adjust("1 second")
      other.exec("ROLLBACK")
      yield* TestClock.adjust("25 millis")
      assert.isTrue(Option.isNone(yield* Fiber.join(beginning)))
      // Not begun, its lease counts against nothing: another Engine is given it with all its tries, and begins it.
      const [again] = yield* another.take(1)
      assert.deepStrictEqual([again?.sequence, again?.id, again?.tries], [1, held?.id, 0])
      assert.isTrue(Option.isSome(yield* another.begin(again!)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("cannot begin a claim given out past its lease, which another Engine then claims and begins", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const one = yield* outboxOn(storage, { lease: "1 second" })
      const another = yield* outboxOn(storage, { lease: "1 second" })
      const job = yield* addJob(storage, "c")
      yield* one.keep(job, webhookOf("https://receiver.test/"))
      yield* addEvents(storage, job, ["ItemEnded"])
      // As a look whose last write and return took as long as its lease.
      const [late] = yield* one.take(1)
      yield* TestClock.adjust("1 second")
      assert.isTrue(Option.isNone(yield* one.begin(late!)))
      const [claimed] = yield* another.take(1)
      assert.deepStrictEqual([claimed?.id, claimed?.tries], [late?.id, 0])
      assert.isTrue(Option.isSome(yield* another.begin(claimed!)))
      assert.deepStrictEqual(yield* one.settle(late!, "taken"), { _tag: "Lost" })
      assert.deepStrictEqual(yield* another.settle(claimed!, "taken"), { _tag: "Taken" })
    }).pipe(Effect.scoped))

  it.effect("gives out again what was not taken once its state directory is opened again, with the same id", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const open = Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const job = JobId.make("c")
      const before = yield* Effect.scoped(Effect.gen(function*() {
        const storage = yield* open
        const outbox = yield* outboxOn(storage)
        yield* addJob(storage, job)
        yield* outbox.keep(job, webhookOf("https://receiver.test/"))
        yield* addEvents(storage, job, ["ItemEnded", "ItemEnded", "JobEnded"])
        const [first] = yield* outbox.take(1)
        yield* outbox.settle(first!, "taken")
        // The second is out as the database closes.
        const [second] = yield* outbox.take(1)
        return second
      }))
      assert.strictEqual(before?.sequence, 2)

      const storage = yield* open
      const outbox = yield* outboxOn(storage)
      assert.deepStrictEqual(yield* outbox.take(1), [])
      yield* TestClock.adjust(WebhookOutbox.defaultWebhookLease)
      const [again] = yield* outbox.take(1)
      assert.deepStrictEqual([again?.sequence, again?.id], [2, before?.id])
      assert.strictEqual(Redacted.value(again!.secret), secretText)
      yield* outbox.settle(again!, "taken")
      const [last] = yield* outbox.take(1)
      assert.strictEqual(last?.sequence, 3)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("WebhookOutbox, a job's removal", () => {
  it.effect("removes a Crawl's webhook first, in a transaction of its own, and waits while the floor could not hold its bytes", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      const kept = yield* addJob(storage, "k")
      yield* outbox.keep(job, webhookOf(`https://receiver.test/${"p".repeat(6_000)}`))
      // Its events lie apart, among another job's, so that a transaction of them counts more than the webhook's.
      for (let event = 0; event < 5; event++) {
        yield* addEvents(storage, job, ["ItemEnded"])
        yield* addEvents(storage, kept, ["ItemEnded"])
      }
      yield* storage.sql`UPDATE jobs SET status = 'completed', ended_at = 1, expires_at = 1 WHERE id = ${job}`
      yield* TestClock.adjust("1 second")
      const [webhookRow] = yield* storage.sql<{ readonly bytes: number }>`SELECT
          octet_length(url) + octet_length(events) + octet_length(secret) AS bytes
        FROM crawl_webhooks WHERE job_id = ${job}`
      const floorBytes = 2 ** 20
      const keptBytes = Storage.keptBesideRemoval(
        floorBytes,
        Storage.writtenBytesOfRemoval(
          maxSiteBytes + Storage.writtenBytesOfRemovedKey(0) + 19 * Storage.writtenBytesOfApartRow
        )
      )
      const margin = keptBytes + Storage.writtenBytesOfRemoval(webhookRow?.bytes ?? 0)
      assert.isBelow(margin, keptBytes + Storage.writtenBytesOfRemoval(4 * Storage.writtenBytesOfApartRow))
      const { set, room, reads } = yield* setRoom(storage, { fileSystem: margin - 1, database: 0 })
      const passed = (count: number) =>
        Effect.gen(function*() {
          for (let turn = 0; turn < 1_000 && (yield* reads) < count; turn++) yield* Effect.yieldNow
          for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        })
      const webhooks = storage.sql`SELECT job_id FROM crawl_webhooks ORDER BY job_id`
      const eventsOf = storage.sql`SELECT COUNT(*) AS events FROM job_events WHERE job_id = ${job}`
      yield* JobQueue.layer({
        handlers: [],
        concurrency: 0,
        floor: yield* floorFor(floorBytes, room),
        jobTables: WebhookOutbox.jobTables
      }).pipe(
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build
      )
      // A byte short of its own bytes, the webhook's removal waits, and nothing of the job goes before it.
      yield* passed(1)
      assert.deepStrictEqual(yield* webhooks, [{ job_id: "c" }])
      assert.deepStrictEqual(yield* eventsOf, [{ events: 5 }])
      // At the margin, its webhook goes alone; its events, which lie apart, need more.
      yield* Ref.set(set, { fileSystem: margin, database: 0 })
      yield* TestClock.adjust("1 minute")
      yield* passed(3)
      assert.deepStrictEqual(yield* webhooks, [])
      assert.deepStrictEqual(yield* storage.sql`SELECT job_id FROM webhook_deliveries`, [])
      assert.deepStrictEqual(yield* eventsOf, [{ events: 5 }])
      assert.deepStrictEqual(yield* storage.sql`SELECT id FROM jobs ORDER BY id`, [{ id: "c" }, { id: "k" }])
    }).pipe(Effect.scoped))

  it.effect("removes a Crawl's webhook as its job's removal begins, so that its secret is in none of the database's files", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      const outbox = yield* outboxOn(storage)
      const job = yield* addJob(storage, "c")
      const kept = yield* addJob(storage, "k")
      yield* outbox.keep(job, webhookOf("https://receiver.test/c"))
      yield* outbox.keep(kept, webhookOf("https://receiver.test/k", undefined, otherSecretText))
      yield* addEvents(storage, job, ["ItemEnded", "JobEnded"])
      const secret = secretText.slice("whsec_".length)
      const keptSecret = otherSecretText.slice("whsec_".length)
      // The log is emptied into the database once a minute, from the opening.
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* filesHolding(directory, secret), [Storage.databaseFile])
      const now = yield* Clock.currentTimeMillis
      yield* storage.sql`UPDATE jobs SET status = 'completed', ended_at = ${now}, expires_at = ${now} WHERE id = ${job}`

      // An Engine's job queue removes the jobs past their time as it opens.
      yield* JobQueue.layer({ handlers: [], concurrency: 0, jobTables: WebhookOutbox.jobTables }).pipe(
        Layer.provide(Layer.succeed(Storage.Storage, storage)),
        Layer.build
      )
      for (let wait = 0; wait < 1_000; wait++) {
        if ((yield* storage.sql`SELECT id FROM jobs WHERE id = ${job}`).length === 0) break
        yield* Effect.yieldNow
      }
      assert.deepStrictEqual(yield* storage.sql`SELECT id FROM jobs`, [{ id: "k" }])
      assert.deepStrictEqual(yield* storage.sql`SELECT job_id FROM crawl_webhooks`, [{ job_id: "k" }])
      assert.deepStrictEqual(yield* storage.sql`SELECT job_id FROM webhook_deliveries`, [{ job_id: "k" }])
      assert.isTrue(Option.isNone(yield* outbox.progress(job)))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* filesHolding(directory, secret), [])
      assert.deepStrictEqual(yield* filesHolding(directory, keptSecret), [Storage.databaseFile])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
