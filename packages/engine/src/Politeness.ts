// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Context, Duration, Effect, Layer, Option, Schema, Scope, Semaphore } from "effect"
import * as Monotonic from "./Monotonic.ts"
import type { Site } from "./Site.ts"

const Milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// Each default applies to a limit the settings leave out.
const defaultMaxInFlight = Effect.succeed(2)
const defaultIntervalMs = Effect.succeed(1_000)
const defaultBackoffMs = Effect.succeed(1_000)
const defaultMaxBackoffMs = Effect.succeed(60_000)

/**
 * How hard the Engine may load each Site, across all its Sessions. A request
 * is a page a Session loads; a page loaded again, in another Session or
 * Mode, is a new request.
 */
export const SiteLimits = Schema.Struct({
  /**
   * How many of a Site's requests may be in flight at once: 2 by default. A
   * read of a file to judge a URL, as an origin's robots.txt, takes no place
   * among them (`Place`), though it waits for the interval and the Site's
   * holds as any request does: while one is in flight, the Site can have one
   * request more in flight than this, for each such read. A discovery reads
   * each origin's robots.txt once while it keeps what it read.
   */
  maxInFlight: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.withDecodingDefault(defaultMaxInFlight)),
  /**
   * The least time between the starts of two of a Site's requests: 1,000 ms
   * by default, so a new request a second. A request exempt from it
   * (`Interval`) does not wait for it while none of the Site's other
   * requests is in flight, though it sets it for the requests after it.
   */
  intervalMs: Milliseconds.pipe(Schema.withDecodingDefault(defaultIntervalMs)),
  /**
   * How long a Site's first error in a row holds its next request: 1,000 ms
   * by default, doubled for each further one. An error is an answer of 429
   * or 5xx, or none.
   */
  backoffMs: Milliseconds.pipe(Schema.withDecodingDefault(defaultBackoffMs)),
  /** The longest hold for errors in a row: 60,000 ms by default. */
  maxBackoffMs: Milliseconds.pipe(Schema.withDecodingDefault(defaultMaxBackoffMs)),
  /**
   * Whether a 429's or a 503's `Retry-After` holds the Site for as long as it
   * asks: false by default, when the Site's errors hold it by the backoff
   * alone. Whether to wait as a site asks is the user's to choose, since a
   * site that refuses one visit may serve the next, sent well before the
   * time it names.
   */
  honorRetryAfter: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * The longest `Retry-After` that is honored, given only with
   * `honorRetryAfter`; a longer one holds the Site this long. Without it,
   * every one is honored in full.
   */
  maxRetryAfterMs: Schema.optionalKey(Milliseconds)
}).check(
  // A cap given without honoring would be read as a choice to honor and then never apply.
  Schema.makeFilter((limits) =>
    limits.maxRetryAfterMs === undefined || limits.honorRetryAfter
      ? undefined
      : "maxRetryAfterMs applies only with honorRetryAfter: true"
  )
)
export type SiteLimits = typeof SiteLimits.Type

/** The Site limits as settings give them, each one left out taking its default. */
export type SiteLimitsSettings = typeof SiteLimits.Encoded

/** The Site limits in the settings cannot be used. */
export class InvalidSiteLimits extends Schema.TaggedError<InvalidSiteLimits>()("InvalidSiteLimits", {
  reason: Schema.String
}) {}

/**
 * A request had no turn among its Site's requests by its deadline, and so
 * never started. When the Site's errors or its `Retry-After` held it,
 * `heldUntil` says until when, in milliseconds since the epoch, so that a
 * request that can wait knows how long, and `heldForMs` how much of the hold
 * was left as it was reported, measured on the monotonic clock, so that how
 * long the request would wait can be weighed without reading the wall clock
 * again.
 *
 * `heldUntil` can be past the latest time a `Date` holds, for a hold kept to
 * that time: after a step forward of the wall clock since the hold came, or
 * by a millisecond as the two clocks round to the millisecond apart.
 */
export class NoTurnInTime extends Schema.TaggedError<NoTurnInTime>()("NoTurnInTime", {
  site: Schema.String,
  reason: Schema.String,
  /**
   * Whether the Site's limits kept the request from its turn or its start:
   * its hold, the interval between its requests, or its requests in flight.
   * False when only the request's deadline had come as it asked, as when the
   * work before its start, such as opening its page, took its time.
   */
  bySiteLimits: Schema.Boolean,
  heldUntil: Schema.optionalKey(Schema.Number),
  heldForMs: Schema.optionalKey(Schema.Number)
}) {}

