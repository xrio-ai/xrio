// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-dev/content"
import { Humanize, Input, IsolatedWorld, Page } from "@xrio-dev/driver"
import { Duration, Effect, Option, Schema, type Scope } from "effect"
import { Buffer } from "node:buffer"
import {
  type Action,
  ActionFailed,
  cutScriptError,
  maxScriptBytes,
  type PersonaOs,
  type ScriptResult
} from "xrio-contract"
import * as HeldRead from "./HeldRead.ts"
import * as Monotonic from "./Monotonic.ts"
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

/**
 * How far one notch of a mouse wheel scrolls, in CSS pixels, on each
 * operating system a Session presents, as Chrome scrolls it there at the
 * system's own settings: on Windows, three lines of a third of 100 pixels;
 * on Linux, 120; on macOS, 40, a notch turned slowly, before the system
 * speeds the wheel up.
 */
const wheelNotch: { readonly [Os in PersonaOs]: Input.WheelNotch } = {
  windows: Input.WheelNotch.make(100),
  linux: Input.WheelNotch.make(120),
  macos: Input.WheelNotch.make(40)
}

/**
 * The browser cannot read a script's code: it is no function body, as one
 * with a syntax error, or it is nested deeper than the browser's parser can
 * hold. The caller's mistake, found on the page's blank document before the
 * page is asked for, as a selector the browser cannot read is.
 */
export class InvalidScript extends Schema.TaggedError<InvalidScript>()("InvalidScript", {
  /** The action, as a message names it, such as `actions[1], the script`. */
  action: Schema.String,
  /**
   * Why the browser cannot read it, as its `SyntaxError` says, or its
   * `RangeError` for code nested deeper than its parser's stack holds.
   */
  reason: Schema.String
}) {}

/** The actions a person pauses before, with `humanize`. */
const paced: ReadonlySet<Action["type"]> = new Set(["click", "type", "scroll"])

/** How a page's input is sent. */
export interface InputOptions {
  /** The operating system the Session presents, whose wheel's notch a scroll turns in. */
  readonly os: PersonaOs
  /**
   * Whether input goes at a person's pace, the request's `humanize`: a
   * pause of `Humanize.beforeAction` before each `click`, `type` and
   * `scroll`, the hand's move to the keyboard before typing, and the
   * driver's pace for each move, key and notch, its landing tested in the
   * driver's world.
   */
  readonly humanize: boolean
}

/** The page's document, as a snapshot reads it. */
type Document = Effect.Success<ReturnType<Page.CurrentDocument>>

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
 * `history.back()` starts in a task of the page's own. When the first read
 * after input reaches the page before the browser knows of the move, the
 * action can settle on the departing document. A caller that needs the
 * destination follows the input with a wait for a condition on that page,
 * as with navigation a script starts on a timer.
 *
 * Each read of the page's document is made by `deadline` as `HeldRead.by`
 * makes it. Whether the page settled: not when no read after the input
 * answered by `deadline`, as when the browser holds every read while a
 * navigation the input started never commits; nor when the last document
 * read had not loaded, or was still on its way. One that has loaded has a
 * page to read, quiet or not.
 */
