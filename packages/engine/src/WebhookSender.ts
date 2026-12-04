// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Sends Crawls' deliveries to their webhooks: it takes each delivery due
 * from the outbox, makes its body from the Crawl's event, signs it, posts it
 * within the time its try's begin gave, which ends before its lease does,
 * and settles it as the receiver answered, so that the outbox tries it again
 * or gives it up.
 */
import { Clock, Context, Duration, Effect, FiberSet, Layer, Option, Queue, Schema, Semaphore } from "effect"
import {
  CrawlDelivery,
  type CrawlEvent,
  type CrawlPageEndedOmitted,
  type JobId,
  maxWebhookDeliveryBytes,
  omittedPageCursor,
  signWebhook
} from "xrio-contract"
import { Crawler } from "./Crawler.ts"
import { type NewerDatabase, Storage, untilNewer } from "./Storage.ts"
import { type Delivery, type Outcome, type Settled, WebhookOutbox, type WebhookOutboxFailed } from "./WebhookOutbox.ts"
import { WebhookPost } from "./WebhookPost.ts"

/**
 * The most deliveries in flight at once across the Engine: 8, each of
 * another Crawl, since the outbox gives out one of a Crawl at a time. Each
 * holds a body of at most `maxWebhookDeliveryBytes`, so the sender holds 32
 * MiB of bodies at most, besides the one event it makes into a body at a
 * time, which it holds in a few forms while it does: as read, as encoded,
 * as JSON text and as bytes.
 */
export const maxWebhookDeliveriesInFlight = 8

/**
 * How long the sender waits between looks for deliveries due while none of
 * its own ends: 1 second. A delivery that ends starts a look at once, so a
 * Crawl's next delivery waits for no turn of this.
 */
export const webhookLookEvery = Duration.seconds(1)

/** Sends Crawls' deliveries, as the module's comment says. */
export class WebhookSender extends Context.Service<WebhookSender, {
  /**
   * Sends one delivery the outbox gave out, and settles it. Its body is
   * made from its event; a page whose event would take more than
   * `maxWebhookDeliveryBytes` is sent without the page
   * (`CrawlPageEndedOmitted`). Its try is begun (`WebhookOutbox.begin`), and
   * the whole of it, signing and the post with its URL's check included,
   * ends by the moment `begin` gives, or is a failed try; nothing is sent
   * when no time is left. The receiver takes it with a 2xx answer, and any
   * other answer, or none, is a failed try, and so is an answer that came
   * after that moment. An event that cannot be read or made into a body is a
   * failed try too, so that it is given up in time. Gives `Lost`, and sends
   * nothing, when its try could not begin, its Crawl among them no longer
   * kept by the moment the try would end (`WebhookOutbox.begin`), or when
   * its Crawl is no longer kept, past its time and past what its deliveries
   * keep it for (`WebhookOutbox.removalHold`), so that no delivery is sent
   * whose try could end after the Crawl's pages, which one may point to, are
   * no longer read; it is removed with the Crawl.
   */
  readonly deliver: (delivery: Delivery) => Effect.Effect<Settled, WebhookOutboxFailed>
}>()("xrio/engine/WebhookSender") {}

const encodeDelivery = Schema.encodeEffect(Schema.toCodecJson(CrawlDelivery))

/** A delivery's body: the delivery's JSON, in UTF-8. */
const bodyOf = (delivery: CrawlDelivery) =>
  encodeDelivery(delivery).pipe(Effect.map((json) => new TextEncoder().encode(JSON.stringify(json))))

/** A page's end without the page, read from the Crawl's pages at the cursor of its position. */
const withoutPage = (
  crawl: JobId,
  event: Extract<CrawlEvent, { readonly type: "crawlPageEnded" }>
): CrawlPageEndedOmitted => {
  const { url, status, depth } = event.page
  const cursor = omittedPageCursor(crawl, event.position)
  return {
    type: "crawlPageEnded",
    sequence: event.sequence,
    position: event.position,
    pageOmitted: { url, status, depth, ...(cursor === undefined ? {} : { cursor }) }
  }
}