/**
 * How a Site answered one of its requests: with an HTTP status, or not at
 * all, the request having failed on the network, as when the site refused or
 * reset the connection.
 */
export type Answer = Responded | { readonly _tag: "NoResponse" }

/** An answer with an HTTP status, and the `Retry-After` it gave, if any. */
export type Responded = { readonly _tag: "Responded"; readonly status: number; readonly retryAfter: string | undefined }

/**
 * One request's turn among its Site's requests: a place in flight, held
 * until the scope it was taken in closes, unless the turn is beside the
 * places (`Place`), and then the request's start.
 */
export interface Turn {
  /**
   * Waits for the request to start, right before it is sent: until
   * `intervalMs` has passed since the Site's last start, unless the turn is
   * exempt from it (`Interval`) and no other request of the Site is in
   * flight as it starts, and no hold is left, and before the turn's
   * deadline, so that the request has time to
   * run. Another request may start first, or the Site's errors hold it,
   * while this one waits. Fails at once when the request cannot start
   * before its deadline: with the Site's hold when one that has not ended
   * lasts until the deadline or later, even once the deadline has come or
   * when the interval would also keep it; otherwise for no time left once
   * the deadline has come; otherwise for the interval when it would start
   * the request at the deadline or later. Once per turn.
   */
  readonly start: Effect.Effect<void, NoTurnInTime>
  /**
   * Fails at once as `start` would, except for the interval, so that a
   * request can check its time before it prepares its start, as by opening
   * its page. It fails with the Site's hold when one that has not ended
   * lasts until the deadline or later, even once the deadline has come, and
   * otherwise for no time left once the deadline has come. The clock and the
   * hold are read at one moment, so that a hold recorded as the deadline
   * comes is not passed over for it.
   */
  readonly checkHold: Effect.Effect<void, NoTurnInTime>
  /**
   * Waits for the request to start as `start` does, but exempt from the
   * interval, as `"Exempt"` makes a turn (`Interval`), when `exempt()` holds
   * in the step that takes the start: for a request that is exempt only on a
   * connection kept from the request before, which may close while it
   * waits, so that a request that would go on a new one keeps the interval.
   * Takes no start, and changes nothing of the Site's, when `ready()` does
   * not hold in that step, as when that connection closed while it waited:
   * false then, true once started. Once per turn, `start` included.
   */
  readonly startExemptWhen: (
    exempt: () => boolean,
    ready: () => boolean
  ) => Effect.Effect<boolean, NoTurnInTime>
  /**
   * Tells the Site's limits how the Site answered the request, once for each
   * response it gave, as when a page replaces itself. An answer of 429 or
   * 5xx, or none, is an error, which holds the Site's next request
   * (`backoffMs`); another answer ends the errors in a row. With
   * `honorRetryAfter`, a 429 or 503 holds it at least as long as its
   * `Retry-After` asks, up to `maxRetryAfterMs` if the settings give one.
   */
  readonly answered: (answer: Answer) => Effect.Effect<void>
}

/**
 * Whether a request's turn takes one of its Site's places in flight
 * (`Politeness.turn`): `"InFlight"`, as a page's does, or `"Beside"`, for a
 * file read to judge a URL, as an origin's robots.txt (`Fetcher.fetchFile`).
 * Such a read keeps to the interval and the Site's holds, and its answer
 * counts as any request's, but it takes no place: the judge of a page's
 * redirect runs while the page holds its place, and so must never wait for
 * one of its Site's places, which with `maxInFlight` 1 would be the page's
 * own (`SiteLimits.maxInFlight`).
 */
export type Place = "InFlight" | "Beside"

