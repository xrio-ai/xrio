// SPDX-License-Identifier: AGPL-3.0-only
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Ref,
  Result,
  Schema,
  type Scope,
  Semaphore,
  Stream
} from "effect"
import { Buffer } from "node:buffer"
import { randomBytes } from "node:crypto"
import type { EventParams, SendOptions } from "./Connection.ts"
import { type CdpError, CdpTimeout } from "./Errors.ts"
import type { DOM, Page as PageDomain, Runtime } from "./generated/protocol.ts"
import type { Page } from "./Page.ts"

/**
 * An isolated world of one frame: a JavaScript world of the driver's own
 * beside the page's, sharing the frame's DOM but no globals with it, so that
 * no script of the page can reach what runs there.
 *
 * The world belongs to the frame's current document. When the frame goes to
 * another document, the world is created again there the next time code is
 * evaluated in it, with its bindings. A document the browser keeps to show
 * again, as on going back, keeps its world too.
 *
 * The Runtime domain is never enabled for it. The browser then sends no
 * console events and no news of execution contexts, so the world's console
 * reaches the driver through a binding of its own, and the world is created
 * again once the browser no longer finds it.
 */
export interface IsolatedWorld {
  readonly frameId: PageDomain.FrameId
  /**
   * Evaluates a JavaScript expression in the world, waits for the promise it
   * returns, if it returns one, and returns its value as JSON: `None` when
   * `JSON.stringify` writes none for it, as for `undefined`, a symbol, or a
   * function without `toJSON`. Inside, `this` is the world's global object.
   * For statements, wrap them in an async function and call it. The
   * expression starts the first line of the code the browser compiles, so
   * that an error's stack numbers its lines as the expression does.
   *
   * Fails with `EvaluationError` when the expression throws, its promise
   * rejects or its value cannot become JSON, as with a cycle; with
   * `ValueTooLarge` when the value's JSON takes more than `maxBytes`; with
   * `DocumentLeft` when the frame went to another document, or the page
   * closed, before the value came; with `WorldUnavailable` when the frame
   * went to another document during each of three attempts to create the
   * world; with `CdpTimeout` when the value takes longer than `timeout`, or
   * comes past `deadline`, though the code goes on running in the world (see
   * `stop`); and with another `CdpError` when the browser refuses a command,
   * as for a frame that has gone or is in another renderer process.
   */
  readonly evaluate: (
    expression: string,
    options?: EvaluateOptions
  ) => Effect.Effect<
    Option.Option<Schema.Json>,
    EvaluationError | ValueTooLarge | DocumentLeft | WorldUnavailable | CdpError
  >
  /**
   * Holds the node `nodeId` names in the frame's current document in the
   * world, until the calling scope closes: its handle in the world's own
   * context, made first should the world not be, in a group of its own,
   * which is let go of as the scope closes, apart from the caller, with
   * whatever `callOn` returned or threw on it. The handle names that very
   * node for as long as the world's context lives, so that `callOn` reads no
   * other the node's id, or a selector, would name by then, and names
   * nothing once the context has gone with its document. Each command waits
   * as `options` say. Should the world's context have gone with a document
   * the frame has left, the world is made again in the current document and
   * the node asked for once more there, as `evaluate` runs its code once
   * more. The browser either answers that the context has gone, or, for a
   * context of a document it keeps to show again, as on going back, refuses
   * every node of the current one; a call on the world's global then tells
   * which. Fails with `DocumentLeft` when the context has gone again, told
   * either way, or the frame went to another document while it was asked,
   * the world then made again by the next call; with `WorldUnavailable` as
   * `evaluate` does; and with another `CdpError` when the browser refuses a
   * command, as for a node that has gone.
   */
  readonly holdNode: (
    nodeId: DOM.NodeId,
    options?: SendOptions
  ) => Effect.Effect<HeldNode, DocumentLeft | WorldUnavailable | CdpError, Scope.Scope>
  /**
   * Calls `functionDeclaration` in the world, with `this` the node `held`
   * holds and `args` its arguments, waits for the promise it returns, if it
   * returns one, and returns its value, by value: `None` for `undefined`.
   * The call goes through the world's own global, with the node as its
   * argument, so that the browser refuses a node of any other world, and in
   * the node's group, so that whatever it returns or throws is let go of
   * with the node. A `timeout` bounds the call: on the monotonic clock,
   * checked before the command goes and once its answer has come, so that
   * no command goes, and no answer is taken, past it.
   *
   * Fails with `EvaluationError` when the function throws or its promise
   * rejects; with `DocumentLeft` when the world's context has gone with its
   * document, the world then made again by the next hold; with `CdpTimeout`
   * past `timeout`, whatever the answer was; and with another `CdpError`
   * when the browser refuses the command.
   */
  readonly callOn: (
    held: HeldNode,
    functionDeclaration: string,
    args: ReadonlyArray<Schema.Json>,
    options?: { readonly timeout?: Duration.Input }
  ) => Effect.Effect<Option.Option<unknown>, EvaluationError | DocumentLeft | CdpError>
  /**
   * Stops the JavaScript running in the page, and lets no more run there:
   * code that never ends, as a loop, the world's own or one a timer of its
   * starts again and again, keeps the renderer from answering any command
   * for the page, those that close it included. The browser stops whatever
   * runs at that moment, which may be the page's own script, and runs none of
   * the page's from then on, so this is for a page about to close. The
   * browser answers both commands at once, even while code holds the
   * renderer; each waits `timeout` at most, 50 ms unless given. With a
   * `timeout` of 0, both are sent and not waited for: their answers, or 50
   * ms, end them apart from the caller, as for a page closing with no time
   * left. With a `deadline`, a time in the clock's milliseconds, both are
   * sent apart from the caller too, each still waiting `timeout`, or 50 ms for
   * a `timeout` of 0, and the caller waits for their answers only until the
   * earlier of `timeout` and `deadline`, read once both sends have started, so
   * that no time spent sending them moves the end of the caller's wait; one
   * that has passed by then waits for none. Their answers are then not used:
   * the stop succeeds, as one for a page about to close, whatever the browser
   * answered. The wait can end while the commands are still queued for the
   * browser, as behind a write the pipe has not finished; they stay queued for
   * it while the pipe is open.
   */
  readonly stop: (timeout?: Duration.Input, deadline?: number) => Effect.Effect<void, CdpError>
  /**
   * Subscribes to the calls of the world's bindings and to its console
   * messages, delivered in the order they were made. As with a channel's
   * `listen`, subscribe before evaluating the code that makes them; the
   * stream ends when the subscription's scope closes or the connection ends.
   */
  readonly listen: Effect.Effect<Stream.Stream<WorldEvent>, never, Scope.Scope>
}

