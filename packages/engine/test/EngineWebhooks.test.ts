// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Clock, Context, Duration, Effect, type Exit, Fiber, Layer, Schema, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { CrawlDelivery, CrawlRequest, defaultJobRetentionMs, webhookDeliveryId, webhookHeaders } from "xrio-contract"
import * as Crawler from "../src/Crawler.ts"
import * as Engine from "../src/Engine.ts"
import * as Jobs from "../src/Jobs.ts"
import * as Storage from "../src/Storage.ts"
import { maxWebhookTries } from "../src/WebhookOutbox.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { newStateDirectory } from "./Paths.ts"
import { makeStandInBrowser } from "./StandInBrowser.ts"
import { makeReceiver, signedWell } from "./WebhookReceiver.ts"

// A whole Engine on the Session Pool's stand-in browser, whose job queue runs
// no page, sending a Crawl's webhook to a stand-in receiver on 127.0.0.1,
// which its own list of webhook destinations opens.

const secretText = `whsec_${Buffer.alloc(32, 9).toString("base64")}`

const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(CrawlDelivery))

/**
 * Each column of each table of the database at `file`, as `table.column`,
 * that holds `text` in any row, read as text: so that a test finds where a
 * value is kept, wherever that is, without naming the tables.
 */
const columnsHolding = (file: string, text: string): ReadonlyArray<string> => {
  const database = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
    return tables.flatMap(({ name }) => {
      const table = String(name)
      const columns = database.prepare(`SELECT name FROM pragma_table_info(?)`).all(table)
      return columns.flatMap(({ name: column }) => {
        const holding = database.prepare(
          `SELECT COUNT(*) AS rows FROM "${table}" WHERE instr(CAST("${String(column)}" AS TEXT), ?) > 0`
        ).get(text)
        return Number(holding?.["rows"] ?? 0) > 0 ? [`${table}.${String(column)}`] : []
      })
    })
  } finally {
    database.close()
  }
}

/** Waits 10 ms of real time, in which the Engine's fibers and the stand-in receiver run. */
const realPause = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))

/**
 * The Engine's webhook sender as a tracer sees it: `busy` while a span of
 * its look at the outbox (`WebhookSender.look`) or of a delivery
 * (`WebhookSender.deliver`, which holds the try's begin, its request and its
 * settling) is open, counted from when each opens; and how many
 * `WebhookSender.deliver` spans have opened, one for each time the sender
 * took a delivery to try, whether or not the try then began. Read in the
 * test's own process, so that nothing opens the database beside the Engine,
 * whose wait for a lock runs on the test clock.
 */
const watchSender = () => {
  let open = 0
  let deliverSpans = 0
  const tracer = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options)
      if (options.name !== "WebhookSender.look" && options.name !== "WebhookSender.deliver") return span
      open += 1
      if (options.name === "WebhookSender.deliver") deliverSpans += 1
      const end = span.end.bind(span)
      Object.assign(span, {
        end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
          open -= 1
          end(endTime, exit)
        }
      })
      return span
    }
  })
  return { tracer, busy: () => open > 0, deliverSpans: () => deliverSpans }
}

type Sender = ReturnType<typeof watchSender>

/**
 * The longest step of the test clock: less than a try's longest time, 30
 * seconds, by as much again. `TestClock.adjust` moves the clock to each
 * sleep it passes in turn, and lets the fibers that sleep wakes run before
 * it goes on: so the sender's look, every second, can begin a try within a
 * step, which the rest of the step must not carry past the try's end, or
 * the try ends as failed without its request, and the receiver counts one
 * try fewer than the outbox.
 */
const longestStep = Duration.seconds(15)

/**
 * Moves the test clock on by `by`, at most `longestStep`, once the sender is
 * neither looking at the outbox nor sending, polling for that every 10 ms of
 * real time, 3,000 times at most, which a slow machine's late timers make
 * longer than 30 seconds. The wait is a condition for starting the step,
 * not a hold on it: a try may begin within the step, and has more than 15
 * seconds left as the step ends; the wait lets it end before the next step
 * moves the clock again. While the sender is busy, `done` is read at each
 * poll, and once it holds the step ends without moving the clock: a try the
 * last step began may reach the receiver only after that step, and one the
 * receiver holds keeps the sender busy until the test answers it, which the
 * test does only once `done` sees it arrive.
 */