/**
 * Whether a request's start waits for the interval since its Site's last
 * start (`SiteLimits.intervalMs`): `"Kept"`, as every request's does but
 * one, or `"Exempt"`, for a Search Backend's first results page asked for in
 * the Session that backend keeps across Searches, which asks for one such
 * page at a time, as a person searching does. It is exempt only when no
 * other request of its Site held a place in flight or waited for one at any
 * time from its asking for its turn to its start, and none is in flight as
 * it starts: as when it follows the Search before it, which ended before it
 * asked. A request that overlapped another so, as another Search's page in
 * a Fresh Session, a page read without a browser, or a Search's that waited
 * for its place behind one, waits for the interval as any request does,
 * whether it took its place at once or not, the kept Session's included. An exempt
 * start still sets the interval for the requests after it, and waits for its
 * Site's holds and its place in flight as any request does. A page in a
 * Fresh Session is never exempt, so that Searches that run side by side keep
 * every limit.
 */
export type Interval = "Kept" | "Exempt"

/**
 * Tells `turn` of one response's answer once, from whichever of the readers
 * of that response reads it first, as when its headers and its body are
 * read apart: the others are told nothing. The claim and the telling are
 * one step that cannot be interrupted between them, so that a reader that
 * finds the answer claimed, and goes on to stop the one that claimed it,
 * cannot stop its telling, and the Site's limits never miss the answer.
 */
export const answeredOnce = (turn: Pick<Turn, "answered">): (answer: Answer) => Effect.Effect<void> => {
  let answered = false
  return (answer) =>
    Effect.uninterruptible(Effect.suspend(() => {
      if (answered) return Effect.void
      answered = true
      return turn.answered(answer)
    }))
}

/**
 * The responses to a page's documents, each told to a turn once, from what
 * three readers report of them: the network, as a response's headers arrive;
 * a reader of a body read before the page gets it; and the page, as it gets
 * its response. Each response is named by its document, the loader's id of
 * the page's document, and by how many times the document's request was sent
 * before the one it answers (`sentBefore`), as after a redirect, which each
 * reader counts from the browser's own reports.
 */
export interface DocumentAnswers {
  /** A response as the network received it. */
  readonly fromNetwork: (document: string, sentBefore: number, answer: Responded) => Effect.Effect<void>
  /** A response whose body is read before the page gets it, as its headers arrive. */
  readonly fromBody: (document: string, sentBefore: number, answer: Responded) => Effect.Effect<void>
  /** The response the page got. */
  readonly fromPage: (document: string, sentBefore: number, answer: Responded) => Effect.Effect<void>
  /** Whether the site has answered: a response was told, read or got. */
  readonly answered: () => boolean
}

/**
 * Whether a response is told as its headers arrive: an error page, which,
 * with its `Retry-After` when honored, holds its Site at once, though the page may get its body,
 * and so the response, much later, or never.
 */
const toldFromHeaders = (answer: Responded) => answer.status >= 400

/**
 * Tells `turn` of each response to a page's documents once, from whichever
 * reader reports it first, whatever the order the readers' reports come in.
 * An error page, an answer of 400 or more, is told as the network received
 * it, or as its body is read or the page gets it, when either comes first;
 * any other answer is told as its body is read or as the page gets it, since
 * a body read may be held so that the page never gets it.
 *
 * No response of a request is taken for another: a 403 the browser threw
 * away to send the request again with a client hint it asked for as
 * critical, and the 429 that follows it, are told apart whatever their
 * statuses, as the responses before and after a redirect are. Each claim and
 * its telling are one step that cannot be interrupted between them, as in
 * `answeredOnce`.
 */
export const documentAnswers = (turn: Pick<Turn, "answered">): DocumentAnswers => {
  // The responses told, each by how many times its document's request was sent before it, and its document.
  const told = new Set<string>()
  let answered = false
  const tellOnce = (document: string, sentBefore: number, answer: Responded) =>
    Effect.uninterruptible(Effect.suspend(() => {
      answered = true
      const response = `${sentBefore} ${document}`
      if (told.has(response)) return Effect.void
      told.add(response)
      return turn.answered(answer)
    }))
  return {
    fromNetwork: (document, sentBefore, answer) =>
      toldFromHeaders(answer) ? tellOnce(document, sentBefore, answer) : Effect.void,
    fromBody: tellOnce,
    fromPage: tellOnce,
    answered: () => answered
  }
}