/** A node held in a world, as `IsolatedWorld.holdNode` holds it. */
export interface HeldNode {
  /** The node's handle in the world's context. */
  readonly objectId: Runtime.RemoteObjectId
  /** The world's global object in that context, which calls on the node go through. */
  readonly global: Runtime.RemoteObjectId
  /** The node's own group, let go of as the holding scope closes. */
  readonly objectGroup: string
}

/** How to prepare an isolated world. */
export interface IsolatedWorldOptions {
  /** The frame, by default the page's main frame. Only frames in the page's own renderer process can be reached. */
  readonly frameId?: PageDomain.FrameId
  /**
   * Functions to define as globals of the world, each taking one string. A
   * call of one reaches the driver as a `BindingCalled` event. A name
   * belongs to the page rather than the world: two worlds of one page must
   * not share one.
   */
  readonly bindings?: ReadonlyArray<string>
  /**
   * Whether the world's scope closes only as its page closes, so that closing
   * it removes nothing: its bindings and handles go with the page. Otherwise
   * closing the scope removes its bindings, each command waiting half a
   * second at most.
   */
  readonly closesWithPage?: boolean
}

/** How to evaluate an expression. */
export interface EvaluateOptions {
  /**
   * How long to wait for the value, and for each command that creates the
   * world first. With no `deadline` either, each command waits the
   * connection's 30 seconds; with one, each waits what is left until it.
   */
  readonly timeout?: Duration.Input
  /**
   * The time by which the value must come, in the clock's milliseconds, read
   * as it is rather than from when the evaluation starts, so that a caller's
   * deadline is not moved by the time before the call. With `timeout` too,
   * the earlier of the two holds.
   */
  readonly deadline?: number
  /**
   * The most bytes the value's JSON may take, in UTF-8, as a whole number:
   * a fraction counts as the whole number below it. A larger value is
   * refused in the world, before it is sent, when its length alone shows it,
   * and otherwise once it arrives. Without one, any value one string holds.
   */
  readonly maxBytes?: number
  /**
   * Told `true` right before the code is sent to the browser, from when it
   * may run, and `false` if it then never ran: when the browser answers so,
   * as when the frame had gone to another document first and the code is
   * sent once more in the world created again; or when the evaluation's time
   * runs out before the code is sent, the time the callback takes included,
   * and nothing is sent. It is a plain function, called as the command goes
   * out; the time it takes counts against `timeout` and `deadline`.
   */
  readonly onRunning?: (running: boolean) => void
}

/** The `console` methods that write their arguments as they are. */
const plainConsoleMethods = [
  "debug",
  "dir",
  "dirxml",
  "error",
  "info",
  "log",
  "table",
  "warn"
] as const

/**
 * The `console` methods whose messages a world reports, of its `console` and
 * of each console `console.context` makes. `time` and `countReset` report
 * only a misuse, as V8's console does.
 */
export const consoleMethods = [
  ...plainConsoleMethods,
  "assert",
  "clear",
  "count",
  "countReset",
  "group",
  "groupCollapsed",
  "groupEnd",
  "time",
  "timeEnd",
  "timeLog",
  "trace"
] as const

/** The `console` method that wrote a message. */
export type ConsoleMethod = (typeof consoleMethods)[number]

/** One of the world's bindings was called. */
export interface BindingCalled {
  readonly _tag: "BindingCalled"
  readonly name: string
  readonly payload: string
}

/**
 * Code in the world wrote to its console. The text is the arguments joined by
 * spaces: strings as they are, numbers and BigInts as the browser's console
 * describes them, as in `NaN`, `-0` and `10n`, errors with their stacks, and
 * other values as JSON where they have it. Where V8's console writes text of
 * its own, the text is V8's (`v8/src/inspector/v8-console.cc`
 * in Chromium 156), as a test compares: `count` writes `default: 2`, the
 * timers `default: 1.5 ms`, a missing count or timer its warning; `assert`
 * writes its arguments after the condition; and `assert`, `clear`, `group`,
 * `groupCollapsed`, `groupEnd` and `trace` called without arguments write
 * `console.` and their name. `trace` adds the stack where it was called. As
 * in V8, `clear` also starts every count again, and each console
 * `console.context` makes keeps counts and timers of its own.
 */
export interface ConsoleMessage {
  readonly _tag: "ConsoleMessage"
  readonly method: ConsoleMethod
  readonly text: string
  /** The name given to `console.context`, for a message of a console it made. */
  readonly context?: string
}

/** What a world reports while code runs in it. */
export type WorldEvent = BindingCalled | ConsoleMessage

/**
 * The expression threw or its promise rejected (`threw`), or its value could
 * not become JSON (`notJson`): `JSON.stringify` threw on it, as for a cycle, a
 * BigInt or a `toJSON` that throws; it is nested more than `maxValueDepth`
 * arrays and objects deep; or its JSON could not be read, as for a number past
 * JavaScript's range. The message says only which, since what was thrown can
 * hold anything the code or the page held, and traces record messages.
 */
