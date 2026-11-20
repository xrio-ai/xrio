// SPDX-License-Identifier: AGPL-3.0-only
import type { Content } from "@xrio/content"
import { type Action, ActionFailed } from "@xrio/contract"
import { Input, Page } from "@xrio/driver"
import { Clock, Duration, Effect, Option, Schema, type Scope } from "effect"
import * as WaitCondition from "./WaitCondition.ts"

/**
 * An action did not end within the time the request gives its page: a Fetch
 * that ends with it reports `Timeout`, with no other attempt, since that time
 * has run out.
 */
class ActionOutOfTime extends Schema.TaggedError<ActionOutOfTime>()("ActionOutOfTime", {
  /** The action, as a message names it, such as `actions[1], a click on #buy`. */
  action: Schema.String
}) {}

/** The page's document, as a snapshot reads it. */
type Document = Effect.Success<ReturnType<Page.CurrentDocument>>

/**
 * Reads the page's document by `deadline`, or none if it cannot. The browser
 * holds a read while the page runs a long task, or while a navigation to
 * another document is under way, possibly past a command's usual 30
 * seconds: a read it holds that long is made again, so that only `deadline`
 * ends the wait.
 */
const readBy = Effect.fn("Action.readBy")(function*(snapshot: Page.CurrentDocument, deadline: number) {
  const left = deadline - (yield* Clock.currentTimeMillis)
  if (left <= 0) return Option.none<Document>()
  return yield* snapshot().pipe(
    Effect.retry({ while: (error) => error._tag === "CdpTimeout" }),
    Effect.timeoutOption(Duration.millis(left))
  )
})

/**
 * Waits, by `deadline`, until the page has settled after input that began at
 * the document `before`: when the input took the main frame to another
 * document, until that document has had its default wait, its `load` event
 * and then its network going quiet, and the browser answers the commands it
 * handles itself for it, as `Page.untilActive` waits. A navigation the page
 * has asked for and not yet begun, as a form's submission begins in a task of
 * its own, is waited for too; one that stops with no document, such as a 204
 * or a download, leaves the page as it was.
 *
 * Each read of the page's document is made as `readBy` makes it. Whether
 * the page settled: not when no read after the input answered by `deadline`,
 * as when the browser holds every read while a navigation the input started
 * never commits; nor when the last document read had not loaded, or was
 * still on its way. One that has loaded has a page to read, quiet or not.
 */
const settle = Effect.fn("Action.settle")(
  function*(page: Page.Page, snapshot: Page.CurrentDocument, before: Document, deadline: number) {
    let last: Document | undefined
    // Whether the page settled, once the deadline has come.
    const atDeadline = () => last !== undefined && !last.navigating && last.loaded
    while (true) {
      const read = yield* readBy(snapshot, deadline)
      if (Option.isNone(read)) return atDeadline()
      last = read.value
      const moved = last.loaderId !== before.loaderId
      if (!last.navigating && !moved) return true
      if (!last.navigating && last.loaded && last.networkQuiet) {
        // By the deadline: the document has loaded, so the page is read whether or not the browser answers in time.
        const left = deadline - (yield* Clock.currentTimeMillis)
        if (left > 0) yield* Page.untilActive(page).pipe(Effect.timeoutOption(Duration.millis(left)))
        return true
      }
      const now = yield* Clock.currentTimeMillis
      if (now >= deadline) return atDeadline()
      yield* Effect.sleep(Duration.millis(Math.min(50, deadline - now)))
    }
  }
)

/**
 * How running an action can fail, besides its time running out: an element
 * it cannot aim at, a check of its condition that fails, or a renderer that
 * crashes while it runs.
 */
type StepError = ActionFailed | WaitCondition.CheckError | Page.PageCrashed

/** An action ready to run on the page it was prepared for. */
interface Step {
  /** The action, as a message names it. */
  readonly description: string
  /** Whether it sends input to the page, which may change something on the site. */
  readonly input: boolean
  /** Runs it, by `deadline`, which it keeps to itself: whether it ended in time. */
  readonly run: (deadline: number) => Effect.Effect<boolean, StepError>
}

/** The actions of a request, prepared on its page before the page is asked for. */
export interface Prepared {
  /** The first action, as a message names it, such as `actions[0], a click on #buy`. */
  readonly first: string
  /**
   * Runs the actions in order, each by `deadline`, in milliseconds since the
   * epoch. `beforeInput` runs once, before the first action that sends input
   * to the page. Fails with `ActionFailed` for an action whose element is not
   * there or cannot be aimed at, with `ActionOutOfTime` for one that does not
   * end by `deadline`, and with `PageCrashed` as soon as the page's renderer
   * has crashed.
   */
  readonly run: (deadline: number, beforeInput: Effect.Effect<void>) => Effect.Effect<void, StepError | ActionOutOfTime>
}

