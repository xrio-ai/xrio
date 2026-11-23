// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Random, Ref } from "effect"
import { nowMs, sleepUntil } from "./HandClock.ts"

/**
 * How long a person takes over one part of their input, in milliseconds:
 * about `median`, never less than `min` nor more than `max`.
 */
export interface Span {
  readonly median: number
  readonly min: number
  readonly max: number
}

/** A draw from the standard normal distribution, by the Box-Muller transform. */
const standardNormal = Effect.fn("Humanize.standardNormal")(function*() {
  // Away from 0, whose logarithm has no value.
  const first = 1 - (yield* Random.next)
  const second = yield* Random.next
  return Math.sqrt(-2 * Math.log(first)) * Math.cos(2 * Math.PI * second)
})

/**
 * A time drawn from `span`: log-normal about its median, as people's times
 * are, skewed toward the long ones, spread so that its `max` is two spreads
 * above the median, which about 39 draws in 40 fall below before any is
 * cut, and then kept within its range.
 */
export const draw = Effect.fn("Humanize.draw")(function*(span: Span) {
  const spread = Math.log(span.max / span.median) / 2
  return Math.min(span.max, Math.max(span.min, span.median * Math.exp(spread * (yield* standardNormal()))))
})

/** A number drawn evenly between `min` and `max`. */
export const between = (min: number, max: number) => Random.nextBetween(min, max)

/** Waits for a time drawn from `span`, sleeping again should the timer wake before it ends. */
export const pause = Effect.fn("Humanize.pause")(function*(span: Span) {
  const ms = yield* draw(span)
  yield* sleepUntil((yield* nowMs) + ms)
})

/**
 * The pause before each action that sends input: a person's mental
 * preparation, 1.35 s in the Keystroke-Level Model (Card, Moran and Newell,
 * 1980), here about a second, since a Fetch's actions are known in advance.
 */
export const beforeAction: Span = { median: 1_000, min: 500, max: 2_000 }

/** How long a mouse button is held: 0.1 s in the Keystroke-Level Model, for a press or a release. */
export const buttonHeld: Span = { median: 100, min: 60, max: 140 }

/** The hand's move from the mouse to the keyboard before typing: 0.4 s in the Keystroke-Level Model. */
export const handToKeyboard: Span = { median: 400, min: 300, max: 500 }

/**
 * How long a key is held: 116 ms on average, 24 ms apart from one person to
 * the next, in 136 million keystrokes of 168,960 people (Dhakal, Feit,
 * Kristensson and Oulasvirta, 2018).
 */
export const keyHeld: Span = { median: 115, min: 70, max: 170 }

/**
 * The range of a typist's median gap between one key going down and the
 * next, one typist's for each hand: people's means average 239 ms, fast
 * typists' about 122 ms, in the same study, here taken toward the fast end so
 * that typing costs a Fetch less time. Its gaps, skewed toward the long ones
 * as `keyGap` says, average more than their median, about 173 to 299 ms.
 */
export const typistGaps = { min: 150, max: 260 } as const

/**
 * The gap between one key going down and the next, for a typist whose
 * median gap is `median`: skewed toward the long ones, as the study found (a
 * skewness of 1.98), and never under its lower bound of about 60 ms.
 */
export const keyGap = (median: number): Span => ({ median, min: 60, max: 3 * median })

/**
 * How long Shift goes down before its key. No published measurement was
 * found; an estimate.
 */
export const shiftBefore: Span = { median: 50, min: 30, max: 80 }

/** How long after its key Shift comes up. No published measurement was found; an estimate. */
export const shiftAfter: Span = { median: 35, min: 20, max: 60 }

/**
 * The gap between notches within one turn of the finger on the wheel. No
 * published measurement of a wheel's pace was found; this and the two below
 * are estimates, from a wheel's 18 to 24 notches a turn and a finger's flick
 * of a few of them.
 */
export const notchGap: Span = { median: 60, min: 40, max: 90 }

/** The gap between two turns of the finger on the wheel; an estimate. */
export const burstGap: Span = { median: 400, min: 250, max: 600 }

/** The most notches one turn of the finger moves the wheel; an estimate. */
export const burstNotches = 5

/**
 * The pause before a dialog's answer: about the time to read it and press
 * Enter or click, the Keystroke-Level Model's mental preparation and a
 * keystroke, 1.35 s and 0.28 s. No measurement of answering a dialog was
 * found.
 */
export const dialogPause: Span = { median: 1_500, min: 800, max: 2_500 }

/** How many of a Session's dialogs wait before their answer. */
export const dialogsThatWait = 3

/** How long a Session's dialogs wait before their answers in all, in milliseconds. */
export const dialogWaitMs = 5_000