export class EvaluationError extends Schema.TaggedError<EvaluationError>()("EvaluationError", {
  message: Schema.String,
  kind: Schema.Literals(["threw", "notJson"]),
  /**
   * What was thrown: an error with its stack, and any other value as text or
   * JSON; for `notJson`, why: the text of what `JSON.stringify` threw, without
   * a stack, or that it cannot be written as text, or the driver's own, for a
   * value nested too deep or JSON it cannot read.
   */
  thrown: Schema.String
}) {}

const evaluationError = (kind: EvaluationError["kind"], thrown: string) =>
  new EvaluationError({
    message: kind === "threw" ? "The expression threw, or its promise rejected" : "The value cannot become JSON",
    kind,
    thrown
  })

/**
 * The most arrays and objects one within another that a value may have: a
 * value nested deeper, which the browser writes as JSON, can be more than
 * Node writes again, as older versions of V8 write it with a call for each
 * level.
 */
export const maxValueDepth = 1_000

/** The value's JSON takes more bytes than the evaluation allowed (`EvaluateOptions.maxBytes`). */
export class ValueTooLarge extends Schema.TaggedError<ValueTooLarge>()("ValueTooLarge", {
  /** The limit, as a whole number of bytes. */
  maxBytes: Schema.Int
}) {}

/** `EvaluateOptions.maxBytes` as a whole number of bytes, or none for no limit. */
const limitOf = (maxBytes: number | undefined) =>
  maxBytes === undefined || maxBytes === Number.POSITIVE_INFINITY
    ? undefined
    : Number.isNaN(maxBytes)
    ? 0
    : Math.max(0, Math.floor(maxBytes))

/**
 * The frame went to another document, or the page closed, while the value
 * was awaited, as when the code itself sets `location` and then waits: the
 * code ran, at least in part, and its value is lost.
 */
export class DocumentLeft extends Schema.TaggedError<DocumentLeft>()("DocumentLeft", {
  frameId: Schema.String
}) {}

/**
 * The world could not be created in three attempts: each time, the frame
 * went to another document first, or the world's setup failed.
 */
export class WorldUnavailable extends Schema.TaggedError<WorldUnavailable>()("WorldUnavailable", {
  frameId: Schema.String
}) {}

/**
 * The browser's answer when a command names an execution context that no
 * longer exists, or one of another renderer process: the code never ran.
 */
const contextGone = "Cannot find context with specified id"

const isContextGone = (error: CdpError) => error._tag === "CdpProtocolError" && error.message === contextGone

/**
 * The browser's answer to an evaluation whose document went away, or whose
 * page closed, before its value came, whether the frame stayed in its
 * renderer process or not: the code had begun.
 */
const documentGone = "Inspected target navigated or closed"

const isDocumentGone = (error: { readonly _tag: string; readonly message?: string }) =>
  error._tag === "CdpProtocolError" && error.message === documentGone

/** The command's answer, or `None` when the context it names is gone. */
const noneIfGone = <A, R>(command: Effect.Effect<A, CdpError, R>) =>
  command.pipe(Effect.asSome, Effect.catchIf(isContextGone, () => Effect.succeedNone))

/**
 * How long each command that removes the world as its scope closes waits:
 * the browser answers them at once, unless code holds the renderer.
 */
const closingTimeout = "500 millis"

/**
 * How long the description of an object thrown waits, at most, in
 * milliseconds: the code has failed by then, and a description that does not
 * come, or would come past the evaluation's time, leaves the browser's own.
 */
const describeMs = 500

/**
 * When an evaluation's time runs out, in milliseconds since the epoch, with
 * the time it was given; or none, for the connection's own time.
 */
type Deadline = { readonly at: number; readonly timeoutMs: number } | undefined

/**
 * The evaluation's time ran out at `method`: before it was sent, which it then
 * is not, when `sent` is `false`, or while it was under way.
 */
const outOfTime = (method: string, deadline: NonNullable<Deadline>, sent?: false) =>
  new CdpTimeout({ method, timeoutMs: Math.round(deadline.timeoutMs), ...(sent === undefined ? {} : { sent }) })

/**
 * What a command of an evaluation waits: the evaluation's time left, or as
 * `otherwise` says without one, the connection's own unless it says. With no time left, the command is not sent,
 * and the evaluation fails with `CdpTimeout` for it.
 */
const optionsBy = (deadline: Deadline, method: string, otherwise: SendOptions = {}) =>
  deadline === undefined
    ? Effect.succeed<SendOptions>(otherwise)
    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
      now >= deadline.at
        ? Effect.fail(outOfTime(method, deadline, false))
        : Effect.succeed<SendOptions>({ timeout: Duration.millis(deadline.at - now), deadline: deadline.at }))

/** How long each command of `IsolatedWorld.stop` waits unless told: the browser answers them at once, even while code runs. */
const stopTimeout = "50 millis"

// How many times to create the world before giving up, when the frame keeps
// going to other documents meanwhile.
const creationAttempts = 3

const byteLength = (text: string) => Buffer.byteLength(text, "utf8")

/**
 * How many arrays and objects deep `json` nests, counting up to `limit` and
 * one more at most, so that a long text is not read past where it is too
 * deep.
 */
const depthOf = (json: string, limit: number) => {
  let depth = 0
  let deepest = 0
  let inString = false
  for (let index = 0; index < json.length && deepest <= limit; index++) {
    const code = json.charCodeAt(index)
    if (inString) {
      // A backslash escapes the character after it; a quote ends the string.
      if (code === 92) index++
      else if (code === 34) inString = false
    } else if (code === 34) inString = true
    else if (code === 91 || code === 123) deepest = Math.max(deepest, ++depth)
    else if (code === 93 || code === 125) depth--
  }
  return deepest
}