/**
 * Prepares `actions` on `page` before it is navigated, reading its document
 * through `snapshot`: each selector is read against the page's blank
 * document, so that one the browser cannot read fails at once, with
 * `InvalidSelector`, before the page is asked for; and each `wait` starts
 * watching its condition, so that a quiet network counts the page's requests
 * from its first on. `content` reads the page's text, as at `url`, for a
 * `wait` for text. It watches for the renderer's crash from then on. No
 * script runs in the page: input goes through the Input domain, and the page
 * is read through the DOM domain.
 */
// Annotated, since the type TypeScript infers for it names a protocol type of
// the driver's that no package exports.
export const prepare: (
  page: Page.Page,
  snapshot: Page.CurrentDocument,
  actions: ReadonlyArray<Action>,
  url: string,
  content: Content.Content["Service"]
) => Effect.Effect<Prepared, WaitCondition.CheckError, Scope.Scope> = Effect.fn("Action.prepare")(function*(
  page: Page.Page,
  snapshot: Page.CurrentDocument,
  actions: ReadonlyArray<Action>,
  url: string,
  content: Content.Content["Service"]
) {
  // A crashed renderer answers no command passed to it, so an action waiting
  // for one, an input's or a read's, ends with the crash rather than at the
  // deadline.
  const crash = yield* Page.watchCrash(page, url)
  const steps: Array<Step> = []
  for (const [index, action] of actions.entries()) {
    const name = `actions[${index}]`
    // Sends the input by the deadline, then waits for the page to settle wherever it took it.
    const inputStep = (
      description: string,
      send: Effect.Effect<void, Input.ElementUnavailable | WaitCondition.CheckError>
    ): Step => ({
      description,
      input: true,
      run: Effect.fn("Action.input")(function*(deadline: number) {
        const read = yield* readBy(snapshot, deadline)
        if (Option.isNone(read)) return false
        const before = read.value
        const sent = yield* send.pipe(
          Effect.catchTag(
            "ElementUnavailable",
            (error) => Effect.fail(new ActionFailed({ message: `${description}: ${error.message}`, index }))
          ),
          Effect.timeoutOption(Duration.millis(Math.max(0, deadline - (yield* Clock.currentTimeMillis))))
        )
        return Option.isSome(sent) && (yield* settle(page, snapshot, before, deadline))
      })
    })
    switch (action.type) {
      case "click": {
        yield* Input.checkSelectors(page, action)
        steps.push(
          inputStep(`${name}, a click on ${Input.describe(action)}`, Input.click(page, action))
        )
        break
      }
      case "type": {
        yield* Input.checkSelectors(page, action)
        steps.push(inputStep(
          `${name}, typing into ${Input.describe(action)}`,
          Input.click(page, action).pipe(Effect.andThen(Input.typeText(page, action.text)))
        ))
        break
      }
      case "scroll": {
        const { frame, selector, x, y } = action
        const over: Input.ElementSelector | undefined = selector === undefined
          ? undefined
          : frame === undefined
          ? { selector }
          : { selector, frame }
        if (over !== undefined) yield* Input.checkSelectors(page, over)
        steps.push(inputStep(
          `${name}, a scroll${over === undefined ? "" : ` over ${Input.describe(over)}`}`,
          Input.scroll(page, { x, y, ...(over === undefined ? {} : { over }) })
        ))
        break
      }
      case "wait": {
        const watched = yield* WaitCondition.watch(page, action.for, url, content)
        steps.push({
          description: `${name}, the wait for ${watched.description}`,
          input: false,
          run: watched.until
        })
        break
      }
      default:
        return action satisfies never
    }
  }
  const prepared: Prepared = {
    first: steps[0]?.description ?? "actions[0]",
    run: Effect.fn("Action.run")(function*(deadline: number, beforeInput: Effect.Effect<void>) {
      let inputSent = false
      for (const step of steps) {
        // A crash already reported comes first, before the first input's bookkeeping and before a step that
        // would end at once for want of time.
        yield* crash.check
        if (step.input && !inputSent) {
          inputSent = true
          yield* beforeInput
        }
        const ended = (yield* Clock.currentTimeMillis) < deadline &&
          (yield* Effect.raceFirst(step.run(deadline), crash.crashed))
        if (!ended) {
          // A crash reported once the check above had passed, while the first input's bookkeeping ran or as the
          // step gave up for want of time, is still the crash.
          yield* crash.check
          return yield* new ActionOutOfTime({ action: step.description })
        }
      }
      return yield* Effect.void
    })
  }
  return prepared
})