/**
 * The politeness limits: each Site's requests, across all Sessions, start
 * one at a time, `intervalMs` apart, at most `maxInFlight` at once beside the
 * reads that take no place (`Place`), and wait while the Site's errors, or
 * its `Retry-After` when honored, hold it. Requests take their
 * places in flight in the order they ask, and each starts as soon as the
 * interval and the Site's holds allow. The interval and the holds are counted
 * on the monotonic clock, so that a step of the wall clock, as from a time
 * sync, neither keeps a request back nor lets it start early. A request the
 * Site's hold keeps is told when the hold ends as a moment on the wall clock,
 * with the time it has left (`NoTurnInTime`); a queue that waits out holds is
 * given each hold's end on the monotonic clock (`holds`).
 */
export class Politeness extends Context.Service<Politeness, {
  /**
   * Waits for a turn for one of `site`'s requests: one of the Site's places in
   * flight, held until the scope closes, taken before `deadline`, in
   * milliseconds on the monotonic clock (`Monotonic`), after which the turn's
   * `start` waits for the request's start. Fails at once when the Site is held
   * until `deadline` or later, and as the Site's hold when no place came in
   * time and a hold that came meanwhile lasts that long. A turn `"Beside"`
   * the places (`Place`) takes none, and so waits for none. One whose
   * `interval` is `"Exempt"` (`Interval`) starts without waiting for the
   * interval when no other request of the Site held a place or waited for
   * one from its asking to its start, and none is in flight then.
   */
  readonly turn: (
    site: Site,
    deadline: Monotonic.Moment,
    place?: Place,
    interval?: Interval
  ) => Effect.Effect<Turn, NoTurnInTime, Scope.Scope>
  /**
   * Fails as `turn` would at once, so that a request that can have no turn
   * need not prepare one: as the Site's hold when an active hold lasts until
   * `deadline` or later, and otherwise for no time left when `deadline` has
   * come. Both are read at one moment, in one step, so that a hold recorded
   * meanwhile cannot be passed over for the deadline.
   */
  readonly checkHold: (site: Site, deadline: Monotonic.Moment) => Effect.Effect<void, NoTurnInTime>
  /**
   * The Sites their errors or their `Retry-After` hold now, until no later
   * than `maxWaitMs` from now, each with when its hold ends, on the
   * monotonic clock, which the limits keep holds on: the holds that a
   * request that may wait so long waits out, for a queue of such requests
   * to start other Sites' first.
   */
  readonly holds: (maxWaitMs: number) => Effect.Effect<ReadonlyMap<Site, Monotonic.Moment>>
  /** The limits, as the settings gave them and the defaults completed them. */
  readonly limits: SiteLimits
}>()("xrio/engine/Politeness") {}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const month = `(?<month>${months.join("|")})`
const time = String.raw`(?<hours>\d{2}):(?<minutes>\d{2}):(?<seconds>\d{2})`
const weekday = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)"
const longWeekday = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)"
// HTTP's three date formats (RFC 9110, section 5.6.7): the preferred one,
// and the obsolete RFC 850 and asctime ones, which a recipient must accept
// too.
const dateFormats = [
  String.raw`^${weekday}, (?<day>\d{2}) ${month} (?<year>\d{4}) ${time} GMT$`,
  String.raw`^${longWeekday}, (?<day>\d{2})-${month}-(?<year>\d{2}) ${time} GMT$`,
  String.raw`^${weekday} ${month} (?<day> \d|\d{2}) ${time} (?<year>\d{4})$`
].map((format) => new RegExp(format))

/**
 * When an HTTP date is, in milliseconds since the epoch, in any of its three
 * formats; undefined for anything else, a date out of range among them. Its
 * day of the week is not checked against the date. A second of 60, a leap
 * second, is the next minute's first. An RFC 850 date's two-digit year is
 * the latest with those digits whose date is no more than 50 years after
 * `now`, as RFC 9110 has a recipient read it.
 */
