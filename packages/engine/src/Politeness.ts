// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Context, Duration, Effect, Layer, Option, Schema, Scope, Semaphore } from "effect"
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
  /** How many of a Site's requests may be in flight at once: 2 by default. */
  maxInFlight: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.withDecodingDefault(defaultMaxInFlight)),
  /**
   * The least time between the starts of two of a Site's requests: 1,000 ms
   * by default, so a new request a second.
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
   * The longest `Retry-After` of a 429 or 503 that is honored; a longer one
   * holds the Site this long. Without it, every one is honored in full.
   */
  maxRetryAfterMs: Schema.optionalKey(Milliseconds)
})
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
 * request that can wait knows how long.
 */
export class NoTurnInTime extends Schema.TaggedError<NoTurnInTime>()("NoTurnInTime", {
  site: Schema.String,
  reason: Schema.String,
  heldUntil: Schema.optionalKey(Schema.Number)
}) {}

/**
 * How a Site answered one of its requests: with an HTTP status, or not at
 * all, the request having failed on the network, as when the site refused or
 * reset the connection.
 */
export type Answer =
  | { readonly _tag: "Responded"; readonly status: number; readonly retryAfter: string | undefined }
  | { readonly _tag: "NoResponse" }

/**
 * One request's turn among its Site's requests: a place in flight, held
 * until the scope it was taken in closes, and then the request's start.
 */
export interface Turn {
  /**
   * Waits for the request to start, right before it is sent: until
   * `intervalMs` has passed since the Site's last start and no hold is
   * left, and before the turn's deadline, so that the request has time to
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
   * Tells the Site's limits how the Site answered the request, once for each
   * response it gave, as when a page replaces itself. An answer of 429 or
   * 5xx, or none, is an error, which holds the Site's next request
   * (`backoffMs`); another answer ends the errors in a row. A 429 or 503
   * holds it at least as long as its `Retry-After` asks, up to
   * `maxRetryAfterMs` if the settings give one.
   */
  readonly answered: (answer: Answer) => Effect.Effect<void>
}

/**
 * The politeness limits: each Site's requests, across all Sessions, start
 * one at a time, `intervalMs` apart, at most `maxInFlight` at once, and wait
 * while the Site's errors or its `Retry-After` hold it. Requests take their
 * places in flight in the order they ask, and each starts as soon as the
 * interval and the Site's holds allow.
 */