/**
 * A name nothing else uses, for a world or a binding. Neither is ever visible
 * to the page; random so that two worlds of one page never share one.
 */
const uniqueName = () => `_${randomBytes(8).toString("hex")}`

/**
 * Makes `console` of the world, whose global object is `this`, and each
 * console `console.context` makes, send each message through the binding
 * named by its first argument, as JSON of its method, text and context. The
 * second argument names the methods that write their arguments as they are.
 * Running it again in the same world changes nothing.
 */
const routeConsole = `function (binding, plain) {
  const send = this[binding]
  if (send.routesConsole) return
  const stringify = JSON.stringify
  const format = (value) => {
    if (typeof value === "string") return value
    if (typeof value === "bigint") return value + "n"
    if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value)
    if (value instanceof Error) return String(value.stack ?? value)
    try {
      const json = stringify(value)
      if (json !== undefined) return json
    } catch {}
    try {
      return String(value)
    } catch {
      return Object.prototype.toString.call(value)
    }
  }
  const text = (values) => values.map(format).join(" ")
  // What V8 writes for these when they are called with no arguments.
  const defaulted = (method, values) => values.length === 0 ? "console." + method : text(values)
  const everyCount = []
  const route = (target, context) => {
    const report = (method, written) =>
      send(stringify(context === undefined ? { method, text: written } : { method, text: written, context }))
    for (const method of plain) target[method] = (...values) => report(method, text(values))
    for (const method of ["group", "groupCollapsed"]) {
      target[method] = (...values) => report(method, defaulted(method, values))
    }
    target.clear = (...values) => {
      for (const counts of everyCount) counts.clear()
      report("clear", defaulted("clear", values))
    }
    target.groupEnd = (...values) => report("groupEnd", defaulted("groupEnd", values))
    target.assert = (condition, ...values) => {
      if (!condition) report("assert", values.length === 0 ? "console.assert" : text(values))
    }
    target.trace = (...values) => {
      const stack = String(new Error().stack).split("\\n").slice(2)
      report("trace", [defaulted("trace", values), ...stack].join("\\n"))
    }
    const counts = new Map()
    everyCount.push(counts)
    target.count = (label = "default") => {
      const count = (counts.get(String(label)) ?? 0) + 1
      counts.set(String(label), count)
      report("count", String(label) + ": " + count)
    }
    target.countReset = (label = "default") => {
      if (!counts.delete(String(label))) report("countReset", "Count for '" + label + "' does not exist")
    }
    const timers = new Map()
    target.time = (label = "default") => {
      if (timers.has(String(label))) report("time", "Timer '" + label + "' already exists")
      else timers.set(String(label), performance.now())
    }
    const elapsed = (method, label, values) => {
      const started = timers.get(String(label))
      if (started === undefined) return report(method, "Timer '" + label + "' does not exist")
      report(method, [String(label) + ": " + (performance.now() - started) + " ms", ...values.map(format)].join(" "))
    }
    target.timeLog = (label = "default", ...values) => elapsed("timeLog", label, values)
    target.timeEnd = (label = "default") => {
      elapsed("timeEnd", label, [])
      timers.delete(String(label))
    }
    return target
  }
  // V8's console.context makes a console with every console method. Those
  // that write a message are routed; profile, profileEnd and timeStamp stay V8's.
  const makeContext = console.context
  route(console)
  console.context = (name = "") => route(makeContext.call(console, name), String(name))
  send.routesConsole = true
}`

/**
 * Evaluates `expression` and writes its value with the world's runner, which
 * is `this`, in one command, so that the value never leaves the world before
 * its length is checked, and the document cannot go between a value and its
 * writing. The expression is what a function of its own returns, with
 * nothing of the driver's in its scope: the runner, and `maxLength`, which
 * comes as a number in the code, each reach it only as the runner's own
 * arguments. The runner calls it with the world's global as `this`, and
 * awaits its value itself, with no step of the driver's own that calls a
 * `then`. A promise of the browser's own is awaited without its `then` while
 * `Promise.prototype.constructor` is the browser's; code that replaces both
 * changes how later values resolve, as it changes any promise of the world's. The expression starts the
 * first line, so that its lines keep their numbers.
 */
const evaluatedAndWritten = (expression: string, maxLength: number) =>
  `function () { return this(function () { return (${expression}
) }, ${maxLength}) }`

/**
 * Made in each world as it is created, on its global object, before any code
 * of a caller's runs there: the world's runner, a closure over the
 * `JSON.stringify`, `String` and `Reflect.apply` the world had then, so that
 * code which later replaces any of them changes nothing of how values are
 * written or limited. Given a function and `maxLength`, it calls the
 * function with the global as `this`, through `Reflect.apply`, so that the
 * function cannot reach the runner as its caller, and returns, as text only,
 * so that no `then` code may add to an object can step in: the JSON of the
 * function's value; `undefined` when the value has none; `null` when the
 * JSON is longer than `maxLength` UTF-16 code units, each of which takes at
 * least a byte in UTF-8; or, for a value JSON cannot hold, `!` and what
 * stopped it as text, or, when turning it into text throws, a sentence that
 * says so, where JSON never starts with `!`. Its code is strict, so that a
 * stack trace's frames, from it down, give no code the runner as their
 * `this`. With `describing`, it gives, at once, what `thrown`, the first
 * argument, is as text instead: its JSON, or, for a value that has none, its
 * text.
 */
