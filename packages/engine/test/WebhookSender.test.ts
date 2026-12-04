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
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  References,
  Schema,
  Stream,
  Tracer
} from "effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import {
  CrawlDelivery,
  type CrawlEvent,
  CrawlRequest,
  CrawlWebhook,
  type FetchRequest,
  type FetchResponse,
  maxWebhookDeliveryBytes,
  omittedPageCursor,
  webhookDeliveryId,
  webhookHeaders
} from "xrio-contract"
import * as Crawler from "../src/Crawler.ts"
import type { FetchedFile } from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import * as Storage from "../src/Storage.ts"
import * as WebhookOutbox from "../src/WebhookOutbox.ts"
import * as WebhookPost from "../src/WebhookPost.ts"
import * as WebhookSender from "../src/WebhookSender.ts"
import { errorsLogged, findNewer, migrateAsNewer, readAsNewer, refusal } from "./NewerEngine.ts"
import { type Answer, makeReceiver, signedWell } from "./WebhookReceiver.ts"

// The sender on a real outbox, job queue and Crawler in memory, whose Crawls
// fetch through a stand-in for the Fetcher, posting to stand-in receivers on
// 127.0.0.1.

/** A secret in the Standard Webhooks form, of 32 bytes. */
const secretText = `whsec_${Buffer.alloc(32, 7).toString("base64")}`

const origin = "https://example.com"

/** The Markdown of `/big`: a page whose event takes more than a delivery may. */
const bigMarkdownLength = maxWebhookDeliveryBytes + 1_000

/**
 * A stand-in for the Fetcher over a Site of three pages: `/` links to `/a`
 * and `/big`, whose pages link nowhere; every file is missing. A page's
 * Markdown says `secretbody`, which no log line or span may hold.
 */
const fetcher: Crawler.CrawlFetcher = {
  fetchUnlessHeld: (request: FetchRequest) =>
    Effect.succeed<FetchResponse>({
      data: {
        url: request.url,
        markdown: request.url.endsWith("/big") ? "x".repeat(bigMarkdownLength) : "secretbody",
        ...(request.formats.includes("links")
          ? { links: request.url === `${origin}/` ? [`${origin}/a`, `${origin}/big`] : [] }
          : {})
      },
      meta: {
        requestId: "page",
        status: 200,
        verdict: "ok",
        mode: "headless",
        session: { id: "session", os: "windows" },
        cached: false,
        attempts: 1,
        timingsMs: { total: 100 },
        cost: { bytes: 1_000, browserMs: 10 }
      }
    }),
  fetchFile: (url) => Effect.succeed<FetchedFile>({ url, status: 404, body: new Uint8Array(0), whole: true })
}

/**
 * The sender with all it is built on, on one database in memory, open until
 * the scope closes: a Crawler whose Crawls fetch through `fetcher`, unless
 * `runs` is false, when none starts, its ended jobs kept for `keepEndedFor`
 * if given, and, when `held`, past it while a webhook has deliveries to send,
 * as the Engine keeps them (`WebhookOutbox.removalHold`); the outbox with
 * `outbox`'s options; and the webhooks' post
 * opening 127.0.0.1 and `receiver.test`, resolving names with `resolve` if
 * given; on `storage` if given, in place of the database in memory.
 */
const senderWith = (
  options: {
    readonly runs?: boolean
    readonly outbox?: WebhookOutbox.WebhookOutboxOptions
    readonly resolve?: WebhookPost.WebhookPostOptions["resolve"]
    readonly keepEndedFor?: Duration.Input
    readonly held?: boolean
    readonly storage?: Layer.Layer<Storage.Storage, Storage.StorageUnavailable | Storage.MigrationFailed>
  } = {}
) =>
  Effect.gen(function*() {
    const guard = yield* Guard.make({ allow: [] })
    const handler = Crawler.makeHandler(fetcher, guard, yield* RobotsTxts.make(fetcher), { maxSiteWaitMs: 0 })
    const runs = options.runs ?? true
    const queue = JobQueue.layer({
      handlers: runs ? [handler] : [],
      concurrency: runs ? 1 : 0,
      jobTables: WebhookOutbox.jobTables,
      ...(options.held === true ? { removalHold: WebhookOutbox.removalHold } : {}),
      ...(options.keepEndedFor === undefined ? {} : { keepEndedFor: options.keepEndedFor })
    })
    const post = WebhookPost.layer({
      allow: ["127.0.0.1", "receiver.test"],
      ...(options.resolve === undefined ? {} : { resolve: options.resolve })
    })
    const context = yield* WebhookSender.layer.pipe(
      Layer.provideMerge(Crawler.layer),
      Layer.provideMerge(Layer.merge(WebhookOutbox.layer(options.outbox), post)),
      Layer.provideMerge(queue),
      Layer.provideMerge(options.storage ?? Storage.layerMemory),
      Layer.build
    )
    return {
      context,
      sender: Context.get(context, WebhookSender.WebhookSender),
      outbox: Context.get(context, WebhookOutbox.WebhookOutbox),
      crawler: Context.get(context, Crawler.Crawler),
      storage: Context.get(context, Storage.Storage)
    }
  })