/**
 * What a delivery's event gives: its body (`Made`); none, as the event
 * cannot be read or made into one, which is a failed try (`Unmade`); or none,
 * as its Crawl is no longer kept, when nothing is sent and no try counted
 * (`NotKept`).
 */
type DeliveryBody =
  | { readonly _tag: "Made"; readonly body: Uint8Array }
  | { readonly _tag: "Unmade" }
  | { readonly _tag: "NotKept" }

const made = (body: Uint8Array): DeliveryBody => ({ _tag: "Made", body })
const unmade: DeliveryBody = { _tag: "Unmade" }
const notKept: DeliveryBody = { _tag: "NotKept" }

// The warning for each way a delivery's event gives no body.
const unsentMessages: Record<Exclude<DeliveryBody["_tag"], "Made">, string> = {
  Unmade: "A Crawl's event could not be made into a delivery",
  NotKept: "A Crawl is no longer kept, with a webhook delivery still to send, which is not sent"
}

/** Whether a receiver's status takes a delivery: a 2xx. */
const takes = (status: number) => status >= 200 && status < 300

/**
 * Why a try was not taken: the Guard refused where it leads, it had no
 * answer, its time ended, or its answer came after that.
 */
type TryFailure = "WebhookRefused" | "WebhookUnanswered" | "timeout" | "late"

// Each kind's log line: a warning for a refusal by the Guard, which no try
// changes until the webhooks' list does, and debug for the rest.
const tryFailures: Record<TryFailure, { readonly warns: boolean; readonly message: string }> = {
  WebhookRefused: { warns: true, message: "A webhook's try was refused where it leads" },
  WebhookUnanswered: { warns: false, message: "A webhook's try had no answer" },
  timeout: { warns: false, message: "A webhook's try ran out of time" },
  late: { warns: false, message: "A webhook's answer came after its try's end" }
}

// Logs why a try was not taken, by its kind alone, since a failure's reason
// can name the receiver's address.
const logFailure = (delivery: Delivery, failure: TryFailure) => {
  const { warns, message } = tryFailures[failure]
  return (warns ? Effect.logWarning : Effect.logDebug)(message).pipe(
    Effect.annotateLogs({ job: delivery.job, sequence: delivery.sequence, failure })
  )
}

/**
 * Names `delivery`, a last try that began, left to its lease as the Engine
 * stopped writing, newer version `found`: the newer Engine counts the try as
 * failed once the lease runs out, and gives the delivery up, whether its
 * receiver took it or not.
 */
const named = (delivery: Delivery, found: NewerDatabase) =>
  Effect.logError(
    "A Crawl's webhook delivery was on its last try as the Engine stopped writing, so the newer Engine " +
      "gives it up once its lease runs out"
  ).pipe(
    Effect.annotateLogs({ job: delivery.job, sequence: delivery.sequence, found: found.found }),
    Effect.ignoreCause
  )