const makeRunner = `function () {
  "use strict"
  const stringify = JSON.stringify
  const asText = String
  const apply = Reflect.apply
  const global = this
  const run = async (code, maxLength) => {
    // Awaited here alone, with no then of the driver's: a promise of the browser's own resolves without its then
    // while Promise.prototype.constructor is the browser's own.
    const value = await apply(code, global, [])
    let json
    try {
      json = stringify(value)
    } catch (stopped) {
      // What stopped it may not be written as text, as an object of no prototype cannot: its conversion throws.
      try {
        return "!" + asText(stopped)
      } catch {
        return "!What JSON.stringify threw cannot be written as text"
      }
    }
    return json === undefined || json.length <= maxLength ? json : null
  }
  return (codeOrThrown, maxLength, describing) => {
    if (!describing) return run(codeOrThrown, maxLength)
    let json
    try {
      json = stringify(codeOrThrown)
    } catch {}
    return json ?? asText(codeOrThrown)
  }
}`

/** Calls the world's runner, which is `this`, to describe what was thrown. */
const describe = `function (thrown) { return this(thrown, 0, true) }`

/** What an exception threw, as text: its description, which errors have, or its value. */
const thrown = ({ exception, text }: Runtime.ExceptionDetails): string => {
  if (exception === undefined) return text
  if (exception.description !== undefined) return exception.description
  if (exception.unserializableValue !== undefined) return exception.unserializableValue
  if (exception.type === "undefined") return "undefined"
  return typeof exception.value === "string" ? exception.value : JSON.stringify(exception.value) ?? text
}

/**
 * The parameters of the one command that names a world's context by its
 * number, without that number: `Runtime.evaluate` of an expression that
 * gives the context's global object if the context has the global `binding`,
 * the world's own, and nothing otherwise. It reads that one global, under
 * V8's check that the expression changes nothing, so that should the number
 * name another context by the time the command arrives, the page's own world
 * included, it leaves nothing there.
 */
export const worldCheck = (binding: string) => ({
  expression: `typeof ${binding} === "function" ? this : void 0`,
  throwOnSideEffect: true,
  silent: true
})

const ConsolePayload = Schema.Struct({
  method: Schema.Literals(consoleMethods),
  text: Schema.String,
  context: Schema.optionalKey(Schema.String)
})
const decodeConsolePayload = Schema.decodeUnknownOption(Schema.fromJsonString(ConsolePayload))
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/**
 * Prepares an isolated world in a frame of a page opened with `Page.open`.
 * Nothing is sent to the browser until code is first evaluated in it, which
 * creates it. Closing the scope removes its bindings, so their calls no
 * longer reach the driver, unless the world closes with its page
 * (`closesWithPage`).
 *
 * Code runs in the world only through a handle on its global object, which
 * the browser never resolves in another renderer process or in a context
 * that has gone. A context's number would not do: during a navigation to
 * another site, the browser holds the page's commands and then hands them to
 * the new process, whose contexts number again from one, the page's own
 * world first. The number is used once per world, to take that handle, as
 * `create` below says.
 */
