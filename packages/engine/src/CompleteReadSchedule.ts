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
import type { Protocol } from "@xrio-ai/driver"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Schema, Scope } from "effect"
import * as Monotonic from "./Monotonic.ts"

/** The moments of the schedule, in milliseconds after the body's end. */
const scheduleMoments = [0, 250, 500, 1_000, 2_000] as const

/** The moments whose reads are scored, in order. */
export const scoredMoments = [1_000, 2_000] as const

/** A moment whose read is scored. */
export type ScoredMoment = typeof scoredMoments[number]

/** The moment after whose read the extra read waits for nothing to be pending. */
const watchedFrom = 1_000

/** How near a moment of the schedule the extra read is not taken, in milliseconds. */
const nearMs = 150

/** How long each of a read's two steps may take before it is given up. */
const stepLimit = Duration.seconds(5)

/**
 * One read of the page's DOM on the schedule: when it started and ended, in
 * milliseconds after the body's end, rounded, and the page's HTML, unless
 * that could not be read, or its layout snapshot's answer was longer than it
 * may be (`SnapshotTooLarge`).
 */
export interface ScheduledRead {
  readonly moment: ScoredMoment
  readonly startedMs: number
  readonly endedMs: number
  readonly html: string | undefined
}

/**
 * A layout snapshot's answer was longer than its reader takes, `maxBytes`,
 * so none of it was kept.
 */
export class SnapshotTooLarge extends Schema.TaggedError<SnapshotTooLarge>()("SnapshotTooLarge", {
  /** The bound it passed, in bytes. */
  maxBytes: Schema.Number
}) {}

/**
 * What the schedule reads of a page, narrow so that it can be tested
 * without a browser: its DOM; the layout snapshot after it, which fails
 * with `SnapshotTooLarge` for an answer longer than it may be; how many
 * documents, scripts and fetches are pending now; `onRequestEnd`, which
 * tells its listener as each request's end, finished or failed, is seen,
 * from then on; and the page's end.
 */
export interface SchedulePage {
  readonly html: Effect.Effect<string, unknown>
  readonly snapshot: Effect.Effect<unknown, SnapshotTooLarge | { readonly _tag: string }>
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
  const readAt = Effect.fn("CompleteReadSchedule.readAt")(function*(moment: number) {
    const startedMs = Math.round(yield* sinceBodyEnd)
    const html = yield* page.html.pipe(Effect.timeout(stepLimit), Effect.option)
    // A snapshot whose answer was longer than it may be gives no read, as an HTML that could not be read gives none;
    // a snapshot that failed otherwise is taken for its time alone, as every snapshot is.
    const laidOut = Option.isNone(html) || (yield* page.snapshot.pipe(
      Effect.timeout(stepLimit),
      Effect.match({ onFailure: (error) => error._tag !== "SnapshotTooLarge", onSuccess: () => true })
    ))
    const endedMs = Math.round(yield* sinceBodyEnd)
    return { moment, startedMs, endedMs, html: laidOut ? Option.getOrUndefined(html) : undefined }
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
    const extraRead = Effect.fn("CompleteReadSchedule.extraRead")(function*(next: number) {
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

/** The parameters of the layout snapshot after each read: the one computed style `laidOutTextOf` reads. */
export const snapshotParameters = {
  computedStyles: ["visibility"]
} satisfies Protocol.DOMSnapshot.CaptureSnapshotParams

/**
 * The text the browser laid out in a layout snapshot's first document, the
 * page's own: each text box with a size, of a layout object whose
 * `visibility` is `visible`, in layout order, the boxes of one object joined
 * as laid out, a space where a line break took one, and each object on a
 * line of its own. Each read on the schedule takes it as the score's inputs
 * were measured with, for its time: the text itself is not scored.
 */
export const laidOutTextOf = (snapshot: Protocol.DOMSnapshot.CaptureSnapshotResult): string => {
  const document = snapshot.documents[0]
  if (document === undefined) return ""
  const { layout, textBoxes } = document
  const lines: Array<string> = []
  let current = -1
  let line = ""
  // Where the last box of the current object ended: a later box that starts
  // past it, as after a line break that took a space, is a word apart.
  let end = 0
  for (let box = 0; box < textBoxes.layoutIndex.length; box++) {
    const index = textBoxes.layoutIndex[box] ?? -1
    const bounds = textBoxes.bounds[box] ?? []
    if ((bounds[2] ?? 0) <= 0 || (bounds[3] ?? 0) <= 0) continue
    const visibility = snapshot.strings[layout.styles[index]?.[0] ?? -1]
    if (visibility !== undefined && visibility !== "visible") continue
    const whole = snapshot.strings[layout.text[index] ?? -1] ?? ""
    const start = textBoxes.start[box] ?? 0
    const piece = whole.slice(start, start + (textBoxes.length[box] ?? 0))
    if (index !== current) {
      if (line.trim() !== "") lines.push(line.trim())
      line = ""
      current = index
    } else if (start > end) line += " "
    line += piece
    end = start + piece.length
  }
  if (line.trim() !== "") lines.push(line.trim())
  return lines.join("\n")
}
