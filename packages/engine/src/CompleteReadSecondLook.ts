// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a second look at a page reads of it (`CompleteReadScore`'s second
 * look), at the moments after its main document's body end that the second
 * look's inputs were measured at, with nothing slower beside them.
 *
 * On the clock the Engine's decision counts from, the moment it has the
 * body:
 *
 * - at once, the `Performance` domain is enabled, its clock the browser's
 *   monotonic one, as the `Network` and lifecycle events' is. It counts the
 *   page's layouts, style recalculations and script and task time from the
 *   moment it is enabled, so the inputs that read them hold only when it is
 *   enabled then, as they were measured;
 * - at 100, 250 and 500 ms, `Performance.getMetrics`, all its metrics, and
 *   `Page.getLayoutMetrics`, both sent at once;
 * - at 500 ms, after that moment's probe is sent, one read of the page's
 *   HTML, with no layout snapshot, if the body's end had left the page to
 *   the second look by then, however late the Engine comes to it.
 *
 * Each moment runs on a fiber of its own, from its own time after the body's
 * end: a probe is never moved by the one before it. When the page is busy
 * with an earlier command, a later probe is sent on time and answered late,
 * and its times say so. No script runs in the page, and the `Runtime` domain
 * is never used.
 *
 * Beside them, the main frame's lifecycle events, which the browser sends
 * for every page the driver opens, are kept as they arrive
 * (`LifecycleLog`): observing them sends the browser nothing.
 */
import type { Protocol } from "@xrio-ai/driver"
import { Clock, Deferred, Duration, Effect, Fiber, Result, Scope } from "effect"
import * as Monotonic from "./Monotonic.ts"

/** The moments of the probes, in milliseconds after the body's end. */
export const probeMoments = [100, 250, 500] as const

/** The moment of the one read of the page's HTML, and of the probe the second look waits for, in milliseconds. */
export const lookMoment = 500

/** How long one command may take before it is given up. */
const commandLimit = Duration.seconds(5)

/**
 * What the second look reads of a page, narrow so that it can be tested
 * without a browser: the enabling of the `Performance` domain, on the
 * browser's monotonic clock; the answers of `Performance.getMetrics` and
 * `Page.getLayoutMetrics`; the page's HTML, bounded as the browser's read of
 * it is; and the page's end.
 */
export interface LookPage {
  readonly enable: Effect.Effect<unknown, unknown>
  readonly metrics: Effect.Effect<Protocol.Performance.GetMetricsResult, unknown>
  readonly layoutMetrics: Effect.Effect<Pick<Protocol.Page.GetLayoutMetricsResult, "cssContentSize">, unknown>
  readonly html: Effect.Effect<string, unknown>
  readonly ended: Effect.Effect<void>
  readonly hasEnded: () => boolean
}

/**
 * One command: when it was sent and answered, in milliseconds after the
 * body's end, to a tenth, and its answer, none when it failed or took longer
 * than it may.
 */
interface Command<A> {
  readonly sentMs: number
  readonly answeredMs: number
  readonly answer?: A
}

/**
 * One moment's probe, once both its commands have answered: the page's
 * metrics, by name, and the CSS size of its content.
 */
export interface Probe {
  readonly moment: number
  readonly metrics: Command<Readonly<Record<string, number>>>
  readonly layout: Command<{ readonly width: number; readonly height: number }>
}

/** A milliseconds' count to a tenth, as the second look's times were measured. */
export const tenths = (ms: number): number => Math.round(ms * 10) / 10

/** `Performance.getMetrics`'s answer as one record, by metric name. */
const metricsOf = (answer: Protocol.Performance.GetMetricsResult): Record<string, number> =>
  Object.fromEntries(answer.metrics.map(({ name, value }) => [name, value]))