export const make = Effect.fn("IsolatedWorld.make")(function*(page: Page, options: IsolatedWorldOptions = {}) {
  const frameId = options.frameId ?? page.targetId
  const worldName = uniqueName()
  const consoleBinding = uniqueName()
  const callersBindings = options.bindings ?? []
  const bindings = [consoleBinding, ...callersBindings]
  // The world's global object, and its runner (`makeRunner`), which code runs through.
  const handles = yield* Ref.make(
    Option.none<{
      readonly global: Runtime.RemoteObjectId
      readonly runner: Runtime.RemoteObjectId
      readonly contextId: Runtime.ExecutionContextId
    }>()
  )
  const creating = yield* Semaphore.make(1)

  // Each command at most `closingTimeout`, all at once: a renderer that does not answer by then is held by
  // code that does not end, and would hold the scope's close as long as the connection's 30 seconds each.
  yield* Effect.addFinalizer(() =>
    options.closesWithPage === true ? Effect.void : Effect.forEach(
      [
        ...bindings.map((name) => page.send("Runtime.removeBinding", { name }, { timeout: closingTimeout })),
        page.send("Runtime.releaseObjectGroup", { objectGroup: worldName }, { timeout: closingTimeout })
      ],
      (command) => Effect.ignore(command),
      { concurrency: "unbounded", discard: true }
    )
  )

  /**
   * Creates the world in the frame's current document, or finds it there,
   * and returns the handle on its global object. Each command waits as
   * `deadline` leaves it, or as `otherwise` says without one. Bindings added by the
   * world's name go only to worlds of that name, in whichever process holds
   * the frame. The handle is taken only from a context that has the world's
   * own binding, by the one command that names the context by its number,
   * `worldCheck`'s. Should the frame reach another site's process before that
   * command, the number may name another context there, even the page's own
   * world: the command then reads one global of a name the page cannot know,
   * under V8's check that it changes nothing, finds no binding, and the world
   * is created again. Only the world's own binding comes between its
   * creation and the check, so that the time in which that can happen is one
   * command's answer, however many bindings the caller asks for: theirs come
   * after. Each command waits as long as `options` gives the evaluation.
   */
  const create = Effect.fn("IsolatedWorld.create")(function*(deadline: Deadline, otherwise: SendOptions) {
    for (let attempt = 0; attempt < creationAttempts; attempt++) {
      const { executionContextId } = yield* page.send(
        "Page.createIsolatedWorld",
        { frameId, worldName },
        yield* optionsBy(deadline, "Page.createIsolatedWorld", otherwise)
      )
      yield* page.send(
        "Runtime.addBinding",
        { name: consoleBinding, executionContextName: worldName },
        yield* optionsBy(deadline, "Runtime.addBinding", otherwise)
      )
      const found = yield* noneIfGone(page.send("Runtime.evaluate", {
        ...worldCheck(consoleBinding),
        contextId: executionContextId,
        objectGroup: worldName
      }, yield* optionsBy(deadline, "Runtime.evaluate", otherwise)))
      // A check that threw, as one the side-effect check stopped does, holds
      // the handle of what it threw, not of a world.
      const global = Option.flatMapNullishOr(
        found,
        (evaluated) => evaluated.exceptionDetails === undefined ? evaluated.result.objectId : undefined
      )
      if (Option.isNone(global)) continue
      const routed = yield* noneIfGone(page.send("Runtime.callFunctionOn", {
        objectId: global.value,
        functionDeclaration: routeConsole,
        arguments: [{ value: consoleBinding }, { value: plainConsoleMethods }],
        silent: true
      }, yield* optionsBy(deadline, "Runtime.callFunctionOn", otherwise)))
      if (Option.isNone(routed) || routed.value.exceptionDetails !== undefined) continue
      const made = yield* noneIfGone(page.send("Runtime.callFunctionOn", {
        objectId: global.value,
        functionDeclaration: makeRunner,
        objectGroup: worldName,
        silent: true
      }, yield* optionsBy(deadline, "Runtime.callFunctionOn", otherwise)))
      const runner = Option.flatMapNullishOr(
        made,
        (madeAnswer) => madeAnswer.exceptionDetails === undefined ? madeAnswer.result.objectId : undefined
      )
      if (Option.isNone(runner)) continue
      for (const name of callersBindings) {
        yield* page.send(
          "Runtime.addBinding",
          { name, executionContextName: worldName },
          yield* optionsBy(deadline, "Runtime.addBinding", otherwise)
        )
      }
      const created = { global: global.value, runner: runner.value, contextId: executionContextId }
      yield* Ref.set(handles, Option.some(created))
      return created
    }
    return yield* new WorldUnavailable({ frameId })
  })

  // Waiting for another evaluation's creation of the world counts against the deadline too.
  const ensure = (deadline: Deadline, otherwise: SendOptions = {}) => {
    const ensured = creating.withPermits(1)(
      Effect.flatMap(
        Ref.get(handles),
        Option.match({ onNone: () => create(deadline, otherwise), onSome: Effect.succeed })
      )
    )
    return deadline === undefined ? ensured : Effect.flatMap(Clock.currentTimeMillis, (now) =>
      ensured.pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(Math.max(0, deadline.at - now)),
          orElse: () => Effect.fail(outOfTime("Page.createIsolatedWorld", deadline))
        })
      ))
  }

  /**
   * What was thrown, as text: an object that is no error is described by the
   * world's runner, as its JSON, within `describeMs` and never past the
   * evaluation's deadline, since its `toJSON` may never end; otherwise, or
   * failing that, as the browser describes it.
   */
  const describeThrown = Effect.fn("IsolatedWorld.describeThrown")(function*(
    runner: Runtime.RemoteObjectId,
    details: Runtime.ExceptionDetails,
    deadline: Deadline
  ) {
    const { exception } = details
    if (exception?.objectId === undefined || exception.subtype === "error") return thrown(details)
    // Within the evaluation's time: what was thrown has come, and the failure is reported with it.
    const left = deadline === undefined ? describeMs : deadline.at - (yield* Clock.currentTimeMillis)
    if (left <= 0) return thrown(details)
    const described = yield* page.send("Runtime.callFunctionOn", {
      objectId: runner,
      functionDeclaration: describe,
      arguments: [{ objectId: exception.objectId }],
      returnByValue: true,
      silent: true
    }, {
      timeout: Duration.millis(Math.min(describeMs, left)),
      ...(deadline === undefined ? {} : { deadline: deadline.at })
    }).pipe(Effect.option)
    const text: unknown = Option.getOrUndefined(described)?.result.value
    return typeof text === "string" ? text : thrown(details)
  })

  const evaluate = Effect.fn("IsolatedWorld.evaluate")(function*(
    expression: string,
    evaluateOptions: EvaluateOptions = {}
  ) {
    const { timeout } = evaluateOptions
    const maxBytes = limitOf(evaluateOptions.maxBytes)
    const timeoutMs = timeout === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(timeout))
    const deadline: Deadline = yield* Effect.gen(function*() {
      if (timeoutMs === undefined && evaluateOptions.deadline === undefined) return undefined
      const now = yield* Clock.currentTimeMillis
      const given = evaluateOptions.deadline
      const at = Math.min(
        timeoutMs === undefined ? Infinity : now + timeoutMs,
        // A deadline that is no number, `NaN`, has passed, so that it never takes the place of a timeout.
        given === undefined ? Infinity : Number.isNaN(given) ? -Infinity : given
      )
      // The time it was given, as a timeout reports it.
      return { at, timeoutMs: Math.max(0, at - now) }
    })
    const told = (running: boolean) => Effect.sync(() => evaluateOptions.onRunning?.(running))
    // Sends the code, telling `onRunning` so first, and that it never ran when it was not sent or the browser
    // answers so. The time left is read again once it has been told, and once more by the connection right before
    // it writes the command, so that nothing is sent past the deadline, however long telling takes.
    const run = Effect.fnUntraced(function*({ runner }: { readonly runner: Runtime.RemoteObjectId }) {
      yield* optionsBy(deadline, "Runtime.callFunctionOn")
      yield* told(true)
      const sending = yield* optionsBy(deadline, "Runtime.callFunctionOn").pipe(Effect.tapError(() => told(false)))
      return yield* page.send("Runtime.callFunctionOn", {
        objectId: runner,
        functionDeclaration: evaluatedAndWritten(expression, maxBytes ?? Number.MAX_SAFE_INTEGER),
        awaitPromise: true,
        returnByValue: true,
        objectGroup: worldName,
        silent: true
      }, sending).pipe(
        // The browser answered that the code never ran, or the connection, past the deadline, never sent it.
        Effect.tapError((error) =>
          isContextGone(error) || (error._tag === "CdpTimeout" && error.sent === false) ? told(false) : Effect.void
        )
      )
    })
    const first = yield* ensure(deadline)
    // Gone once the frame has gone to another document: the code never ran,
    // so it runs once more in the world created again.
    const { created, answer } = yield* run(first).pipe(
      Effect.map((ran) => ({ created: first, answer: ran })),
      Effect.catchIf(
        isContextGone,
        () =>
          Ref.update(handles, (handle) => Option.contains(handle, first) ? Option.none() : handle).pipe(
            Effect.andThen(ensure(deadline)),
            Effect.flatMap((again) => Effect.map(run(again), (ran) => ({ created: again, answer: ran })))
          )
      ),
      Effect.catchIf(isDocumentGone, () => Effect.fail(new DocumentLeft({ frameId })))
    )
    if (answer.exceptionDetails !== undefined) {
      return yield* evaluationError("threw", yield* describeThrown(created.runner, answer.exceptionDetails, deadline))
    }
    const json: unknown = answer.result.value
    if (json === undefined) return Option.none()
    if (typeof json === "string" && json.startsWith("!")) return yield* evaluationError("notJson", json.slice(1))
    // `null` is the world's own refusal, by length; a value within it may still take more bytes.
    if (json === null || (maxBytes !== undefined && typeof json === "string" && byteLength(json) > maxBytes)) {
      return yield* new ValueTooLarge({ maxBytes: maxBytes ?? 0 })
    }
    if (typeof json === "string" && depthOf(json, maxValueDepth) > maxValueDepth) {
      return yield* evaluationError(
        "notJson",
        `The value is nested more than ${maxValueDepth} arrays and objects deep`
      )
    }
    const value = decodeJson(json)
    if (Option.isNone(value)) return yield* evaluationError("notJson", "The value's JSON could not be read")
    return value
  })

  const holdNode = Effect.fn("IsolatedWorld.holdNode")(function*(nodeId: DOM.NodeId, holdOptions: SendOptions = {}) {
    // The node's own group, let go of as the holding scope closes, however it closes.
    const objectGroup = `${worldName}-${randomBytes(8).toString("hex")}`
    yield* Effect.addFinalizer(() =>
      Effect.forkDetach(
        Effect.ignore(page.send("Runtime.releaseObjectGroup", { objectGroup }, { timeout: closingTimeout }))
      )
    )
    type Made = Effect.Success<ReturnType<typeof ensure>>
    const resolveIn = (made: Made) =>
      page.send("DOM.resolveNode", { nodeId, executionContextId: made.contextId, objectGroup }, holdOptions).pipe(
        Effect.map(({ object }) => ({ object, made }))
      )
    const forget = (made: Made) =>
      Ref.update(handles, (handle) => Option.contains(handle, made) ? Option.none() : handle)
    // The world let go of, so that the next call makes it again in the document then, and this hold failed.
    const left = (made: Made) => forget(made).pipe(Effect.andThen(Effect.fail(new DocumentLeft({ frameId }))))
    // Whether a refusal leaves the world's context gone. The browser either answers so, or, for a context of a
    // document it keeps to show again, refuses every node of the current one; a call on the world's global, asking
    // nothing, then tells which. Should the page go to another document as the call is answered, that answer is passed
    // on, so that the world is let go of and the hold fails as `DocumentLeft`, as for the same answer to the node's own
    // request.
    const contextGoneWith = (made: Made, refused: CdpError) =>
      isContextGone(refused)
        ? Effect.succeed(true)
        : page.send("Runtime.callFunctionOn", {
          objectId: made.global,
          functionDeclaration: "function () {}",
          silent: true
        }, holdOptions).pipe(
          Effect.as(false),
          Effect.catchIf(isContextGone, () => Effect.succeed(true)),
          Effect.catchIf((error) => !isDocumentGone(error), () => Effect.succeed(false))
        )
    const refusal = (error: CdpError) => error._tag === "CdpProtocolError" && !isDocumentGone(error)
    const first = yield* ensure(undefined, holdOptions)
    const { object, made } = yield* resolveIn(first).pipe(
      // The world's context gone: the world is made again in the frame's current document, and the node asked for
      // there once more. A refusal that leaves the context found stands, as for a node that has gone.
      Effect.catchIf(refusal, (refused) =>
        Effect.gen(function*() {
          if (!(yield* contextGoneWith(first, refused))) return yield* Effect.fail(refused)
          yield* forget(first)
          const again = yield* ensure(undefined, holdOptions)
          // Gone again, however the browser tells it, or the page went to another document meanwhile: this hold fails.
          return yield* resolveIn(again).pipe(
            Effect.catchIf(refusal, (refusedAgain) =>
              Effect.flatMap(
                contextGoneWith(again, refusedAgain),
                (gone): Effect.Effect<never, DocumentLeft | CdpError> => gone ? left(again) : Effect.fail(refusedAgain)
              )),
            Effect.catchIf(isDocumentGone, () => left(again))
          )
        })),
      Effect.catchIf(isDocumentGone, () => left(first))
    )
    if (object.objectId === undefined) return yield* new DocumentLeft({ frameId })
    const held: HeldNode = { objectId: object.objectId, global: made.global, objectGroup }
    return held
  })

  const callOn = Effect.fn("IsolatedWorld.callOn")(function*(
    held: HeldNode,
    functionDeclaration: string,
    args: ReadonlyArray<Schema.Json>,
    callOptions: { readonly timeout?: Duration.Input } = {}
  ) {
    const timeout = callOptions.timeout === undefined ? undefined : Duration.fromInputUnsafe(callOptions.timeout)
    const timeoutMs = timeout === undefined ? Infinity : Duration.toMillis(timeout)
    const startedAt = yield* Clock.monotonicTimeNanos
    // Past the timeout, on the monotonic clock, which a step of the system's clock does not move.
    const pastTimeout = Effect.map(
      Clock.monotonicTimeNanos,
      (now) => Number(now - startedAt) / 1_000_000 >= timeoutMs
    )
    const outOfCallTime = () =>
      Effect.fail(outOfTime("Runtime.callFunctionOn", { at: 0, timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 0 }))
    if (yield* pastTimeout) return yield* outOfCallTime()
    const answer = yield* page.send("Runtime.callFunctionOn", {
      objectId: held.global,
      functionDeclaration: `function (node, ...args) { return (${functionDeclaration}).apply(node, args) }`,
      arguments: [{ objectId: held.objectId }, ...args.map((value) => ({ value }))],
      returnByValue: true,
      awaitPromise: true,
      objectGroup: held.objectGroup,
      silent: true
    }, timeout === undefined ? {} : { timeout: Number.isFinite(timeoutMs) ? timeout : Duration.infinity }).pipe(
      // An answer that came past the timeout, a refusal included, however soon the timer that bounds the command
      // woke, is not taken.
      Effect.tapError(() => Effect.flatMap(pastTimeout, (past) => past ? outOfCallTime() : Effect.void)),
      Effect.catchIf(
        (error) => error._tag === "CdpProtocolError" && (isContextGone(error) || isDocumentGone(error)),
        () =>
          // The world's context gone with its document: the world is let go of, so that the next hold makes it again
          // in the document then.
          Ref.update(handles, (handle) =>
            Option.isSome(handle) && handle.value.global === held.global ? Option.none() : handle).pipe(
              Effect.andThen(Effect.fail(new DocumentLeft({ frameId })))
            )
      )
    )
    if (yield* pastTimeout) return yield* outOfCallTime()
    if (answer.exceptionDetails !== undefined) {
      return yield* evaluationError("threw", thrown(answer.exceptionDetails))
    }
    const value: unknown = answer.result.value
    return value === undefined ? Option.none<unknown>() : Option.some(value)
  })

  const toEvent = (event: EventParams<"Runtime.bindingCalled">) => {
    if (event.name === consoleBinding) {
      return Option.match(decodeConsolePayload(event.payload), {
        onNone: () => Result.fail(event),
        onSome: ({ method, text, context }): Result.Result<WorldEvent, typeof event> =>
          Result.succeed({ _tag: "ConsoleMessage", method, text, ...(context === undefined ? {} : { context }) })
      })
    }
    return bindings.includes(event.name)
      ? Result.succeed<WorldEvent>({ _tag: "BindingCalled", name: event.name, payload: event.payload })
      : Result.fail(event)
  }

  // The two commands of `stop`, each waiting `wait` for its answer.
  const stopCommands = (wait: Duration.Input) =>
    [
      page.send("Emulation.setScriptExecutionDisabled", { value: true }, { timeout: wait }),
      page.send("Runtime.terminateExecution", {}, { timeout: wait })
    ] as const

  const world: IsolatedWorld = {
    frameId,
    evaluate,
    holdNode,
    callOn,
    // Scripts off first, so that no timer's code starts again once the code running is stopped.
    // Both at once, so that one the browser does not answer leaves the other sent; scripts off is sent first.
    stop: (timeout = stopTimeout, deadline?: number) => {
      if (deadline !== undefined) {
        // Both sent apart from the caller, each waiting `timeout` (50 ms for one of 0), and their answers waited for
        // only until the earlier of `timeout` and `deadline`, read once both sends have started, so that no time
        // spent sending them moves the end of the wait. They may still be queued for the browser when it ends.
        const own = Duration.toMillis(Duration.fromInputUnsafe(timeout)) > 0 ? timeout : stopTimeout
        const [disable, terminate] = stopCommands(own)
        return Effect.gen(function*() {
          const disabling = yield* Effect.forkDetach(Effect.exit(disable))
          const terminating = yield* Effect.forkDetach(Effect.exit(terminate))
          yield* Effect.yieldNow
          const now = yield* Clock.currentTimeMillis
          const leftMs = Math.min(Duration.toMillis(Duration.fromInputUnsafe(timeout)), deadline - now)
          if (!(leftMs > 0)) return
          // Waited for, not used: a stop with a deadline is for a page about to close, and its answers say nothing
          // the caller acts on.
          yield* Effect.all([Fiber.join(disabling), Fiber.join(terminating)], { concurrency: "unbounded" }).pipe(
            Effect.timeoutOption(Duration.millis(leftMs))
          )
        }).pipe(Effect.withSpan("IsolatedWorld.stop"))
      }
      if (Duration.toMillis(Duration.fromInputUnsafe(timeout)) <= 0) {
        // Sent apart from the caller, which goes on at once; the yield lets each command reach the browser first.
        const [disable, terminate] = stopCommands(stopTimeout)
        return Effect.forkDetach(Effect.ignore(disable)).pipe(
          Effect.andThen(Effect.forkDetach(Effect.ignore(terminate))),
          Effect.andThen(Effect.yieldNow),
          Effect.withSpan("IsolatedWorld.stop")
        )
      }
      const [disable, terminate] = stopCommands(timeout)
      return Effect.all([Effect.exit(disable), Effect.exit(terminate)], { concurrency: "unbounded" }).pipe(
        Effect.flatMap(([disabled, terminated]) => Exit.isFailure(disabled) ? disabled : terminated),
        Effect.asVoid,
        Effect.withSpan("IsolatedWorld.stop")
      )
    },
    listen: Effect.map(page.listen("Runtime.bindingCalled"), Stream.filterMap(toEvent))
  }
  return world
})