/** A Crawl of the stand-in's Site. */
const crawlRequest = Schema.decodeSync(CrawlRequest)({ url: `${origin}/` })

/** A webhook to `url`, of every kind, signed with `secretText`. */
const webhookTo = (url: string) => Schema.decodeSync(CrawlWebhook)({ url, secret: secretText })

/** A Crawl of the stand-in's Site, submitted, with a webhook to `url` kept for it. */
const crawlTo = (
  crawler: Crawler.Crawler["Service"],
  outbox: WebhookOutbox.WebhookOutbox["Service"],
  url: string
) =>
  Effect.gen(function*() {
    const crawl = yield* crawler.submit(crawlRequest)
    yield* outbox.keep(crawl, webhookTo(url))
    return crawl
  })

/** A Crawl that runs no page, cancelled, so that its one event is its end, with a webhook to `url`. */
const cancelledCrawlTo = (
  crawler: Crawler.Crawler["Service"],
  outbox: WebhookOutbox.WebhookOutbox["Service"],
  url: string
) =>
  Effect.gen(function*() {
    const crawl = yield* crawlTo(crawler, outbox, url)
    yield* crawler.cancel(crawl)
    return crawl
  })

/** Sends every delivery due, one at a time, until none is. */
const sendAllDue = (
  outbox: WebhookOutbox.WebhookOutbox["Service"],
  sender: WebhookSender.WebhookSender["Service"]
) =>
  Effect.gen(function*() {
    const settled: Array<WebhookOutbox.Settled["_tag"]> = []
    for (;;) {
      const [delivery] = yield* outbox.take(1)
      if (delivery === undefined) return settled
      settled.push((yield* sender.deliver(delivery))._tag)
    }
  })

/** Whether `event` is the end of the page `/big`. */
const isBig = (event: CrawlEvent) => event.type === "crawlPageEnded" && event.page.url.endsWith("/big")

const decodeDelivery = Schema.decodeUnknownSync(Schema.fromJsonString(CrawlDelivery))

/** Waits, on the clock that runs, until `done` holds. */
const until = (done: () => boolean) =>
  Effect.gen(function*() {
    while (!done()) yield* Effect.sleep(Duration.millis(10))
  }).pipe(Effect.timeout("10 seconds"))