const httpDate = (value: string, now: number): number | undefined => {
  const fields = dateFormats.map((format) => format.exec(value)?.groups).find((groups) => groups !== undefined)
  if (fields === undefined) return undefined
  const field = (name: string) => Number(fields[name])
  const monthIndex = months.indexOf(fields["month"] ?? "")
  const [day, hours, minutes, seconds] = [field("day"), field("hours"), field("minutes"), field("seconds")] as const
  // `setUTCFullYear`, unlike `Date.UTC`, reads a year below 100 as itself.
  const timeIn = (year: number) => {
    const at = new Date(0)
    at.setUTCFullYear(year, monthIndex, day)
    at.setUTCHours(hours, minutes, seconds)
    return at.getTime()
  }
  const digits = fields["year"] ?? ""
  let year = Number(digits)
  if (digits.length === 2) {
    const fiftyYearsOn = new Date(now)
    fiftyYearsOn.setUTCFullYear(fiftyYearsOn.getUTCFullYear() + 50)
    const thisYear = new Date(now).getUTCFullYear()
    const inThisCentury = thisYear - (thisYear % 100) + year
    year = [inThisCentury + 100, inThisCentury].find((candidate) => timeIn(candidate) <= fiftyYearsOn.getTime())
      ?? inThisCentury - 100
  }
  // Day 0 of the next month is this month's last.
  const lastDay = new Date(0)
  lastDay.setUTCFullYear(year, monthIndex + 1, 0)
  const inRange = day >= 1 && day <= lastDay.getUTCDate() && hours <= 23 && minutes <= 59 && seconds <= 60
  return inRange ? timeIn(year) : undefined
}

/**
 * How many milliseconds past `now` a `Retry-After` value asks to wait: a
 * number of seconds, or an HTTP date, such as `Sun, 06 Nov 1994 08:49:37 GMT`
 * (RFC 9110, section 10.2.3), where a past date asks for no wait. Undefined
 * for anything else.
 */
export const retryAfterOf = (value: string, now: number): number | undefined => {
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000
  const at = httpDate(trimmed, now)
  return at === undefined ? undefined : Math.max(0, at - now)
}

/** Whether an answer is one of a Site's errors, which hold its next request. */
const isError = (answer: Answer) =>
  answer._tag === "NoResponse" || answer.status === 429 || (answer.status >= 500 && answer.status <= 599)

// The latest time a Date holds: a hold is kept no longer than to it, as the
// wall clock reads when the hold comes, so that it still reads as a date.
const latestTime = 8_640_000_000_000_000

/**
 * The failure of a request whose Site is held past its deadline, until
 * `until`, which the clocks read at one moment, `read`, report as a moment on
 * the wall clock, and as the hold's time left.
 */
const held = (site: Site, until: Monotonic.Moment, read: Monotonic.Readings) => {
  const heldUntil = Monotonic.toWallClock(until, read)
  // A step forward of the wall clock since the hold came can put its end past
  // the latest date, which the end is still reported as, exactly.
  const when = heldUntil <= latestTime
    ? `until ${new Date(heldUntil).toISOString()}`
    : `past ${new Date(latestTime).toISOString()}, the latest date`
  return new NoTurnInTime({
    site,
    reason: `its errors or its Retry-After hold it ${when}`,
    bySiteLimits: true,
    heldUntil,
    heldForMs: until - read.now
  })
}

/** The failure of a request asked for once its deadline has come. */
const noTimeLeft = (site: Site) =>
  new NoTurnInTime({ site, reason: "no time was left for the request", bySiteLimits: false })

/**
 * When a hold read at `now` ends, if it keeps a request from starting before
 * `deadline`: only a hold that has not ended, and lasts until the deadline or
 * later. Undefined for any other. All three are on the monotonic clock.
 */
const holdPast = (heldUntil: Monotonic.Moment, now: Monotonic.Moment, deadline: Monotonic.Moment) =>
  heldUntil >= deadline && heldUntil > now ? heldUntil : undefined

/** What the limits keep of a Site while it has requests, and until its holds have passed. */
interface SiteState {
  /** The Site's places in flight. */
  readonly places: Semaphore.Semaphore
  /** Its requests waiting for a turn or in flight. */
  requests: number
  /**
   * Its requests that hold a place in flight or wait for one, each marked
   * overlapped once another of them is there with it.
   */
  readonly asking: Set<{ overlapped: boolean }>
  /** Its requests started whose turns have not ended: those in flight, reads beside the places among them. */
  started: number
  /** When its next request may start, `intervalMs` after the last one started, on the monotonic clock. */
  nextStart: Monotonic.Moment
  /**
   * Until when its errors or its `Retry-After` hold it, on the monotonic
   * clock: `neverHeld` while they never have.
   */
  heldUntil: Monotonic.Moment
  /** Its errors in a row. */
  errors: number
}