/**
 * The second look's reads of `page` from `bodyEndedAt`, in the calling
 * scope, and ending with it, so that nothing more is sent once nothing can be
 * returned early any more: the `Performance` domain enabled at once, a probe
 * at each of `probeMoments`, each sent at its moment whether the enabling has
 * been answered or not, since the page takes a session's commands in the
 * order they come, and the page's HTML read at `lookMoment`, only when the
 * body's end had left the page to the second look (`leftToLook`) by then: a
 * page still being decided at the body's end then is never read, neither
 * then, which a page returned at the body's end would not need, nor later,
 * outside the moment the second look was measured at. The moment it was
 * left is the one compared, not when the read's turn comes, since an Engine
 * busy past `lookMoment` runs the read late, after a decision made late too.
 * Gives the probes answered so far, in the order they were answered; the
 * read of the HTML once it has ended, none when the page had gone by its
 * moment, was not left to the second look by then, or the read gave none;
 * whether the probe at `lookMoment` was answered, once it was, or the page
 * had gone by then; `leftToLook`, which the body's end runs once it leaves
 * the page to the second look, and which records that moment; and the
 * milliseconds since the body's end, to a tenth. A probe or read the scope
 * stopped is given as none.
 */
export const startLook = Effect.fn("CompleteReadSecondLook.startLook")(function*(
  page: LookPage,
  bodyEndedAt: Monotonic.Moment
) {
  const clock = yield* Clock.Clock
  const sinceBodyEnd = () => tenths(Monotonic.nowExactOf(clock) - bodyEndedAt)
  // When the body's end left the page to the second look, after the body's end; none until it does.
  let leftAtMs: number | undefined
  const probes: Array<Probe> = []
  const htmlRead = yield* Deferred.make<string | undefined>()
  const lookProbed = yield* Deferred.make<boolean>()
  const command = <A>(effect: Effect.Effect<A, unknown>) =>
    Effect.gen(function*() {
      const sentMs = sinceBodyEnd()
      const result = yield* Effect.result(effect.pipe(Effect.timeout(commandLimit)))
      const answered: Command<A> = Result.isSuccess(result)
        ? { sentMs, answeredMs: sinceBodyEnd(), answer: result.success }
        : { sentMs, answeredMs: sinceBodyEnd() }
      return answered
    })
  // Until `moment` after the body's end, or the page's end; whether the page is still there. A timer can fire a
  // little early, so the wait is taken again until the moment has passed.
  const until = (moment: number) =>
    Effect.gen(function*() {
      for (;;) {
        const wait = moment - sinceBodyEnd()
        if (wait <= 0 || page.hasEnded()) break
        yield* Effect.raceFirst(Effect.sleep(Duration.millis(wait)), page.ended)
      }
      return !page.hasEnded()
    })
  const probe = Effect.fn("CompleteReadSecondLook.probe")(function*(moment: number) {
    const [metrics, layout] = yield* Effect.all([
      command(Effect.map(page.metrics, metricsOf)),
      command(Effect.map(page.layoutMetrics, ({ cssContentSize }) => ({
        width: cssContentSize.width,
        height: cssContentSize.height
      })))
    ], { concurrency: "unbounded" })
    probes.push({ moment, metrics, layout })
  })
  const readHtml = Effect.fn("CompleteReadSecondLook.readHtml")(function*() {
    const left = leftAtMs !== undefined && leftAtMs <= lookMoment
    const read = left && !page.hasEnded() ? (yield* command(page.html)).answer : undefined
    yield* Deferred.succeed(htmlRead, read)
  })
  const atMoment = (moment: number) =>
    Effect.gen(function*() {
      const there = yield* until(moment)
      if (moment !== lookMoment) {
        if (there) yield* probe(moment)
        return
      }
      if (!there) {
        yield* Deferred.succeed(htmlRead, undefined)
        yield* Deferred.succeed(lookProbed, false)
        return
      }
      // The probe's commands are sent first, and the HTML read after them, neither waiting for the other's answer.
      yield* Effect.all([
        Effect.andThen(probe(moment), Deferred.succeed(lookProbed, true)),
        Effect.andThen(Effect.yieldNow, readHtml())
      ], { concurrency: "unbounded", discard: true })
    })
  // The enabling is sent first, and no probe waits for its answer.
  const look = Effect.all([
    Effect.ignore(page.enable),
    Effect.forEach(probeMoments, atMoment, { concurrency: "unbounded", discard: true })
  ], { concurrency: "unbounded", discard: true })
  const scope = yield* Scope.Scope
  const running = yield* Effect.forkIn(look, scope)
  // A look stopped early gives no read and no probe it had not taken.
  yield* Scope.addFinalizer(
    scope,
    Effect.andThen(
      Fiber.interrupt(running),
      Effect.all([Deferred.succeed(htmlRead, undefined), Deferred.succeed(lookProbed, false)])
    )
  )
  return {
    probes: (): ReadonlyArray<Probe> => probes,
    htmlRead: Deferred.await(htmlRead),
    lookProbed: Deferred.await(lookProbed),
    leftToLook: Effect.sync(() => {
      leftAtMs ??= sinceBodyEnd()
    }),
    sinceBodyEnd
  }
})

