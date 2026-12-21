// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The reads of a page's DOM that the score deciding whether `auto` may
 * return a read early (`CompleteReadScore`) is scored on, at the fixed
 * moments after the main document's body end that its inputs were measured
 * at.
 *
 * The score's inputs at about 1,000 and 2,000 ms count the requests the page
 * started and ended by the moment the DOM read there ended, so they hold only
 * on the schedule they were measured on. That schedule reads the DOM, each
 * read followed by a layout snapshot of the page, at 0, 250, 500, 1,000 and
 * 2,000 ms after the body's end, one after another, a read that overruns
 * delaying the next. On a page that still has a document, script or fetch
 * pending as the 1,000 ms read ends, it reads once more the first time none
 * is, unless that falls near a moment of the schedule or could run into the
 * next. Only the 1,000 and 2,000 ms reads are scored. The others are taken
 * for their time alone, which is part of what the score was measured with:
 * a shorter schedule would score each page at earlier moments than its
 * inputs were measured at.
 */
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Scope } from "effect"
import * as Monotonic from "./Monotonic.ts"

/** The moments of the schedule, in milliseconds after the body's end. */
export const scheduleMoments = [0, 250, 500, 1_000, 2_000] as const

/** The moments whose reads are scored. */
export type ScoredMoment = 1_000 | 2_000

/** The moment after whose read the extra read waits for nothing to be pending. */
const watchedFrom = 1_000

/** How near a moment of the schedule the extra read is not taken, in milliseconds. */
const nearMs = 150

/** How long each of a read's two steps may take before it is given up. */
const stepLimit = Duration.seconds(5)

/**
 * One read of the page's DOM on the schedule: when it started and ended, in
 * milliseconds after the body's end, rounded, and the page's HTML, unless
 * that could not be read.
 */
export interface ScheduledRead {
  readonly moment: ScoredMoment
  readonly startedMs: number
  readonly endedMs: number
  readonly html: string | undefined
}

/**
 * What the schedule reads of a page, narrow so that it can be tested
 * without a browser: its DOM; the layout snapshot after it; how many
 * documents, scripts and fetches are pending now; `onRequestEnd`, which
 * tells its listener as each request's end, finished or failed, is seen,
 * from then on; and the page's end.
 */
export interface SchedulePage {
  readonly html: Effect.Effect<string, unknown>
  readonly snapshot: Effect.Effect<unknown, unknown>
  readonly pending: () => number
  readonly onRequestEnd: (listener: () => void) => void
  readonly ended: Effect.Effect<void>
  readonly hasEnded: () => boolean
}

/**
 * The scored reads of `page`'s schedule from `bodyEndedAt`, each given as it
 * ends, or as none when the page had gone by its moment. The schedule runs in
 * `scope`, and ends with it, so that no read is taken once nothing can be
 * returned early any more.
 */
export const startSchedule = Effect.fn("CompleteReadSchedule.startSchedule")(function*(
  page: SchedulePage,
  bodyEndedAt: Monotonic.Moment
) {
  const scored = {
    1_000: yield* Deferred.make<ScheduledRead | undefined>(),
    2_000: yield* Deferred.make<ScheduledRead | undefined>()
  }
  const clock = yield* Clock.Clock
  // Exact, as each moment's wait is, and read in a plain step, as a request's end is told.
  const msSinceBodyEnd = () => {
    const nanos = clock.monotonicTimeNanosUnsafe()
    return Number(nanos / 1_000_000n) + Number(nanos % 1_000_000n) / 1_000_000 - bodyEndedAt
  }
  const sinceBodyEnd = Effect.sync(msSinceBodyEnd)
  const readAt = Effect.fnUntraced(function*(moment: number) {
    const startedMs = Math.round(yield* sinceBodyEnd)
    const html = yield* page.html.pipe(Effect.timeout(stepLimit), Effect.option)
    if (Option.isSome(html)) yield* Effect.ignore(Effect.timeout(page.snapshot, stepLimit))
    const endedMs = Math.round(yield* sinceBodyEnd)
    return { moment, startedMs, endedMs, html: Option.getOrUndefined(html) }
  })
  // The extra read's watch: armed as the 1,000 ms read ends with something pending, then when it first saw none.
  let armed = false
  let watched = false
  let openedMs: number | undefined
  const opened = yield* Deferred.make<void>()
  page.onRequestEnd(() => {
    if (!armed || openedMs !== undefined || page.pending() > 0) return
    openedMs = Math.max(0, Math.round(msSinceBodyEnd()))
    Deferred.doneUnsafe(opened, Exit.void)
  })
  const schedule = Effect.gen(function*() {
    let lastReadMs = 0
    const extraRead = Effect.fnUntraced(function*(next: number) {
      watched = true
      const at = openedMs!
      if (scheduleMoments.some((moment) => Math.abs(at - moment) <= nearMs)) return
      if ((yield* sinceBodyEnd) + 2 * lastReadMs + nearMs > next) return
      yield* readAt(at)
    })
    for (const moment of scheduleMoments) {
      for (;;) {
        const wait = moment - (yield* sinceBodyEnd)
        if (wait <= 0 || page.hasEnded()) break
        if (armed && !watched && openedMs !== undefined) {
          yield* extraRead(moment)
          continue
        }
        yield* Effect.raceAll([
          Effect.sleep(Duration.millis(wait)),
          page.ended,
          ...(armed && !watched ? [Deferred.await(opened)] : [])
        ])
      }
      if (page.hasEnded()) {
        if (moment === 1_000 || moment === 2_000) yield* Deferred.succeed(scored[moment], undefined)
        continue
      }
      const read = yield* readAt(moment)
      lastReadMs = read.endedMs - read.startedMs
      if (moment === 1_000 || moment === 2_000) yield* Deferred.succeed(scored[moment], { ...read, moment })
      if (moment === watchedFrom && !watched) {
        if (page.pending() === 0) watched = true
        else armed = true
      }
      // Nothing pending since during this read: the read was the one the extra read would have been.
      if (armed && !watched && openedMs !== undefined && openedMs < read.endedMs) watched = true
    }
  })
  const scope = yield* Scope.Scope
  const running = yield* Effect.forkIn(schedule, scope)
  // A schedule stopped early gives no scored read it had not taken.
  yield* Scope.addFinalizer(
    scope,
    Effect.andThen(
      Fiber.interrupt(running),
      Effect.all([Deferred.succeed(scored[1_000], undefined), Deferred.succeed(scored[2_000], undefined)])
    )
  )
  return {
    at: (moment: ScoredMoment): Effect.Effect<ScheduledRead | undefined> => Deferred.await(scored[moment])
  }
})