/**
 * A Site's `heldUntil` while it has never been held: earlier than any moment
 * of the clock, so that it neither holds nor delays a request.
 */
const neverHeld = Monotonic.at(Number.NEGATIVE_INFINITY)

// How often the limits forget the Sites they no longer need to keep.
const sweepMs = 60_000

/** Builds the politeness limits from the settings. */
export const make = Effect.fn("Politeness.make")(function*(settings: SiteLimitsSettings) {
  const limits = yield* Schema.decodeEffect(SiteLimits)(settings).pipe(
    Effect.mapError((error) => new InvalidSiteLimits({ reason: error.message }))
  )
  const sites = new Map<Site, SiteState>()
  let sweptAt = yield* Monotonic.now

  // A Site is forgotten once it has no request and its holds have passed by
  // the longest backoff, so that its errors in a row are forgotten too.
  const sweep = (now: Monotonic.Moment) => {
    if (now - sweptAt < sweepMs) return
    sweptAt = now
    for (const [site, state] of sites) {
      if (state.requests === 0 && now >= Math.max(state.nextStart, state.heldUntil) + limits.maxBackoffMs) {
        sites.delete(site)
      }
    }
  }

  // The Site's state, counting one more request, which `leave` counts out.
  const enter = (site: Site, now: Monotonic.Moment): SiteState => {
    sweep(now)
    const known = sites.get(site)
    const state = known ?? {
      places: Semaphore.makeUnsafe(limits.maxInFlight),
      requests: 0,
      asking: new Set(),
      started: 0,
      nextStart: now,
      heldUntil: neverHeld,
      errors: 0
    }
    if (known === undefined) sites.set(site, state)
    state.requests++
    return state
  }
  const leave = (state: SiteState) => {
    state.requests--
  }

  const answered = Effect.fn("Politeness.answered")(function*(site: Site, state: SiteState, answer: Answer) {
    if (!isError(answer)) {
      state.errors = 0
      return
    }
    // The wall clock for a `Retry-After` date, which is its time; the
    // monotonic clock for the hold, which only this Engine reads.
    const { now, wallNow } = yield* Clock.clockWith((clock) => Effect.sync(() => Monotonic.bothOf(clock)))
    state.errors++
    // The exponent stops at 1,000, short of 2 ** 1024, which is Infinity,
    // and 0 * Infinity is NaN: a backoff of 0 stays 0 however many errors
    // come in a row.
    const backoff = Math.min(limits.maxBackoffMs, limits.backoffMs * 2 ** Math.min(state.errors - 1, 1_000))
    const asked = limits.honorRetryAfter && answer._tag === "Responded"
        && (answer.status === 429 || answer.status === 503) && answer.retryAfter !== undefined
      ? retryAfterOf(answer.retryAfter, wallNow)
      : undefined
    const retryAfter = Math.min(limits.maxRetryAfterMs ?? Infinity, asked ?? 0)
    // No longer than to the latest time a date holds, as the wall clock now reads, so that the end reads as a date.
    const holdMs = Math.min(Math.max(backoff, retryAfter), latestTime - wallNow)
    state.heldUntil = Monotonic.at(Math.max(state.heldUntil, Monotonic.after(now, holdMs)))
    yield* Effect.logInfo("The Site's next request waits after its error").pipe(
      Effect.annotateLogs({
        site,
        answer: answer._tag === "Responded" ? answer.status : "none",
        errorsInARow: state.errors,
        waitMs: state.heldUntil - now
      })
    )
  })

  /**
   * Why a request cannot start before `deadline`, from the clocks and its
   * Site's hold read at one moment, `now` on the monotonic clock and `wallNow`
   * on the wall clock, by which a hold is reported; undefined when neither
   * keeps it. With `nextStart`, the interval is weighed too. When a hold, the
   * deadline and the interval meet, the first of these that applies is the
   * reason:
   *
   * 1. A hold that has not ended and lasts until the deadline or later, even
   *    at the deadline and whatever the interval, because its end is what a
   *    request that can wait needs: by it a Batch hands its page back.
   * 2. The deadline, once it has come, whatever the interval, so that a
   *    request at its deadline fails for the same reason at its turn as at
   *    its start.
   * 3. The interval, when it would start the request at the deadline or later.
   */
  const noStart = (
    site: Site,
    deadline: Monotonic.Moment,
    read: {
      readonly now: Monotonic.Moment
      readonly wallNow: number
      readonly heldUntil: Monotonic.Moment
      readonly nextStart?: Monotonic.Moment
    }
  ): NoTurnInTime | undefined => {
    const until = holdPast(read.heldUntil, read.now, deadline)
    // A hold read once the deadline has come is the Site's limits too, even
    // one that came after the deadline, as when the request's page took that
    // long to open while another request was refused: the Site refuses its
    // requests then, so a caller that turns to another site for a page its
    // Site holds does so rightly.
    if (until !== undefined) return held(site, until, read)
    if (read.now >= deadline) return noTimeLeft(site)
    if (read.nextStart !== undefined && read.nextStart >= deadline) {
      return new NoTurnInTime({ site, reason: `its requests start ${limits.intervalMs} ms apart`, bySiteLimits: true })
    }
    return undefined
  }

  // Another request may start first, or an error hold the Site, while this
  // one waits, so the wait is checked again when it ends.
  const start = Effect.fn("Politeness.start")(function*(
    site: Site,
    state: SiteState,
    deadline: Monotonic.Moment,
    interval: () => Interval,
    request: { started: boolean; readonly overlapped: boolean },
    ready: () => boolean = () => true
  ) {
    while (true) {
      // One synchronous step from reading the clocks and the Site to taking
      // the start, so that no other request can start, and no hold come,
      // between them.
      const { now, startsAt, failure, unready } = yield* Clock.clockWith((clock) =>
        Effect.sync(() => {
          const read = Monotonic.bothOf(clock)
          // A request no longer ready to go takes no start, which would set the interval for the requests after it.
          if (!ready()) return { now: read.now, startsAt: read.now, failure: undefined, unready: true }
          // An exempt start may come now, whatever the interval, which it still
          // sets below, but only with none of the Site's other requests in
          // flight, and only for a request no other of the Site's overlapped
          // from its asking on: beside one, it is no follow-up of a Search
          // before it.
          const exempt = interval() === "Exempt" && state.started === 0 && !request.overlapped
          const nextStart = exempt ? read.now : state.nextStart
          const step = {
            now: read.now,
            startsAt: Math.max(read.now, nextStart, state.heldUntil),
            failure: noStart(site, deadline, { ...read, heldUntil: state.heldUntil, nextStart })
          }
          if (step.failure === undefined && step.startsAt === read.now) {
            state.nextStart = Monotonic.after(read.now, limits.intervalMs)
            state.started++
            request.started = true
          }
          return { ...step, unready: false }
        })
      )
      if (failure !== undefined) return yield* failure
      if (unready) return false
      if (startsAt === now) return true
      // No reason to fail means the clock, the interval and the hold all fall
      // before the deadline, so this wait ends before it.
      yield* Effect.sleep(Duration.millis(startsAt - now))
    }
  })

  const checkHold = Effect.fn("Politeness.checkHold")(function*(site: Site, deadline: Monotonic.Moment) {
    return yield* Clock.clockWith((clock) =>
      Effect.suspend(() => {
        const failure = noStart(site, deadline, {
          ...Monotonic.bothOf(clock),
          heldUntil: sites.get(site)?.heldUntil ?? neverHeld
        })
        return failure === undefined ? Effect.void : Effect.fail(failure)
      })
    )
  })

  const holds = Effect.fn("Politeness.holds")(function*(maxWaitMs: number) {
    const now = yield* Monotonic.now
    const holding = new Map<Site, Monotonic.Moment>()
    for (const [site, { heldUntil }] of sites) {
      if (heldUntil > now && heldUntil - now <= maxWaitMs) holding.set(site, heldUntil)
    }
    return holding
  })

  // A place in flight, in the order asked for, kept until the scope closes.
  const takePlace = Effect.fn("Politeness.takePlace")(function*(
    site: Site,
    state: SiteState,
    deadline: Monotonic.Moment
  ) {
    const scope = yield* Scope.Scope
    const waitMs = deadline - (yield* Monotonic.now)
    // A place that came at the deadline, after a hold that came meanwhile,
    // fails the turn as at its start, with the hold or for no time left, and
    // goes back at once, so that another request can take it while this
    // one's scope is still open.
    const placed = yield* Effect.uninterruptibleMask((restore) =>
      restore(state.places.take(1)).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(0, waitMs))),
        Effect.tap((taken) =>
          Option.isSome(taken)
            ? checkHold(site, deadline).pipe(
              Effect.tapError(() => state.places.release(1)),
              Effect.andThen(Scope.addFinalizer(scope, state.places.release(1)))
            )
            : Effect.void
        )
      )
    )
    if (Option.isSome(placed)) return placed.value
    // A hold that came while the request waited, and has not ended, would
    // keep it from its start anyway, and says how long the Site stays closed.
    // The hold and the clock read in one step, so that a hold extended
    // meanwhile is the one reported.
    const holding = yield* Clock.clockWith((clock) =>
      Effect.sync(() => {
        const read = Monotonic.bothOf(clock)
        const until = holdPast(state.heldUntil, read.now, deadline)
        return until === undefined ? undefined : held(site, until, read)
      })
    )
    return yield* holding ?? new NoTurnInTime({
      site,
      reason: limits.maxInFlight === 1
        ? "its request in flight did not end in time"
        : `none of its ${limits.maxInFlight} requests in flight ended in time`,
      bySiteLimits: true
    })
  })

  const turn = Effect.fn("Politeness.turn")(
    function*(site: Site, deadline: Monotonic.Moment, place: Place = "InFlight", interval: Interval = "Kept") {
      const state = yield* Effect.acquireRelease(
        Effect.flatMap(Monotonic.now, (now) => Effect.sync(() => enter(site, now))),
        (entered) => Effect.sync(() => leave(entered))
      )
      // Once started, the request is in flight until the turn's scope closes.
      const request = { started: false, overlapped: false }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (request.started) state.started--
        })
      )
      yield* checkHold(site, deadline)
      if (place === "InFlight") {
        // Among the Site's requests that hold a place or wait for one from
        // its asking until its turn ends: it and every other one there
        // overlap.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            if (state.asking.size > 0) {
              request.overlapped = true
              for (const other of state.asking) other.overlapped = true
            }
            state.asking.add(request)
          }),
          () => Effect.sync(() => state.asking.delete(request))
        )
        yield* takePlace(site, state, deadline)
      }

      return {
        start: Effect.asVoid(start(site, state, deadline, () => interval, request)),
        startExemptWhen: (exempt, ready) =>
          start(site, state, deadline, () => exempt() ? "Exempt" : interval, request, ready),
        checkHold: checkHold(site, deadline),
        // One step, so that an interruption cannot count an error without its hold.
        answered: (answer) => Effect.uninterruptible(answered(site, state, answer))
      } satisfies Turn
    }
  )

  return Politeness.of({ turn, checkHold, holds, limits })
})