/** A second look's reads of a page, as `startLook` gives them. */
export type Look = Effect.Success<ReturnType<typeof startLook>>

/** The lifecycle events the second look reads, in the order a page usually gives them. */
export const lifecycleNames = ["DOMContentLoaded", "firstContentfulPaint", "load", "networkAlmostIdle"] as const

/** One lifecycle event of a page's main document, as the second look reads it. */
export interface LifecycleTimes {
  /** Its time after the body's end, through the browser's clock (`browserClockOf`), none without that clock. */
  readonly atMs?: number
  /** When the Engine received it, after the body's end. */
  readonly receivedMs: number
}

interface LoggedEvent {
  readonly name: string
  readonly frameId: string
  readonly loaderId: string
  // On the browser's monotonic clock, in seconds.
  readonly timestamp: number
  // On the Engine's monotonic clock, in milliseconds.
  readonly receivedAt: number
}

/** The fields of a `Page.lifecycleEvent` the log reads. */
export interface LifecycleEvent {
  readonly params: {
    readonly name: string
    readonly frameId: string
    readonly loaderId: string
    readonly timestamp: number
  }
}

/**
 * A page's lifecycle events, as its own DevTools session reports them, each
 * with when the Engine received it, from before the navigation, so that
 * those of the main document's loader are all seen.
 */
export class LifecycleLog {
  private readonly events: Array<LoggedEvent> = []

  /** Records one event, which the Engine received at `receivedAt`, in milliseconds on its monotonic clock. */
  add(event: LifecycleEvent, receivedAt: number): void {
    const { frameId, loaderId, name, timestamp } = event.params
    this.events.push({ name, frameId, loaderId, timestamp, receivedAt })
  }

  /**
   * For each of `lifecycleNames`, the first of the main document's, of the
   * main frame `frameId` and the loader `loaderId`, the main document's
   * navigation request's id, its times after `bodyEndedAt`, to a tenth; none
   * for one not received. `bodyEndOnBrowserMs` is `bodyEndedAt` on the
   * browser's clock (`browserClockOf`), without which no event has an `atMs`.
   */
  firsts(
    { bodyEndedAt, bodyEndOnBrowserMs, frameId, loaderId }: {
      readonly frameId: string
      readonly loaderId: string
      readonly bodyEndedAt: number
      readonly bodyEndOnBrowserMs: number | undefined
    }
  ): Readonly<Partial<Record<typeof lifecycleNames[number], LifecycleTimes>>> {
    const firsts: Partial<Record<typeof lifecycleNames[number], LifecycleTimes>> = {}
    for (const name of lifecycleNames) {
      const event = this.events.find((each) =>
        each.frameId === frameId && each.loaderId === loaderId && each.name === name
      )
      if (event === undefined) continue
      firsts[name] = {
        ...(bodyEndOnBrowserMs === undefined ? {} : { atMs: tenths(event.timestamp * 1000 - bodyEndOnBrowserMs) }),
        receivedMs: tenths(event.receivedAt - bodyEndedAt)
      }
    }
    return firsts
  }
}

/**
 * The moment the Engine had the body, on the browser's monotonic clock, in
 * milliseconds, from `probes`' `Performance.getMetrics` answers, whose
 * `Timestamp` is the browser's when they were taken: the probe answered
 * fastest, its timestamp set against the middle of its sent and answered
 * times, so that half its round trip bounds the error. None without a probe
 * whose answer has a timestamp.
 */
export const browserClockOf = (probes: ReadonlyArray<Probe>): number | undefined => {
  let best: { readonly bodyEndMs: number; readonly withinMs: number } | undefined
  for (const { metrics } of probes) {
    const timestamp = metrics.answer?.["Timestamp"]
    if (timestamp === undefined) continue
    const withinMs = (metrics.answeredMs - metrics.sentMs) / 2
    if (best !== undefined && withinMs >= best.withinMs) continue
    best = { bodyEndMs: timestamp * 1000 - (metrics.sentMs + metrics.answeredMs) / 2, withinMs }
  }
  return best === undefined ? undefined : tenths(best.bodyEndMs)
}