const step = Effect.fn("EngineWebhooks.step")(
  function*(sender: Sender, by: Duration.Input, done: () => boolean = () => false) {
    if (Duration.isGreaterThan(Duration.fromInputUnsafe(by), longestStep)) {
      return yield* Effect.die(new Error("a step of the test clock longer than 15 seconds"))
    }
    for (let waited = 0; sender.busy(); waited++) {
      if (done()) return undefined
      if (waited === 3_000) return yield* Effect.die(new Error("the webhook sender still busy after 3,000 polls"))
      yield* realPause
    }
    yield* TestClock.adjust(by)
    return yield* realPause
  }
)

/**
 * Moves the test clock on `by` at a time, a second unless given, each step
 * once the sender is neither looking nor sending, until `done` holds, for at
 * most `most` steps; `done` is also read while a step waits for the sender,
 * which a try held open at the receiver keeps busy.
 */
const until = Effect.fn("EngineWebhooks.until")(
  function*(sender: Sender, done: () => boolean, most: number, by: Duration.Input = "1 second") {
    for (let count = 0; !done(); count++) {
      if (count === most) return yield* Effect.die(new Error(`not done within ${most} steps`))
      yield* step(sender, by, done)
    }
    return undefined
  }
)

/**
 * A whole Engine on the stand-in browser, on a state directory of its own,
 * whose job queue runs no page, and whose webhooks' list opens 127.0.0.1;
 * its ended jobs kept for `keepEndedForMs`, and its sender watched by
 * `sender`.
 */
const engineOn = Effect.fn("EngineWebhooks.engineOn")(
  function*(stateDirectory: string, keepEndedForMs: number, sender: Sender) {
    const browser = yield* makeStandInBrowser()
    return yield* Layer.build(Engine.layer({
      browser: { executablePath: "/nonexistent/stand-in", screen: { width: 1920, height: 1080 }, environment: {} },
      launch: browser.launch,
      locationDatabase: yield* temporaryFile(maxMindDb([])),
      stateDirectory,
      allow: [],
      jobs: { concurrency: 0, keepEndedForMs },
      webhooks: { allow: ["127.0.0.1"] }
    })).pipe(Effect.withTracer(sender.tracer))
  }
)

/** A Crawl of a site the Engine never fetches, here, with a webhook to `url`. */
const crawlWithWebhookTo = (url: string) =>
  Schema.decodeUnknownSync(CrawlRequest)({ url: "https://example.com/", webhook: { url, secret: secretText } })