/**
 * Prepares what one of `site`'s requests needs, such as a Session, and then
 * takes its turn, in a scope forked from the calling one before preparing:
 * what `prepare` acquires in the calling scope is released before the turn,
 * which keeps its place in flight until then. A caller whose `prepare`
 * acquires in a scope of its own orders that release itself. A request whose
 * Site is held until `deadline` or later, or one at or past its `deadline`,
 * fails before anything is prepared, the first with the hold, so that no
 * Session is made for a request that can have no turn. `place` says whether
 * the turn takes a place in flight, as `Politeness.turn`'s does, and
 * `intervalOf`, from what was prepared, whether its start waits for the
 * interval (`Interval`), as for a page in a Session its caller kept.
 */
export const turnAfter = Effect.fn("Politeness.turnAfter")(function*<A, E, R>(
  politeness: Politeness["Service"],
  site: Site,
  deadline: Monotonic.Moment,
  prepare: Effect.Effect<A, E, R>,
  place: Place = "InFlight",
  intervalOf: (prepared: A) => Interval = () => "Kept"
) {
  const turnScope = yield* Scope.fork(yield* Scope.Scope)
  yield* politeness.checkHold(site, deadline)
  const prepared = yield* prepare
  const turn = yield* politeness.turn(site, deadline, place, intervalOf(prepared)).pipe(Scope.provide(turnScope))
  return { prepared, turn }
})

/** The politeness limits as a Layer, from the settings, for the Engine to provide. */
export const layer = (settings: SiteLimitsSettings = {}) => Layer.effect(Politeness, make(settings))