describe("WebhookSender.deliver", () => {
  it.effect("sends each of a Crawl's events once, in order, signed, and a page too large for a delivery without it", () =>
    Effect.gen(function*() {
      const { crawler, outbox, sender } = yield* senderWith()
      const { port, received } = yield* makeReceiver(() => 204)
      const crawl = yield* crawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook?token=t#part`)
      const events = Array.from(yield* Stream.runCollect(crawler.events(crawl)))

      const settled = yield* sendAllDue(outbox, sender)
      assert.deepStrictEqual(settled, events.map(() => "Taken"))
      assert.deepStrictEqual(received.map((request) => request.target), events.map(() => "/hook?token=t"))
      assert.deepStrictEqual(
        received.map((request) => request.headers[webhookHeaders.id]),
        events.map((event) => webhookDeliveryId(crawl, event.sequence))
      )
      assert.isTrue(received.every((request) => signedWell(request, secretText)))
      assert.isTrue(received.every((request) => request.body.length <= maxWebhookDeliveryBytes))

      const sent = received.map((request) => decodeDelivery(request.body.toString("utf8")))
      assert.strictEqual(events.filter(isBig).length, 1)
      assert.deepStrictEqual(
        sent,
        events.map((event): CrawlDelivery => {
          if (event.type !== "crawlPageEnded" || !isBig(event)) return { kind: "crawl", id: crawl, event }
          const cursor = omittedPageCursor(crawl, event.position)
          return {
            kind: "crawl",
            id: crawl,
            event: {
              type: "crawlPageEnded",
              sequence: event.sequence,
              position: event.position,
              pageOmitted: {
                url: event.page.url,
                status: "succeeded",
                depth: 1,
                ...(cursor === undefined ? {} : { cursor })
              }
            }
          }
        })
      )
      assert.deepStrictEqual(
        Option.map(yield* outbox.progress(crawl), ({ settledThrough, pending }) => ({ settledThrough, pending })),
        Option.some({ settledThrough: events.at(-1)?.sequence ?? 0, pending: false })
      )
    }).pipe(Effect.scoped))

  it.effect("sends a cancelled Crawl's end, and tries again an answer not 2xx, a redirect not followed", () =>
    Effect.gen(function*() {
      const { crawler, outbox, sender, storage } = yield* senderWith({ runs: false })
      let asked = 0
      const { port, received } = yield* makeReceiver((): Answer => {
        asked += 1
        return asked === 1 ? 500 : asked === 2 ? { status: 302, location: `http://127.0.0.1:${port}/elsewhere` } : 200
      })
      const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      const tries = () => storage.sql`SELECT tries FROM webhook_deliveries WHERE job_id = ${crawl}`

      const [first] = yield* outbox.take(1)
      assert.isDefined(first)
      assert.strictEqual((yield* sender.deliver(first))._tag, "Retrying")
      assert.deepStrictEqual(yield* tries(), [{ tries: 1 }])
      assert.deepStrictEqual(yield* outbox.take(1), [])
      yield* TestClock.adjust(Duration.millis(WebhookOutbox.webhookRetryDelaysMs[0] ?? 0))
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Retrying"])
      assert.deepStrictEqual(yield* tries(), [{ tries: 2 }])
      yield* TestClock.adjust(Duration.millis(WebhookOutbox.webhookRetryDelaysMs[1] ?? 0))
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Taken"])

      // The same delivery each time, to the webhook's URL and never where the redirect led, the Crawl's end,
      // cancelled, signed at each try.
      assert.deepStrictEqual(received.map((request) => request.target), ["/hook", "/hook", "/hook"])
      assert.deepStrictEqual(received.map((request) => request.headers[webhookHeaders.id]), [
        webhookDeliveryId(crawl, 1),
        webhookDeliveryId(crawl, 1),
        webhookDeliveryId(crawl, 1)
      ])
      assert.isTrue(received.every((request) => signedWell(request, secretText)))
      assert.deepStrictEqual(decodeDelivery(received[2]?.body.toString("utf8")), {
        kind: "crawl",
        id: crawl,
        event: { type: "jobEnded", kind: "crawl", sequence: 1, status: "cancelled" }
      })
    }).pipe(Effect.scoped))

  it.effect("ends a try whose host's check takes all its time at the moment begin gave, sending nothing", () =>
    Effect.gen(function*() {
      const resolving = yield* Deferred.make<void>()
      const { crawler, outbox, sender, storage } = yield* senderWith({
        runs: false,
        outbox: { lease: "1 second", longestTry: "500 millis" },
        // The name's resolution, a part of the check of its host, never ends.
        resolve: () => Effect.andThen(Deferred.succeed(resolving, undefined), Effect.never)
      })
      const crawl = yield* cancelledCrawlTo(crawler, outbox, "http://receiver.test:8080/hook")
      const [delivery] = yield* outbox.take(1)
      assert.isDefined(delivery)
      const sending = yield* Effect.forkChild(sender.deliver(delivery))
      yield* Deferred.await(resolving)
      assert.deepStrictEqual(yield* storage.sql`SELECT begun FROM webhook_deliveries`, [{ begun: 1 }])

      yield* TestClock.adjust("499 millis")
      assert.isUndefined(sending.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      const settled = yield* Fiber.join(sending)
      // Settled within its lease, so counted as its own failed try, not lost to a lapse.
      assert.deepStrictEqual(settled, { _tag: "Retrying", at: 500 + (WebhookOutbox.webhookRetryDelaysMs[0] ?? 0) })
      assert.deepStrictEqual(
        yield* storage.sql`SELECT tries, begun, lease FROM webhook_deliveries WHERE job_id = ${crawl}`,
        [{ tries: 1, begun: 0, lease: null }]
      )
    }).pipe(Effect.scoped))

  it.effect("does not take a 2xx that comes after the moment begin gave, however its timer stands", () =>
    Effect.gen(function*() {
      const { crawler, outbox, sender, storage } = yield* senderWith({
        runs: false,
        outbox: { lease: "1 second", longestTry: "500 millis" }
      })
      // A clock that reads 600 milliseconds later once the receiver has the
      // request, as when the answer's callback runs after the try's end but
      // before its timer's: only its readings step, and its timers stay
      // the test clock's, which does not move.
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
      const { port, received } = yield* makeReceiver(() => {
        offset = 600
        return 204
      })
      const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      const [delivery] = yield* outbox.take(1)
      assert.isDefined(delivery)
      const settled = yield* sender.deliver(delivery).pipe(Effect.provideService(Clock.Clock, stepping))
      assert.strictEqual(received.length, 1)
      assert.strictEqual(settled._tag, "Retrying")
      assert.deepStrictEqual(
        yield* storage.sql`SELECT sent_through, tries FROM webhook_deliveries WHERE job_id = ${crawl}`,
        [{ sent_through: 0, tries: 1 }]
      )
    }).pipe(Effect.scoped))

  it.effect("sends nothing of a Crawl no longer kept, though its removal has not begun, and counts no try", () =>
    Effect.gen(function*() {
      const { crawler, outbox, sender, storage } = yield* senderWith({ runs: false, keepEndedFor: "1 second" })
      const { port, received } = yield* makeReceiver(() => 204)
      const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      yield* TestClock.adjust("2 seconds")
      // Past its time, with no hold: the Crawl is no longer found, though its removal has not begun.
      assert.strictEqual((yield* Effect.flip(crawler.get(crawl)))._tag, "NotFound")
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Lost"])
      assert.deepStrictEqual(received, [])
      assert.deepStrictEqual(
        yield* storage.sql`SELECT sent_through, tries, begun FROM webhook_deliveries WHERE job_id = ${crawl}`,
        [{ sent_through: 0, tries: 0, begun: 0 }]
      )
    }).pipe(Effect.scoped))

  it.live("makes one event into a body at a time, so another delivery waits for a read that has not ended", () =>
    Effect.gen(function*() {
      const { crawler, outbox, sender } = yield* senderWith({ runs: false })
      const { port, received } = yield* makeReceiver(() => 204)
      const ended = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      // A Crawl that has no event yet, whose read waits for its first.
      const waiting = yield* crawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      const [delivery] = yield* outbox.take(1)
      assert.isDefined(delivery)
      assert.strictEqual(delivery.job, ended)
      const held = yield* Effect.forkChild(
        sender.deliver({ ...delivery, job: waiting, id: webhookDeliveryId(waiting, 1) })
      )
      // Started once the held read has its turn.
      yield* Effect.yieldNow
      const sending = yield* Effect.forkChild(sender.deliver(delivery))
      yield* Effect.sleep("300 millis")
      assert.deepStrictEqual(received, [])
      assert.isUndefined(sending.pollUnsafe())
      yield* Fiber.interrupt(held)
      assert.strictEqual((yield* Fiber.join(sending))._tag, "Taken")
      assert.strictEqual(received.length, 1)
    }).pipe(Effect.scoped))

  it.effect("puts no URL's query or fragment, secret or body on a log line or span, and names its job and try", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
      })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      yield* Effect.gen(function*() {
        const { crawler, outbox, sender } = yield* senderWith()
        const { port } = yield* makeReceiver(() => 500)
        const crawl = yield* crawlTo(
          crawler,
          outbox,
          `http://127.0.0.1:${port}/secretpath?secretquery=1#secretfragment`
        )
        yield* Stream.runDrain(crawler.events(crawl))
        // A port that refuses the connection, which Node's error names with its address.
        yield* cancelledCrawlTo(crawler, outbox, "http://127.0.0.1:1/secretpath?secretquery=2")
        assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Retrying", "Retrying"])
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Tracer.Tracer, tracer)
      )
      assert.isAbove(lines.length, 0)
      const recorded = JSON.stringify([lines, spans.map((span) => [span.name, [...span.attributes]])])
      // Every span's, the statements' included, whose text names the column `secret` but holds no value.
      for (const value of ["secretpath", "secretquery", "secretfragment", "secretbody", secretText.slice(6, 30)]) {
        assert.notInclude(recorded, value)
      }
      const delivering = spans.filter((span) => span.name === "WebhookSender.deliver")
      assert.isAbove(delivering.length, 0)
      for (const span of delivering) {
        for (const name of ["job", "webhook.sequence", "webhook.attempt", "webhook.outcome"]) {
          assert.isTrue(span.attributes.has(name), name)
        }
      }
      // One span names the job, the receiver's host, the status and the attempt together.
      assert.isTrue(
        delivering.some((span) =>
          typeof span.attributes.get("job") === "string" && span.attributes.get("webhook.host") === "127.0.0.1" &&
          span.attributes.get("http.status") === 500 && span.attributes.get("webhook.attempt") === 1
        )
      )
      const posted = spans.filter((span) => span.name === "WebhookPost.post")
      assert.isTrue(posted.some((span) => span.attributes.get("http.status") === 500))
      assert.isTrue(posted.every((span) => span.attributes.get("webhook.host") === "127.0.0.1"))
    }))
})