export class Politeness extends Context.Service<Politeness, {
  /**
   * Waits for a turn for one of `site`'s requests: one of the Site's places
   * in flight, held until the scope closes, taken before `deadline`, in
   * milliseconds since the epoch, after which the turn's `start` waits for
   * the request's start. Fails at once when the Site is held until
   * `deadline` or later, and as the Site's hold when no place came in time
   * and a hold that came meanwhile lasts that long.
   */
  readonly turn: (site: Site, deadline: number) => Effect.Effect<Turn, NoTurnInTime, Scope.Scope>
  /**
   * Fails as `turn` would at once, so that a request that can have no turn
   * need not prepare one: as the Site's hold when an active hold lasts until
   * `deadline` or later, and otherwise for no time left when `deadline` has
   * come. Both are read at one moment, in one step, so that a hold recorded
   * meanwhile cannot be passed over for the deadline.
   */
  readonly checkHold: (site: Site, deadline: number) => Effect.Effect<void, NoTurnInTime>
  /**
   * The Sites their errors or their `Retry-After` hold now, until no later
   * than `maxWaitMs` from now, each with when its hold ends, in milliseconds
   * since the epoch: the holds that a request that may wait so long waits
   * out, for a queue of such requests to start other Sites' first.
   */
  readonly holds: (maxWaitMs: number) => Effect.Effect<ReadonlyMap<Site, number>>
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

/** The failure of a request whose Site is held past its deadline, until `until`. */
const held = (site: Site, until: number) =>
  new NoTurnInTime({
    site,
    reason: `its errors or its Retry-After hold it until ${new Date(until).toISOString()}`,
    heldUntil: until
  })

/** The failure of a request asked for once its deadline has come. */
const noTimeLeft = (site: Site) => new NoTurnInTime({ site, reason: "no time was left for the request" })

/**
 * When a hold read at `now` ends, if it keeps a request from starting before
 * `deadline`: only a hold that has not ended, and lasts until the deadline or
 * later. Undefined for any other.
 */
const holdPast = (heldUntil: number, now: number, deadline: number) =>
  heldUntil >= deadline && heldUntil > now ? heldUntil : undefined

/** What the limits keep of a Site while it has requests, and until its holds have passed. */
interface SiteState {
  /** The Site's places in flight. */
  readonly places: Semaphore.Semaphore
  /** Its requests waiting for a turn or in flight. */
  requests: number
  /** When its next request may start, `intervalMs` after the last one started. */
  nextStart: number
  /** Until when its errors or its `Retry-After` hold it: `neverHeld` while they never have. */
  heldUntil: number
  /** Its errors in a row. */
  errors: number
}

/**
 * A Site's `heldUntil` while it has never been held: earlier than any moment
 * of the clock, so that it neither holds nor delays a request.
 */
const neverHeld = Number.NEGATIVE_INFINITY

// How often the limits forget the Sites they no longer need to keep.
const sweepMs = 60_000

// The latest time a Date holds, so that the longest hold still reads as a
// date in a message.
const latestTime = 8_640_000_000_000_000

/** Builds the politeness limits from the settings. */
export const make = Effect.fn("Politeness.make")(function*(settings: SiteLimitsSettings) {
  const limits = yield* Schema.decodeEffect(SiteLimits)(settings).pipe(
    Effect.mapError((error) => new InvalidSiteLimits({ reason: error.message }))
  )
  const sites = new Map<Site, SiteState>()
  let sweptAt = yield* Clock.currentTimeMillis

  // A Site is forgotten once it has no request and its holds have passed by
  // the longest backoff, so that its errors in a row are forgotten too.
  const sweep = (now: number) => {
    if (now - sweptAt < sweepMs) return
    sweptAt = now
    for (const [site, state] of sites) {
      if (state.requests === 0 && now >= Math.max(state.nextStart, state.heldUntil) + limits.maxBackoffMs) {
        sites.delete(site)
      }
    }
  }

  // The Site's state, counting one more request, which `leave` counts out.
  const enter = (site: Site, now: number): SiteState => {
    sweep(now)
    const known = sites.get(site)
    const state = known ?? {
      places: Semaphore.makeUnsafe(limits.maxInFlight),
      requests: 0,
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
    const now = yield* Clock.currentTimeMillis
    state.errors++
    // The exponent stops at 1,000, short of 2 ** 1024, which is Infinity,
    // and 0 * Infinity is NaN: a backoff of 0 stays 0 however many errors
    // come in a row.
    const backoff = Math.min(limits.maxBackoffMs, limits.backoffMs * 2 ** Math.min(state.errors - 1, 1_000))
    const asked = answer._tag === "Responded" && (answer.status === 429 || answer.status === 503)
        && answer.retryAfter !== undefined
      ? retryAfterOf(answer.retryAfter, now)
      : undefined
    const retryAfter = Math.min(limits.maxRetryAfterMs ?? Infinity, asked ?? 0)
    state.heldUntil = Math.min(latestTime, Math.max(state.heldUntil, now + Math.max(backoff, retryAfter)))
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
   * Why a request cannot start before `deadline`, from the clock and its Site's
   * hold read at one moment, `now`; undefined when neither keeps it. With
   * `nextStart`, the interval is weighed too. When a hold, the deadline and
   * the interval meet, the first of these that applies is the reason:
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
    deadline: number,
    read: { readonly now: number; readonly heldUntil: number; readonly nextStart?: number }
  ): NoTurnInTime | undefined => {
    const until = holdPast(read.heldUntil, read.now, deadline)
    if (until !== undefined) return held(site, until)
    if (read.now >= deadline) return noTimeLeft(site)
    if (read.nextStart !== undefined && read.nextStart >= deadline) {
      return new NoTurnInTime({ site, reason: `its requests start ${limits.intervalMs} ms apart` })
    }
    return undefined
  }

  // Another request may start first, or an error hold the Site, while this
  // one waits, so the wait is checked again when it ends.
  const start = Effect.fn("Politeness.start")(function*(site: Site, state: SiteState, deadline: number) {
    while (true) {
      // One synchronous step from reading the clock and the Site to taking
      // the start, so that no other request can start, and no hold come,
      // between them.
      const { now, startsAt, failure } = yield* Clock.clockWith((clock) =>
        Effect.sync(() => {
          const at = clock.currentTimeMillisUnsafe()
          const step = {
            now: at,
            startsAt: Math.max(at, state.nextStart, state.heldUntil),
            failure: noStart(site, deadline, { now: at, heldUntil: state.heldUntil, nextStart: state.nextStart })
          }
          if (step.failure === undefined && step.startsAt === at) state.nextStart = at + limits.intervalMs
          return step
        })
      )
      if (failure !== undefined) return yield* failure
      if (startsAt === now) return undefined
      // No reason to fail means the clock, the interval and the hold all fall
      // before the deadline, so this wait ends before it.
      yield* Effect.sleep(Duration.millis(startsAt - now))
    }
  })

  const checkHold = Effect.fn("Politeness.checkHold")(function*(site: Site, deadline: number) {
    return yield* Clock.clockWith((clock) =>
      Effect.suspend(() => {
        const failure = noStart(site, deadline, {
          now: clock.currentTimeMillisUnsafe(),
          heldUntil: sites.get(site)?.heldUntil ?? neverHeld
        })
        return failure === undefined ? Effect.void : Effect.fail(failure)
      })
    )
  })

  const holds = Effect.fn("Politeness.holds")(function*(maxWaitMs: number) {
    const now = yield* Clock.currentTimeMillis
    const holding = new Map<Site, number>()
    for (const [site, { heldUntil }] of sites) {
      if (heldUntil > now && heldUntil - now <= maxWaitMs) holding.set(site, heldUntil)
    }
    return holding
  })

  const turn = Effect.fn("Politeness.turn")(function*(site: Site, deadline: number) {
    const scope = yield* Scope.Scope
    const state = yield* Effect.acquireRelease(
      Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => enter(site, now))),
      (entered) => Effect.sync(() => leave(entered))
    )
    yield* checkHold(site, deadline)

    // A place in flight, in the order asked for, kept until the scope closes.
    const waitMs = deadline - (yield* Clock.currentTimeMillis)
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
    if (Option.isNone(placed)) {
      // A hold that came while the request waited, and has not ended, would
      // keep it from its start anyway, and says how long the Site stays closed.
      // The hold and the clock read in one step, so that a hold extended
      // meanwhile is the one reported.
      const holding = yield* Clock.clockWith((clock) =>
        Effect.sync(() => holdPast(state.heldUntil, clock.currentTimeMillisUnsafe(), deadline))
      )
      if (holding !== undefined) return yield* held(site, holding)
      return yield* new NoTurnInTime({
        site,
        reason: limits.maxInFlight === 1
          ? "its request in flight did not end in time"
          : `none of its ${limits.maxInFlight} requests in flight ended in time`
      })
    }

    return {
      start: start(site, state, deadline),
      checkHold: checkHold(site, deadline),
      // One step, so that an interruption cannot count an error without its hold.
      answered: (answer) => Effect.uninterruptible(answered(site, state, answer))
    } satisfies Turn
  })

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
 * Session is made for a request that can have no turn.
 */
export const turnAfter = Effect.fn("Politeness.turnAfter")(function*<A, E, R>(
  politeness: Politeness["Service"],
  site: Site,
  deadline: number,
  prepare: Effect.Effect<A, E, R>
) {
  const place = yield* Scope.fork(yield* Scope.Scope)
  yield* politeness.checkHold(site, deadline)
  const prepared = yield* prepare
  const turn = yield* politeness.turn(site, deadline).pipe(Scope.provide(place))
  return { prepared, turn }
})

/** The politeness limits as a Layer, from the settings, for the Engine to provide. */
export const layer = (settings: SiteLimitsSettings = {}) => Layer.effect(Politeness, make(settings))