/** Builds the sender on the outbox, the webhooks' post and the Crawler. */
export const make = Effect.fn("WebhookSender.make")(function*() {
  const outbox = yield* WebhookOutbox
  const { newer } = yield* Storage
  const webhooks = yield* WebhookPost
  const crawler = yield* Crawler
  // One event is read and made into a body at a time, since a page's event
  // can hold its whole result, far more than any body sent.
  const reading = yield* Semaphore.make(1)

  // What `delivery`'s event gives, as `DeliveryBody` says: its body, at most
  // `maxWebhookDeliveryBytes`, or why there is none, which is logged naming
  // its job and event. A failure's own message, which may quote the page, is
  // not passed on.
  const deliveryBody = (delivery: Delivery): Effect.Effect<DeliveryBody> =>
    Effect.gen(function*() {
      const found = yield* crawler.event(delivery.job, delivery.sequence)
      if (Option.isNone(found)) return unmade
      const event = found.value
      const whole = yield* bodyOf({ kind: "crawl", id: delivery.job, event })
      if (whole.length <= maxWebhookDeliveryBytes) return made(whole)
      if (event.type !== "crawlPageEnded") return unmade
      // A page's URL is bounded, so its end without the page always fits.
      const omitted = yield* bodyOf({ kind: "crawl", id: delivery.job, event: withoutPage(delivery.job, event) })
      return omitted.length <= maxWebhookDeliveryBytes ? made(omitted) : unmade
    }).pipe(
      reading.withPermits(1),
      Effect.catchTag("NotFound", () => Effect.succeed(notKept)),
      Effect.orElseSucceed(() => unmade),
      Effect.tap((result) =>
        result._tag === "Made" ? Effect.void : Effect.logWarning(unsentMessages[result._tag]).pipe(
          Effect.annotateLogs({ job: delivery.job, sequence: delivery.sequence })
        )
      )
    )

  // One try of `delivery` with `body`, which must end by `endsBy`, in
  // milliseconds since 1970: the whole of it, the URL's check that `post`
  // makes before its request included, is bounded by the time left then.
  const tryOnce = (delivery: Delivery, body: Uint8Array, endsBy: number) =>
    Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      if (endsBy <= now) return "failed" as const
      const left = Duration.millis(endsBy - now)
      return yield* Effect.gen(function*() {
        const signed = yield* signWebhook({ secret: delivery.secret, id: delivery.id, sentAtMs: now, body })
        const status = yield* webhooks.post({ url: delivery.url, id: delivery.id, signed, body, endsBy })
        yield* Effect.annotateCurrentSpan({ "http.status": status })
        // Read against the moment itself, not only the timer: an answer whose
        // callback ran after it, before the timer's, came too late to take.
        if ((yield* Clock.currentTimeMillis) > endsBy) {
          return yield* Effect.as(logFailure(delivery, "late"), "failed" as const)
        }
        return takes(status) ? "taken" as const : "failed" as const
      }).pipe(
        Effect.timeoutOrElse({
          duration: left,
          orElse: () => Effect.as(logFailure(delivery, "timeout"), "failed" as const)
        }),
        Effect.catch((error) => Effect.as(logFailure(delivery, error._tag), "failed" as const))
      )
    })

  // The last tries that began and whose end could not be written before the
  // Engine stopped writing, as on a lock held past the wait, left to their
  // lease: named should it stop writing before that runs out.
  const leftToLease = new Set<Delivery>()
  yield* Effect.forkScoped(
    Effect.flatMap(newer.found, (found) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.forEach(
          [...leftToLease].filter((delivery) => delivery.leaseEndsAt > now),
          (delivery) => named(delivery, found),
          { discard: true }
        )))
  )

  // Names `delivery`, whose try began, when it was its last and its end
  // could not be written, or the try was stopped, once the Engine has
  // stopped writing; keeps it to be named should the Engine stop writing
  // while its lease lasts, when its end could not be written before.
  const nameLastTry = (delivery: Delivery, ended: "refused" | "stopped") =>
    delivery.tries + 1 < delivery.triesAllowed ? Effect.void : Effect.flatMap(
      newer.foundNow,
      Option.match({
        onNone: () =>
          ended === "refused"
            ? Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.sync(() => {
                for (const left of leftToLease) if (left.leaseEndsAt <= now) leftToLease.delete(left)
                leftToLease.add(delivery)
              }))
            : Effect.void,
        onSome: (found) => named(delivery, found)
      })
    )

  // Begins and sends `delivery`'s try, and settles it; `Lost` when it could
  // not begin, or its Crawl is no longer kept, which leaves its lease to run
  // out, and counts no try. A try that began and is left to its lease, its
  // end refused or the try stopped, is named when it was the last
  // (`nameLastTry`).
  const sendAndSettle = (delivery: Delivery) =>
    Effect.suspend(() => {
      let begun = false
      const nameIfBegun = (ended: "refused" | "stopped") =>
        Effect.suspend(() => begun ? nameLastTry(delivery, ended) : Effect.void)
      return Effect.gen(function*() {
        const body = yield* deliveryBody(delivery)
        if (body._tag === "NotKept") return { _tag: "Lost" } as const
        let outcome: Outcome = "failed"
        if (body._tag === "Made") {
          const endsBy = yield* outbox.begin(delivery)
          if (Option.isNone(endsBy)) return { _tag: "Lost" } as const
          begun = true
          outcome = yield* tryOnce(delivery, body.body, endsBy.value)
        }
        return yield* outbox.settle(delivery, outcome).pipe(Effect.tapError(() => nameIfBegun("refused")))
      }).pipe(Effect.onInterrupt(() => nameIfBegun("stopped")))
    })

  const deliver = Effect.fn("WebhookSender.deliver")(function*(delivery: Delivery) {
    yield* Effect.annotateCurrentSpan({
      job: delivery.job,
      "webhook.sequence": delivery.sequence,
      "webhook.attempt": delivery.tries + 1,
      "webhook.host": new URL(delivery.url).hostname
    })
    const settled = yield* sendAndSettle(delivery)
    yield* Effect.annotateCurrentSpan({ "webhook.outcome": settled._tag })
    if (settled._tag === "GivenUp") {
      yield* Effect.logWarning("A Crawl's webhook delivery was given up after its last try").pipe(
        Effect.annotateLogs({ job: delivery.job, sequence: delivery.sequence })
      )
    }
    return settled
  })

  return WebhookSender.of({ deliver })
})