describe("WebhookSender.deliver, a Crawl past its time", () => {
  it.effect("leaves a page a delivery left out readable from the Crawl's pages while the delivery is still to send", () =>
    Effect.gen(function*() {
      // A clock far from 1970, where a job's time of 0 would read as a removal begun.
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
      // Kept for no time once ended, so that the Crawl is past its time as its deliveries are sent.
      const { crawler, outbox, sender } = yield* senderWith({ keepEndedFor: 0, held: true })
      let takesBig = false
      const { port, received } = yield* makeReceiver((request) =>
        !takesBig && decodeDelivery(request.body.toString("utf8")).event.type === "crawlPageEnded" &&
          "pageOmitted" in decodeDelivery(request.body.toString("utf8")).event
          ? 503
          : 204
      )
      const crawl = yield* crawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      yield* Stream.runDrain(crawler.events(crawl))
      // Every delivery before the page too large is taken; that one is refused, and its Crawl's later ones wait.
      assert.deepStrictEqual((yield* sendAllDue(outbox, sender)).at(-1), "Retrying")
      const [omitted] = received.map((request) => decodeDelivery(request.body.toString("utf8")).event).filter((
        event
      ) => "pageOmitted" in event)
      assert.isDefined(omitted)
      const cursor = omitted !== undefined && "pageOmitted" in omitted ? omitted.pageOmitted.cursor : undefined

      // Past its time, the Crawl is kept as before it, and the page is read where the delivery says.
      const part = yield* crawler.pages(crawl, cursor === undefined ? {} : { cursor })
      const [page] = part.pages
      assert.deepStrictEqual(
        [page?.url, page?.status, page?.status === "succeeded" ? page.data.markdown?.length : undefined],
        [`${origin}/big`, "succeeded", bigMarkdownLength]
      )

      // Once every delivery is sent, the Crawl is past its time, as any other.
      takesBig = true
      yield* TestClock.adjust("5 seconds")
      assert.isTrue((yield* sendAllDue(outbox, sender)).every((settled) => settled === "Taken"))
      assert.strictEqual((yield* Effect.flip(crawler.get(crawl)))._tag, "NotFound")
    }).pipe(Effect.scoped))
})