describe("Engine, a Crawl's webhook", () => {
  it.effect(
    "delivers a Crawl's end signed, holds its removal while the delivery is pending, then removes its secret with it",
    () =>
      Effect.gen(function*() {
        // A clock far from 1970, where a job's time of 0 would read as a removal begun.
        yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
        let takes = false
        const { port, received } = yield* makeReceiver(() => takes ? 204 : 503)
        const stateDirectory = yield* newStateDirectory
        const database = join(stateDirectory, Storage.databaseFile)
        // An ended Crawl is past its time at once.
        const sender = watchSender()
        const built = yield* engineOn(stateDirectory, 0, sender)
        const crawler = Context.get(built, Crawler.Crawler)
        const crawl = yield* crawler.submit(crawlWithWebhookTo(`http://127.0.0.1:${port}/hook?token=t`))
        // Kept once, beside the Crawl, and nowhere else in the database.
        assert.deepStrictEqual(columnsHolding(database, secretText), ["crawl_webhooks.secret"])

        // Its end, which the receiver refuses: tried at once, then 5 and 30 seconds after.
        yield* crawler.cancel(crawl)
        yield* until(sender, () => received.length === 3, 60)
        // A removal's pass a minute past the Crawl's time leaves it, its delivery pending.
        for (let quarter = 0; quarter < 4; quarter++) yield* step(sender, longestStep)
        assert.deepStrictEqual(columnsHolding(database, secretText), ["crawl_webhooks.secret"])

        // Taken at its next try, two minutes after the third; then the next pass removes the Crawl and its secret.
        takes = true
        yield* until(sender, () => received.length === 4, 180)
        yield* until(sender, () => columnsHolding(database, secretText).length === 0, 120)
        assert.deepStrictEqual(columnsHolding(database, crawl), [])

        // Each try the same delivery, to the URL's path and query, signed, of the Crawl's end.
        assert.deepStrictEqual(
          received.map((request) => [request.target, request.headers[webhookHeaders.id]]),
          received.map(() => ["/hook?token=t", webhookDeliveryId(crawl, 1)])
        )
        assert.isTrue(received.every((request) => signedWell(request, secretText)))
        assert.deepStrictEqual(decodeDelivery(received[3]?.body.toString("utf8")), {
          kind: "crawl",
          id: crawl,
          event: { type: "jobEnded", kind: "crawl", sequence: 1, status: "cancelled" }
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 }
  )

  it.effect(
    "gives up a delivery none of whose tries is taken, and says so in the Crawl's summary",
    () =>
      Effect.gen(function*() {
        yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
        const { port, received } = yield* makeReceiver(() => 503)
        // Kept for the default 7 days once ended, so that its summary is read after its delivery is given up.
        const sender = watchSender()
        const built = yield* engineOn(yield* newStateDirectory, defaultJobRetentionMs, sender)
        const crawler = Context.get(built, Crawler.Crawler)
        const jobs = Context.get(built, Jobs.Jobs)
        const crawl = yield* crawler.submit(crawlWithWebhookTo(`http://127.0.0.1:${port}/hook`))
        // Its end, the one delivery, refused at each of its 8 tries, the last 3 hours, 42 minutes and 35 seconds of
        // waits after the first; looked at 15 seconds at a time.
        yield* crawler.cancel(crawl)
        yield* until(sender, () => received.length === maxWebhookTries, 1_200, longestStep)
        // The tracer the steps wait on watches this Engine's sender: it saw a delivery span for each try. The held-try
        // case below checks the wait itself.
        assert.isAtLeast(sender.deliverSpans(), maxWebhookTries)
        // Given up once its last try is settled, which the Crawl's summary, as the job routes read it, then says.
        const summaryOf = Effect.map(jobs.get(crawl), (job) => job.kind === "crawl" ? job.webhook : undefined)
        let summary = yield* summaryOf
        for (let second = 0; summary?.givenUp !== 1 && second < 30; second++) {
          yield* step(sender, "1 second")
          summary = yield* summaryOf
        }
        assert.deepStrictEqual(summary, { settledThrough: 1, givenUp: 1, pending: false })
        assert.strictEqual(received.length, maxWebhookTries)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // On hosted Windows runners it took 18 s to 35 s in 28 runs, so there it may take 90 s.
    { timeout: process.platform === "win32" ? 90_000 : 60_000 }
  )

  it.effect(
    "moves the test clock on only once the sender has settled a try held open at the receiver",
    () =>
      Effect.gen(function*() {
        yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
        const held = Promise.withResolvers<number>()
        const { port, received } = yield* makeReceiver(() => ({ release: held.promise }))
        const sender = watchSender()
        const built = yield* engineOn(yield* newStateDirectory, 0, sender)
        const crawler = Context.get(built, Crawler.Crawler)
        yield* crawler.cancel(yield* crawler.submit(crawlWithWebhookTo(`http://127.0.0.1:${port}/hook`)))
        // The end's first try reaches the receiver, which holds its answer. It counts as arrived from the second read
        // after it did, so that a step always begins while the held try keeps the sender busy, as when the request
        // arrives after a step's pause on a slow machine: that step must end its wait without moving the clock.
        let readsSinceArrival = 0
        yield* until(sender, () => received.length === 1 && ++readsSinceArrival > 1, 60)
        const before = yield* Clock.currentTimeMillis
        const stepping = yield* Effect.forkChild(step(sender, longestStep))
        // For a second of real time, while the try is open, the step waits, and the clock stays.
        for (let pause = 0; pause < 100; pause++) yield* realPause
        assert.strictEqual(yield* Clock.currentTimeMillis, before)
        // Answered, the try is settled, and the step moves the clock on.
        held.resolve(204)
        yield* Fiber.join(stepping)
        assert.strictEqual(yield* Clock.currentTimeMillis, before + Duration.toMillis(longestStep))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 }
  )
})