/**
 * How long each dialog of one Session waits before its answer, in
 * milliseconds, the next dialog's each time the effect it gives runs:
 * `dialogPause` for each of its first `dialogsThatWait` dialogs, cut so that
 * they wait no more than `dialogWaitMs` in all, and 0 after, so that a page
 * that opens dialog after dialog cannot spend the Session's time on them.
 */
export const dialogWaits = Effect.fn("Humanize.dialogWaits")(function*() {
  const spent = yield* Ref.make({ dialogs: 0, ms: 0 })
  const dialogWait = Effect.fn("Humanize.dialogWait")(function*() {
    const wanted = yield* draw(dialogPause)
    return yield* Ref.modify(spent, (so) => {
      const ms = so.dialogs < dialogsThatWait ? Math.min(wanted, dialogWaitMs - so.ms) : 0
      return [ms, { dialogs: so.dialogs + 1, ms: so.ms + ms }]
    })
  })
  return dialogWait()
})

/** A point in the viewport, in CSS pixels from its top left corner. */
export interface Point {
  readonly x: number
  readonly y: number
}

/**
 * How long the hand takes to move the pointer `distance` pixels to a
 * target `width` pixels across, by Fitts' law with the mouse's measured
 * intercept and slope in pointing, -107 ms and 223 ms a bit (MacKenzie,
 * Sellen and Buxton, 1991), spread by up to 15 percent either way, and
 * never under 100 ms.
 */
export const travelMs = Effect.fn("Humanize.travelMs")(function*(distance: number, width: number) {
  const fitts = -107 + 223 * Math.log2(distance / Math.max(width, 1) + 1)
  return Math.max(100, fitts * (yield* between(0.85, 1.15)))
})

/**
 * How often a mouse reports its moves, in milliseconds: 125 times a second,
 * the usual rate of a USB mouse.
 */
export const reportMs = 8

/**
 * The share of the move made by `progress`, from 0 to 1 of its time: the
 * minimum-jerk profile of a reach (Flash and Hogan, 1985), slow at each end
 * and quickest in the middle.
 */
const minimumJerk = (progress: number) => progress ** 3 * (10 - 15 * progress + 6 * progress ** 2)

/**
 * The pointer's path from `from` to `to`: where it is at each share of its
 * time, from 0 to 1. A slight curve, a quadratic Bézier curve whose control
 * point is off the straight line by up to a tenth of the distance, so that
 * the path strays from it by up to a twentieth, about the 10 px a mouse's
 * path varies over 400 px in pointing studies (MacKenzie, Kauppinen and
 * Silfverberg, 2001), followed at the minimum-jerk pace.
 */
export const pathFrom = Effect.fn("Humanize.pathFrom")(function*(from: Point, to: Point) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const bow = yield* between(-0.1, 0.1)
  // The midpoint, moved across the line by `bow` of the distance.
  const control = { x: from.x + dx / 2 - dy * bow, y: from.y + dy / 2 + dx * bow }
  return (progress: number): Point => {
    const share = minimumJerk(Math.min(1, Math.max(0, progress)))
    const rest = 1 - share
    return {
      x: rest * rest * from.x + 2 * rest * share * control.x + share * share * to.x,
      y: rest * rest * from.y + 2 * rest * share * control.y + share * share * to.y
    }
  }
})

/**
 * Whether `point` is inside `polygon`, a convex one, whichever way its
 * corners turn, its edges included.
 */
const inside = (point: Point, polygon: ReadonlyArray<Point>) => {
  const sides = polygon.map((start, index) => {
    const end = polygon[(index + 1) % polygon.length] ?? start
    return Math.sign((end.x - start.x) * (point.y - start.y) - (end.y - start.y) * (point.x - start.x))
  })
  return sides.every((side) => side >= 0) || sides.every((side) => side <= 0)
}

/**
 * Where a person's click lands on `polygon`, the convex visible part of an
 * element, about `center`, a point inside it: spread across each side of
 * the box around the polygon as pointing studies find people's landings
 * spread, a standard deviation of the side over 4.133, the effective width
 * of ISO 9241-9 (Soukoreff and MacKenzie, 2004); drawn again until inside the
 * polygon, and `center` after 20 draws outside it.
 */
export const landingOn = Effect.fn("Humanize.landingOn")(function*(polygon: ReadonlyArray<Point>, center: Point) {
  const xs = polygon.map((point) => point.x)
  const ys = polygon.map((point) => point.y)
  const width = Math.max(...xs) - Math.min(...xs)
  const height = Math.max(...ys) - Math.min(...ys)
  for (let tried = 0; tried < 20; tried++) {
    const point = {
      x: center.x + (width / 4.133) * (yield* standardNormal()),
      y: center.y + (height / 4.133) * (yield* standardNormal())
    }
    if (inside(point, polygon)) return point
  }
  return center
})