describe("WebhookSender.deliver, a Crawl past its hold", () => {
  it.effect("sends nothing once a day past the Crawl's time, before its removal, though a try is due", () =>
    Effect.gen(function*() {
      // Each minute from here the queue looks for jobs to remove; the Crawl ends 30 seconds into one.
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
      const { crawler, outbox, sender } = yield* senderWith({ runs: false, keepEndedFor: 0, held: true })
      let answer = 503
      const { port, received } = yield* makeReceiver(() => answer)
      yield* TestClock.adjust("30 seconds")
      const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Retrying"])
      // A day past its time, held still at the look on the day's minute, which leaves it.
      yield* TestClock.adjust(Duration.millis(Duration.toMillis(WebhookOutbox.webhookRemovalHold) - 15_000))
      assert.strictEqual((yield* crawler.get(crawl)).status, "cancelled")
      // 15 seconds after the day, its try due and its removal at the next look: not kept, so nothing is sent.
      yield* TestClock.adjust("30 seconds")
      assert.strictEqual((yield* Effect.flip(crawler.get(crawl)))._tag, "NotFound")
      answer = 204
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Lost"])
      assert.strictEqual(received.length, 1)
    }).pipe(Effect.scoped))

  it.effect("begins no try that would end after the day past the Crawl's time, and counts none, though the Crawl is kept as it would begin", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"))
      const { crawler, outbox, sender, storage } = yield* senderWith({ runs: false, keepEndedFor: 0, held: true })
      assert.strictEqual(Duration.toMillis(outbox.longestTry), 30_000)
      const { port, received } = yield* makeReceiver(() => 503)
      yield* TestClock.adjust("30 seconds")
      const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${port}/hook`)
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Retrying"])
      const hold = Duration.toMillis(WebhookOutbox.webhookRemovalHold)
      // 40 seconds before the day ends, a try that ends before the day does begins, and is sent.
      yield* TestClock.adjust(Duration.millis(hold - 40_000))
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Retrying"])
      assert.strictEqual(received.length, 2)
      // 10 seconds before it, the next try is due and the Crawl is still found, but a try would end after the day.
      yield* TestClock.adjust("30 seconds")
      assert.strictEqual((yield* crawler.get(crawl)).status, "cancelled")
      assert.deepStrictEqual(yield* sendAllDue(outbox, sender), ["Lost"])
      assert.strictEqual(received.length, 2)
      assert.deepStrictEqual(
        yield* storage.sql`SELECT tries, begun FROM webhook_deliveries WHERE job_id = ${crawl}`,
        [{ tries: 2, begun: 0 }]
      )
    }).pipe(Effect.scoped))
})

describe("WebhookSender.send", () => {
  it.live(
    `has at most ${WebhookSender.maxWebhookDeliveriesInFlight} deliveries in flight, and a slow receiver holds no other Crawl's`,
    () =>
      Effect.gen(function*() {
        const { context, crawler, outbox } = yield* senderWith({ runs: false })
        const release = Promise.withResolvers<number>()
        const slow = yield* makeReceiver(() => ({ release: release.promise }))
        const quick = yield* makeReceiver(() => 200)
        const most = WebhookSender.maxWebhookDeliveriesInFlight
        for (let index = 0; index <= most; index++) {
          yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${slow.port}/hook`)
        }
        yield* Layer.build(WebhookSender.sending.pipe(Layer.provide(Layer.succeedContext(context))))

        yield* until(() => slow.received.length === most)
        // A look, and the next, find no room for the last of them.
        yield* Effect.sleep(Duration.sum(WebhookSender.webhookLookEvery, Duration.millis(500)))
        assert.strictEqual(slow.received.length, most)

        release.resolve(200)
        yield* until(() => slow.received.length === most + 1)

        // With the slow receiver holding its Crawls' deliveries again, another Crawl's is still sent.
        const held = Promise.withResolvers<number>()
        const slowAgain = yield* makeReceiver(() => ({ release: held.promise }))
        yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${slowAgain.port}/hook`)
        yield* until(() => slowAgain.received.length === 1)
        const other = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${quick.port}/hook`)
        yield* until(() => quick.received.length === 1)
        assert.strictEqual(quick.received[0]?.headers[webhookHeaders.id], webhookDeliveryId(other, 1))
        held.resolve(200)
      }).pipe(Effect.scoped),
    { timeout: 30_000 }
  )

  it.live(
    "looks no more once a newer Engine has migrated the database, and names a delivery on its last try whose end it could not write",
    () =>
      Effect.gen(function*() {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const errors = errorsLogged()
        const { context, crawler, outbox, storage } = yield* senderWith({
          runs: false,
          storage: Storage.layer(directory).pipe(Layer.provide(NodeServices.layer))
        })
        const release = Promise.withResolvers<number>()
        const holding = yield* makeReceiver(() => ({ release: release.promise }))
        const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${holding.port}/hook`)
        // Every try of the delivery but its last failed.
        yield* storage.sql`UPDATE webhook_deliveries SET tries = ${WebhookOutbox.maxWebhookTries - 1}`
        const sending = yield* Effect.forkChild(
          WebhookSender.send.pipe(Effect.provide(Layer.merge(Layer.succeedContext(context), errors.layer)))
        )
        yield* until(() => holding.received.length === 1)
        yield* migrateAsNewer(directory)
        // The receiver takes the last try, whose end the sender cannot write: the newer Engine counts it as failed
        // once its lease runs out, and gives the delivery up, so the sender names it. It looks no more, and ends
        // once that try has.
        release.resolve(200)
        yield* Fiber.join(sending).pipe(Effect.timeout("5 seconds"))
        // Its end, the event it sends the first, is not sent through.
        const [row] = readAsNewer(directory, "SELECT sent_through, tries, begun FROM webhook_deliveries")
        assert.deepStrictEqual(row, { sent_through: 0, tries: WebhookOutbox.maxWebhookTries - 1, begun: 1 })
        const named = (yield* errors.logged).filter((error) => error.message.startsWith("A Crawl's webhook"))
        assert.deepStrictEqual(named, [{
          message: "A Crawl's webhook delivery was on its last try as the Engine stopped writing, so the newer " +
            "Engine gives it up once its lease runs out",
          annotations: { job: crawl, sequence: 1, found: refusal.found }
        }])
        assert.strictEqual(holding.received.length, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 }
  )

  it.live(
    "names a delivery on its last try that the Engine's close stopped, once a newer Engine migrated the database",
    () =>
      Effect.gen(function*() {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const errors = errorsLogged()
        const { context, crawler, outbox, storage } = yield* senderWith({
          runs: false,
          storage: Storage.layer(directory).pipe(Layer.provide(NodeServices.layer))
        })
        const holding = yield* makeReceiver(() => ({ release: new Promise<number>(() => {}) }))
        const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${holding.port}/hook`)
        yield* storage.sql`UPDATE webhook_deliveries SET tries = ${WebhookOutbox.maxWebhookTries - 1}`
        const sending = yield* Effect.forkChild(
          WebhookSender.send.pipe(Effect.provide(Layer.merge(Layer.succeedContext(context), errors.layer)))
        )
        yield* until(() => holding.received.length === 1)
        yield* migrateAsNewer(directory)
        // The sender's next look is refused, and it looks no more; its last try is still held by the receiver when
        // the Engine closes, which stops it.
        yield* storage.newer.found.pipe(Effect.timeout("5 seconds"))
        yield* Fiber.interrupt(sending)
        const named = (yield* errors.logged).filter((error) => error.message.startsWith("A Crawl's webhook"))
        assert.deepStrictEqual(named.map((error) => error.annotations), [
          { job: crawl, sequence: 1, found: refusal.found }
        ])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 }
  )

  it.live(
    "names a delivery on its last try whose end could not be written before a newer Engine migrated the database",
    () =>
      Effect.gen(function*() {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const errors = errorsLogged()
        const real = yield* Storage.layer(directory).pipe(
          Layer.provide(NodeServices.layer),
          Layer.build,
          Effect.map(Context.get(Storage.Storage))
        )
        // The try's end meets a failure that may pass, as a lock held past the wait, before the newer Engine's
        // migration commits: the delivery is left to its lease.
        let refusing = false
        const failing = new Proxy(real.sql, {
          apply: (target, self, args: Parameters<typeof real.sql>) =>
            refusing
              ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("the database is locked") }) }))
              : Reflect.apply(target, self, args)
        })
        let unsettled = 0
        const failures = Logger.make(({ logLevel, message }) => {
          const first = Array.isArray(message) ? message[0] : message
          if (logLevel === "Warn" && first === "A Crawl's webhook delivery could not be settled") unsettled++
        })
        const loggers = Logger.layer([failures, errors.logger])
        // The sender's layer is built with the test's loggers, so that what it forks logs to them too.
        const { context, crawler, outbox, storage } = yield* senderWith({
          runs: false,
          storage: Layer.succeed(Storage.Storage, Storage.Storage.of({ ...real, sql: failing }))
        }).pipe(Effect.provide(loggers))
        const taking = yield* makeReceiver(() => {
          refusing = true
          return 200
        })
        const crawl = yield* cancelledCrawlTo(crawler, outbox, `http://127.0.0.1:${taking.port}/hook`)
        yield* storage.sql`UPDATE webhook_deliveries SET tries = ${WebhookOutbox.maxWebhookTries - 1}`
        yield* Effect.forkChild(
          WebhookSender.send.pipe(
            Effect.provide(Layer.merge(Layer.succeedContext(context), loggers))
          )
        )
        yield* until(() => unsettled > 0)
        refusing = false
        yield* findNewer(directory, real)
        const named = () =>
          Effect.map(errors.logged, (logged) => logged.filter((error) => error.message.startsWith("A Crawl's webhook")))
        for (let wait = 0; (yield* named()).length === 0 && wait < 500; wait++) yield* Effect.sleep("10 millis")
        assert.deepStrictEqual((yield* named()).map((error) => error.annotations), [
          { job: crawl, sequence: 1, found: refusal.found }
        ])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 }
  )
})