/**
 * Sends deliveries until the scope closes: looks at the outbox for as many
 * as there is room for in flight (`maxWebhookDeliveriesInFlight`), sends
 * each beside the others, and looks again once one ends, or after
 * `webhookLookEvery`. A failure of the outbox is logged, naming no URL or
 * secret, and the next look goes on. Once the Engine stops writing
 * (`Storage.untilNewer`), it looks no more, and ends once the tries in
 * flight have.
 */
export const send = Effect.gen(function*() {
  const outbox = yield* WebhookOutbox
  const { newer } = yield* Storage
  const { deliver } = yield* WebhookSender
  const running = yield* FiberSet.make<void>()
  const ended = yield* Queue.sliding<void>(1)
  let inFlight = 0
  const look = Effect.gen(function*() {
    const room = maxWebhookDeliveriesInFlight - inFlight
    if (room <= 0) return
    const deliveries = yield* outbox.take(room).pipe(
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("The webhooks' outbox could not be read").pipe(
            Effect.annotateLogs({ reason: error.reason })
          ),
          []
        )
      )
    )
    for (const delivery of deliveries) {
      inFlight += 1
      yield* FiberSet.run(
        running,
        deliver(delivery).pipe(
          Effect.catch((error) =>
            Effect.logWarning("A Crawl's webhook delivery could not be settled").pipe(
              Effect.annotateLogs({ job: delivery.job, reason: error.reason })
            )
          ),
          // Named by its job alone: a defect's own message is not read for what it holds.
          Effect.catchDefect(() =>
            Effect.logError("A Crawl's webhook delivery ended in a defect").pipe(
              Effect.annotateLogs({ job: delivery.job, sequence: delivery.sequence })
            )
          ),
          Effect.ensuring(Effect.andThen(Effect.sync(() => inFlight -= 1), Queue.offer(ended, undefined)))
        )
      )
    }
  }).pipe(Effect.withSpan("WebhookSender.look"))
  // It looks no more once the Engine stops writing (`untilNewer`), and waits
  // for the tries in flight, so that one on its last try is named as its
  // end is refused (`nameLastTry`).
  yield* untilNewer(
    newer,
    look.pipe(
      Effect.andThen(
        Queue.take(ended).pipe(Effect.timeoutOrElse({ duration: webhookLookEvery, orElse: () => Effect.void }))
      ),
      Effect.forever
    )
  )
  return yield* FiberSet.awaitEmpty(running)
}).pipe(Effect.scoped)

/** The sender, on the outbox, the webhooks' post and the Crawler. */
export const layer = Layer.effect(WebhookSender, make())

/**
 * Sends deliveries in the background until the layer's scope closes, or the
 * Engine stops writing (`send`), on the sender and the outbox.
 */
export const sending = Layer.effectDiscard(Effect.forkScoped(send))