const settle = Effect.fn("Action.settle")(
  function*(page: Page.Page, snapshot: Page.CurrentDocument, before: Document, deadline: Monotonic.Moment) {
    let last: Document | undefined
    // Whether the page settled, once the deadline has come.
    const atDeadline = () => last !== undefined && !last.navigating && last.loaded
    while (true) {
      const read = yield* HeldRead.by(snapshot(), deadline)
      if (Option.isNone(read)) return atDeadline()
      last = read.value
      const moved = last.loaderId !== before.loaderId
      if (!last.navigating && !moved) return true
      if (!last.navigating && last.loaded && last.networkQuiet) {
        // By the deadline: the document has loaded, so the page is read whether or not the browser answers in time.
        const left = deadline - (yield* Monotonic.now)
        if (left > 0) yield* Page.untilActive(page).pipe(Effect.timeoutOption(Duration.millis(left)))
        return true
      }
      const now = yield* Monotonic.now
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
  /**
   * Runs it, by `deadline`, which it keeps to itself: whether it ended in
   * time. `reached` is told `sent`, for one that sends input, just before
   * what changes the page goes to it: the press, or the scroll's first notch,
   * once the pointer is where it acts; a script's code, as the driver sends
   * it, and `began` again should the driver find that code never ran. With
   * `paused`, the person's pause before it has been taken already, as
   * `Prepared.pauseFirst` says, and it takes none of its own. `begins` runs,
   * in one step a stop cannot split: for a click, typing or scroll, after its
   * pause and the read of the document it goes to, as it hands the action to
   * the driver, which then looks up its element, if any; for a script, as it
   * starts.
   */
  readonly run: (
    deadline: Monotonic.Moment,
    reached: (state: "began" | "sent") => void,
    paused: boolean,
    begins: Effect.Effect<void>
  ) => Effect.Effect<boolean, StepError>
}

/** What `Prepared.run` is told besides its deadline and `beforeInput`. */
interface RunOptions {
  /** Told of each action's index as it begins, and as one that sends input sends it, as `run` says. */
  readonly onStep?: (index: number, reached: "began" | "sent") => void
  /** Whether the caller took `pauseFirst`, so that the first action takes no pause of its own. */
  readonly paused?: boolean
}

/** The actions of a request, prepared on its page before the page is asked for. */
export interface Prepared {
  /** The first action, as a message names it, such as `actions[0], a click on #buy`. */
  readonly first: string
  /** Each action, in order, as a message names it. */
  readonly descriptions: ReadonlyArray<string>
  /**
   * What the scripts returned so far, in order: each that has ended, and one
   * whose code the driver has sent and whose value has not come, as
   * `{ index }`, as for a script whose document went before its value did.
   */
  readonly scripts: () => ReadonlyArray<ScriptResult>
  /**
   * With `humanize`, the person's pause before the first action, when that
   * is a `click`, a `type` or a `scroll`, for the caller to take before it
   * judges the page the actions start on, so that what the Verdict reads is
   * the page that input then reaches; `run` is then told `paused`. Otherwise
   * none, and the pause, if any, is taken in the action: after a `wait`
   * first, the Verdict is read before the waits, with Humanize or without.
   */
  readonly pauseFirst: Effect.Effect<void> | undefined
  /**
   * Runs the actions in order, each by `deadline`, in milliseconds on the
   * monotonic clock (`Monotonic`), and returns what their scripts returned, in
   * order; it runs them once. `beforeInput` runs at most once, as the first
   * action that sends input to the page, a script included, begins it, as
   * `Step.run` says: for a click, typing or scroll, after its pause, so that a
   * renderer that crashes during that pause has had no input, and not at all
   * should that action run out of time first; and `onStep`, if given, with each
   * action's index as it begins (`began`) and, for one that sends input, just
   * before what changes the page goes to it (`sent`): a click's press or a
   * scroll's first notch, the pointer moved there; for typing, after the click
   * that focuses its element, its first character, as a key, after any Shift
   * that key needs, or as text no key types, as `é`; for a script, its code, as
   * the driver sends it, and `began` again should it find that the code never
   * ran. `onStep` is called as each happens, in the same step, and must neither
   * wait nor fail. Fails with `ActionFailed` for an action whose element is not
   * there or cannot be aimed at, and for a script that throws or whose value
   * cannot be returned; with `ActionOutOfTime` for one that does not end by
   * `deadline`, a script still running being stopped as the scope closes; and
   * with `PageCrashed` as soon as the page's renderer has crashed. With
   * `paused`, the caller has taken `pauseFirst`, and the first action takes no
   * pause of its own.
   */
  readonly run: (
    deadline: Monotonic.Moment,
    beforeInput: Effect.Effect<void>,
    options?: RunOptions
  ) => Effect.Effect<ReadonlyArray<ScriptResult>, StepError | ActionOutOfTime>
}

/**
 * Checks `code` in the world without running it: that it is a function body,
 * with the browser's `AsyncFunction` constructor, which parses the body alone,
 * so that no code can close the function early and run outside it; and that
 * the text it runs as (`called`) compiles, as a function made of it and never
 * called, since a body that is one on a line of its own may not be one after
 * the function's brace, as one that starts with `-->` is not.
 */
const parsed = (code: string) =>
  `void new (Object.getPrototypeOf(async function () {}).constructor)(${JSON.stringify(code)}), void new Function(${
    JSON.stringify(`return (${called(code)}
)`)
  })`

/**
 * Runs `code` as the body of an async function and gives its value. Called
 * plainly, outside strict mode, the function's `this` is the world's global.
 * It starts the first line, as the expression a world evaluates does, so
 * that an error's stack numbers its lines as `code` does.
 */
const called = (code: string) =>
  `(async function () {${code}
})()`

/** The longest the stop of a script's world waits for each of its commands, in milliseconds. */
const stopMs = 50

/**
 * The bytes a value's JSON takes in UTF-8 as the response writes it, which a
 * page's scripts count against `maxScriptBytes`.
 */
const bytesOf = (value: Schema.Json) => Buffer.byteLength(JSON.stringify(value), "utf8")

/**
 * A script that could not run, or whose value cannot be returned, as the
 * `ActionFailed` a Fetch ends with. What it threw goes in `scriptError`,
 * never in the message, which traces record, since it can hold anything the
 * script or the page held.
 */
const scriptFailed = (
  description: string,
  index: number,
  error: IsolatedWorld.EvaluationError | IsolatedWorld.ValueTooLarge | IsolatedWorld.WorldUnavailable
) => {
  if (error._tag === "EvaluationError") {
    return new ActionFailed({
      index,
      message: `${description}: ${
        error.kind === "threw" ? "it threw, or its promise rejected" : "its value cannot be written as JSON"
      }; scriptError says how`,
      scriptError: cutScriptError(error.thrown)
    })
  }
  return new ActionFailed({
    index,
    message: `${description}: ${
      error._tag === "ValueTooLarge"
        ? `its value's JSON takes more than the ${error.maxBytes} bytes left of the ${maxScriptBytes} a page's scripts may return together`
        : "the page kept going to other documents, so its world could not be made"
    }`
  })
}

/**
 * Prepares `actions` on `page` before it is navigated, reading its document
 * through `snapshot`, its input sent as `input` says: each selector is read
 * against the page's blank document, so that one the browser cannot read fails
 * at once, with `InvalidSelector`, before the page is asked for; and each
 * `wait` starts watching its condition, so that a quiet network counts the
 * page's requests from its first on. `content` reads the page's text, as at
 * `url`, for a `wait` for text, from its HTML read up to `maxHtmlBytes`, past
 * which a check fails with `HtmlTooLarge`. Each script's code is parsed, never
 * run, in the isolated world its scripts share, on the blank document, so that
 * code the browser cannot read fails at once, with `InvalidScript`. It watches
 * for the renderer's crash from then on. No script of the Engine's runs in the
 * page's own world: input goes through the Input domain, the page is read
 * through the DOM domain, scripts run only in their isolated world, and a
 * scroll reads where the box it scrolls has gone, and with Humanize a click
 * tests where it lands, in the driver's own world, apart from the scripts'. The
 * one exception is each world's making, whose check reads a single global of a
 * random name, changing nothing, and can land in the page's own world only if
 * the page goes to another site at that moment. Once a script has begun,
 * whatever runs in the renderer is stopped, once, as the scope closes, which
 * closes the page, the close waiting for its commands' answers only until
 * `closeBy`, when the Fetch ends, on the monotonic clock (`Monotonic`), read
 * once their sends have started, and with none left, for neither: a script can
 * leave code behind, such as a timer's, that holds the renderer, and every
 * command to the page with it, those that close it included. With nothing
 * running, the stop changes nothing.
 */
// Annotated, since the type TypeScript infers for it names a protocol type of
// the driver's that no package exports.
export const prepare: (
  page: Page.Page,
  snapshot: Page.CurrentDocument,
  actions: ReadonlyArray<Action>,
  input: InputOptions,
  url: string,
  content: Content.Content["Service"],
  closeBy: Monotonic.Moment,
  maxHtmlBytes: Page.BodyBytes
) => Effect.Effect<Prepared, WaitCondition.CheckError | InvalidScript | ActionFailed, Scope.Scope> = Effect.fn(
  "Action.prepare"
)(function*(
  page: Page.Page,
  snapshot: Page.CurrentDocument,
  actions: ReadonlyArray<Action>,
  input: InputOptions,
  url: string,
  content: Content.Content["Service"],
  closeBy: Monotonic.Moment,
  maxHtmlBytes: Page.BodyBytes
) {
  // A crashed renderer answers no command passed to it, so an action waiting
  // for one, an input's or a read's, ends with the crash rather than at the
  // deadline.
  const crash = yield* Page.watchCrash(page, url)
  // The driver's world in the page's main frame, where a scroll watches where its notches go and a Humanized
  // landing is tested, apart from the world the page's scripts share, which their code could reach. Made in the
  // page's scope, so that it closes with the page, not within an action's time, and sends nothing as it does.
  const driverWorld = yield* IsolatedWorld.make(page, { closesWithPage: true })
  // The hand that sends the page's input, which keeps where it left the pointer from one action to the next, and
  // with Humanize tests where it lands in that world.
  const hand = yield* Input.makeHand(
    page,
    input.humanize ? { humanize: true, world: driverWorld } : { humanize: false }
  )
  // A person's pause before acting, and before typing the hand's move from the mouse to the keyboard.
  const pause = (span: Humanize.Span) => input.humanize ? Humanize.pause(span) : Effect.void
  const steps: Array<Step> = []
  // The world the page's scripts share, made with the first, and what they return.
  let world: IsolatedWorld.IsolatedWorld | undefined
  const scripts: Array<ScriptResult> = []
  // The script whose code the driver has sent and whose value has not come yet.
  let pendingScript: number | undefined
  let scriptBytesLeft = maxScriptBytes
  let scriptBegun = false
  for (const [index, action] of actions.entries()) {
    const name = `actions[${index}]`
    // Sends the input by the deadline, then waits for the page to settle wherever it took it.
    const inputStep = (
      description: string,
      send: (
        dispatching: Effect.Effect<void>
      ) => Effect.Effect<void, Input.ElementUnavailable | Input.InputStuck | WaitCondition.CheckError>
    ): Step => ({
      description,
      input: true,
      run: Effect.fn("Action.input")(function*(
        deadline: Monotonic.Moment,
        reached: (state: "began" | "sent") => void,
        paused: boolean,
        begins: Effect.Effect<void>
      ) {
        // A person's pause before acting, unless the caller took it, which the action's deadline bounds as it bounds
        // the input; the document read after it, so that it is the one the input goes to.
        const waited = yield* (paused ? Effect.void : pause(Humanize.beforeAction)).pipe(
          Effect.timeoutOption(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now))))
        )
        if (Option.isNone(waited)) return false
        const read = yield* HeldRead.by(snapshot(), deadline)
        if (Option.isNone(read)) return false
        const before = read.value
        // Input begins only now, as the action goes to the driver, so that a crash during the pause or the read
        // leaves the attempt as one with none.
        yield* Effect.uninterruptible(begins)
        const sent = yield* send(Effect.sync(() => reached("sent"))).pipe(
          Effect.catchTag(
            ["ElementUnavailable", "InputStuck"],
            (error) => Effect.fail(new ActionFailed({ message: `${description}: ${error.message}`, index }))
          ),
          Effect.timeoutOption(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now))))
        )
        return Option.isSome(sent) && (yield* settle(page, snapshot, before, deadline))
      })
    })
    switch (action.type) {
      case "click": {
        yield* Input.checkSelectors(page, action)
        steps.push(
          inputStep(
            `${name}, a click on ${Input.describe(action)}`,
            (dispatching) => Input.click(hand, action, dispatching)
          )
        )
        break
      }
      case "type": {
        yield* Input.checkSelectors(page, action)
        steps.push(inputStep(
          `${name}, typing into ${Input.describe(action)}`,
          // Sent once the text starts to go, not while the click that focuses the element does.
          (dispatching) =>
            Input.click(hand, action).pipe(
              Effect.andThen(pause(Humanize.handToKeyboard)),
              Effect.andThen(Input.typeText(hand, action.text, dispatching))
            )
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
          (dispatching) =>
            Input.scroll(hand, driverWorld, {
              x: Input.ScrollDistance.make(x),
              y: Input.ScrollDistance.make(y),
              notch: wheelNotch[input.os],
              ...(over === undefined ? {} : { over })
            }, dispatching).pipe(
              // The driver's own code failing in its world, or its answer too large to take, a fault of the driver's:
              // the page could not be read.
              Effect.catchTags({
                EvaluationError: (error) =>
                  Effect.fail(
                    new Content.UnreadableContent({ reason: `the scroll's watch of the page: ${error.message}` })
                  ),
                ValueTooLarge: (error) =>
                  Effect.fail(
                    new Content.UnreadableContent({
                      reason: `the scroll's watch of the page answered more than ${error.maxBytes} bytes`
                    })
                  )
              })
            )
        ))
        break
      }
      case "wait": {
        const watched = yield* WaitCondition.watch(page, action.for, url, content, maxHtmlBytes)
        steps.push({
          description: `${name}, the wait for ${watched.description}`,
          input: false,
          run: watched.until
        })
        break
      }
      case "script": {
        const description = `${name}, the script`
        if (world === undefined) {
          // The world closes with the page, so closing it sends nothing, which a renderer held by code would hold.
          const made = yield* IsolatedWorld.make(page, { closesWithPage: true })
          world = made
          // As the scope closes, before the page's own steps of closing, which a held renderer would hold.
          // The driver reads its deadlines on the wall clock, so the Fetch's end is told it as a moment there, as
          // the stop begins: a step of the wall clock during the stop moves its wait.
          yield* Effect.addFinalizer(() =>
            scriptBegun
              // Waited for until the Fetch's own end, read once the stop's sends have started, at most its own time.
              ? Effect.flatMap(
                Monotonic.onWallClock(closeBy),
                (by) => Effect.ignore(made.stop(Duration.millis(stopMs), by))
              )
              : Effect.void
          )
        }
        const scriptWorld = world
        yield* scriptWorld.evaluate(parsed(action.code)).pipe(
          Effect.catchTag(
            "EvaluationError",
            // The error's first line, its name and message: the rest is the stack of the check.
            (error) =>
              Effect.fail(new InvalidScript({ action: description, reason: error.thrown.split("\n")[0] ?? "" }))
          ),
          // The blank page went to another document before it was asked for, which nothing of the Engine's does.
          Effect.catchTags({
            ValueTooLarge: (error) => Effect.fail(scriptFailed(description, index, error)),
            WorldUnavailable: (error) => Effect.fail(scriptFailed(description, index, error)),
            DocumentLeft: ({ frameId }) =>
              Effect.fail(scriptFailed(description, index, new IsolatedWorld.WorldUnavailable({ frameId })))
          })
        )
        steps.push({
          description,
          // A script can send input of its own, such as a form's submission.
          input: true,
          run: Effect.fn("Action.script")(function*(
            deadline: Monotonic.Moment,
            reached: (state: "began" | "sent") => void,
            _paused: boolean,
            begins: Effect.Effect<void>
          ) {
            yield* Effect.uninterruptible(begins)
            const read = yield* HeldRead.by(snapshot(), deadline)
            if (Option.isNone(read)) return false
            const before = read.value
            if (deadline - (yield* Monotonic.now) <= 0) return false
            // The stop as the scope closes is armed from when the code is sent, and disarmed again, unless an
            // earlier script armed it, when the code never ran: the browser answered so, or it was never sent.
            let armedHere = false
            const onRunning = (running: boolean) => {
              // Its code is what goes to the page, and may change it, as a form
              // sent: sent as the driver sends it, and not once it never ran.
              reached(running ? "sent" : "began")
              pendingScript = running ? index : undefined
              if (running && !scriptBegun) {
                scriptBegun = true
                armedHere = true
              } else if (!running && armedHere) {
                scriptBegun = false
                armedHere = false
              }
            }
            // The page's deadline as it is, so that no time before the driver reads its clock moves it. The driver
            // reads its deadlines on the wall clock, so the deadline is told it as a moment there, as the script
            // starts: a step of the wall clock while the script runs moves its wait.
            const ran = yield* scriptWorld.evaluate(called(action.code), {
              deadline: yield* Monotonic.onWallClock(deadline),
              maxBytes: scriptBytesLeft,
              onRunning
            })
              .pipe(
                // Its document went before its promise settled: it has no value, and the page is followed on.
                Effect.catchTag("DocumentLeft", () => Effect.succeedNone),
                Effect.catchTags({
                  EvaluationError: (error) => Effect.fail(scriptFailed(description, index, error)),
                  ValueTooLarge: (error) => Effect.fail(scriptFailed(description, index, error)),
                  WorldUnavailable: (error) => Effect.fail(scriptFailed(description, index, error))
                }),
                Effect.asSome,
                // Each of the evaluation's commands waits only the time left, so this is the deadline passing.
                Effect.catchTag("CdpTimeout", () => Effect.succeedNone)
              )
            // Out of time: the stop as the scope closes, once, frees a renderer the script holds.
            if (Option.isNone(ran)) return false
            const value = ran.value
            if (Option.isSome(value)) {
              // Counted again as the response writes it, which can take more than the browser's JSON did, as
              // `1e20` written out in full does.
              const bytes = bytesOf(value.value)
              if (bytes > scriptBytesLeft) {
                return yield* scriptFailed(
                  description,
                  index,
                  new IsolatedWorld.ValueTooLarge({ maxBytes: scriptBytesLeft })
                )
              }
              scriptBytesLeft -= bytes
            }
            scripts.push(Option.isSome(value) ? { index, value: value.value } : { index })
            pendingScript = undefined
            return yield* settle(page, snapshot, before, deadline)
          })
        })
        break
      }
      default:
        return action satisfies never
    }
  }
  const prepared: Prepared = {
    first: steps[0]?.description ?? "actions[0]",
    descriptions: steps.map((step) => step.description),
    scripts: () => pendingScript === undefined ? [...scripts] : [...scripts, { index: pendingScript }],
    pauseFirst: input.humanize && actions[0] !== undefined && paced.has(actions[0].type)
      ? Humanize.pause(Humanize.beforeAction)
      : undefined,
    run: Effect.fn("Action.run")(function*(
      deadline: Monotonic.Moment,
      beforeInput: Effect.Effect<void>,
      { onStep, paused = false }: RunOptions = {}
    ) {
      let inputSent = false
      for (const [index, step] of steps.entries()) {
        // A crash already reported comes first, before the first input's bookkeeping and before a step that
        // would end at once for want of time.
        yield* crash.check
        const first = step.input && !inputSent
        if (first) inputSent = true
        onStep?.(index, "began")
        const reached = (state: "began" | "sent") => onStep?.(index, state)
        const ended = (yield* Monotonic.now) < deadline &&
          (yield* Effect.raceFirst(
            step.run(deadline, reached, paused && index === 0, first ? beforeInput : Effect.void),
            crash.crashed
          ))
        if (!ended) {
          // A crash reported once the check above had passed, as the step gave up for want of time or before a
          // step the deadline kept from running, is still the crash. The race above catches one reported while
          // the step runs, its first input's bookkeeping included; these are races a test can hardly arrange.
          yield* crash.check
          return yield* new ActionOutOfTime({ action: step.description })
        }
      }
      return scripts
    })
  }
  return prepared
})
