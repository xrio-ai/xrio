// SPDX-License-Identifier: AGPL-3.0-only
import { type Clock, Duration, Effect } from "effect"
import * as Finder from "../src/Finder.ts"

/**
 * A clock of the test's own, in milliseconds, whose every pause between two
 * tries, `Finder.lookEvery` long, ends `late` past the time asked for, once
 * `during` has run: what a test needs done or waited for within the pause.
 * `afterPause`, when given, runs within the first reading of the time after
 * each pause, before it gives the time: what a test needs to happen between
 * two steps of the code it runs. Any other sleep, as a look's own bound,
 * never ends, so that only what a look does ends it.
 */
export const lateClock = (late: number, during: Effect.Effect<void>, afterPause?: Effect.Effect<void>) => {
  let paused = false
  const clock: Clock.Clock = handClock(
    (time) => (duration) =>
      Duration.toMillis(duration) === Duration.toMillis(Finder.lookEvery)
        ? Effect.andThen(
          during,
          Effect.sync(() => {
            time.millis += Duration.toMillis(duration) + late
            paused = true
          })
        )
        : Effect.never,
    (reading) =>
      Effect.suspend(() => {
        if (!paused || afterPause === undefined) return reading
        paused = false
        return Effect.andThen(afterPause, reading)
      })
  ).clock
  return clock
}

/**
 * A clock of the test's own, in milliseconds, which moves only when `time`
 * is moved: by the test, or by the `sleep` it is given, which by default
 * ends at once. `reading` may wrap its monotonic reading, as `lateClock`
 * does.
 */
export const handClock = (
  sleep: (time: { millis: number }) => Clock.Clock["sleep"] = () => () => Effect.void,
  reading: (plain: Effect.Effect<bigint>) => Effect.Effect<bigint> = (plain) => plain
) => {
  const time = { millis: 0 }
  const nanos = () => BigInt(Math.round(time.millis * 1_000_000))
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => time.millis,
    currentTimeMillis: Effect.sync(() => time.millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: reading(Effect.sync(nanos)),
    sleep: sleep(time)
  }
  return { clock, time }
}
