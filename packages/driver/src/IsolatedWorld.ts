// SPDX-License-Identifier: AGPL-3.0-only
import { type Duration, Effect, Option, Ref, Result, Schema, type Scope, Semaphore, Stream } from "effect"
import { randomBytes } from "node:crypto"
import type { EventParams } from "./Connection.ts"
import type { CdpError } from "./Errors.ts"
import type { Page as PageDomain, Runtime } from "./generated/protocol.ts"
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
   * the value has none, as with `undefined` or a function. Inside, `this` is
   * the world's global object. For statements, wrap them in an async
   * function and call it.
   *
   * Fails with `EvaluationError` when the expression throws, its promise
   * rejects or its value cannot become JSON, as with a cycle; with
   * `WorldUnavailable` when the frame went to another document during each
   * of three attempts to create the world; with `CdpTimeout` when the value
   * takes longer than `timeout`, though the code goes on running in the
   * world; and with another `CdpError` when the browser refuses a command,
   * as for a frame that has gone or is in another renderer process.
   */
  readonly evaluate: (
    expression: string,
    options?: EvaluateOptions
  ) => Effect.Effect<Option.Option<Schema.Json>, EvaluationError | WorldUnavailable | CdpError>
  /**
   * Subscribes to the calls of the world's bindings and to its console
   * messages, delivered in the order they were made. As with a channel's
   * `listen`, subscribe before evaluating the code that makes them; the
   * stream ends when the subscription's scope closes or the connection ends.
   */
  readonly listen: Effect.Effect<Stream.Stream<WorldEvent>, never, Scope.Scope>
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
}

/** How to evaluate an expression. */
export interface EvaluateOptions {
  /** How long to wait for the value. Defaults to the connection's 30 seconds. */
  readonly timeout?: Duration.Input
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

/** The expression threw, its promise rejected, or its value could not become JSON. */
export class EvaluationError extends Schema.TaggedError<EvaluationError>()("EvaluationError", {
  /** What was thrown: an error with its stack, and any other value as text or JSON. */
  message: Schema.String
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

/** The command's answer, or `None` when the context it names is gone. */
const noneIfGone = <A, R>(command: Effect.Effect<A, CdpError, R>) =>
  command.pipe(Effect.asSome, Effect.catchIf(isContextGone, () => Effect.succeedNone))

// How many times to create the world before giving up, when the frame keeps
// going to other documents meanwhile.
const creationAttempts = 3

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
 * Evaluates `expression` and returns its value as JSON text, or `undefined`
 * when it has none. An object thrown that is not an error is thrown again as
 * its JSON, which the browser would otherwise describe only as `Object`.
 */
const asJson = (expression: string) =>
  `async function () {
  try {
    return JSON.stringify(await (
${expression}
    ))
  } catch (thrown) {
    if (typeof thrown !== "object" || thrown === null || thrown instanceof Error) throw thrown
    let json
    try {
      json = JSON.stringify(thrown)
    } catch {}
    throw json ?? String(thrown)
  }
}`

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
const decodeValue = Schema.decodeUnknownOption(Schema.UndefinedOr(Schema.fromJsonString(Schema.Json)))

/**
 * Prepares an isolated world in a frame of a page opened with `Page.open`.
 * Nothing is sent to the browser until code is first evaluated in it, which
 * creates it. Closing the scope removes its bindings, so their calls no
 * longer reach the driver.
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
  const globalHandle = yield* Ref.make(Option.none<Runtime.RemoteObjectId>())
  const creating = yield* Semaphore.make(1)

  yield* Effect.addFinalizer(() =>
    Effect.forEach(bindings, (name) => Effect.ignore(page.send("Runtime.removeBinding", { name })), {
      discard: true
    }).pipe(Effect.andThen(Effect.ignore(page.send("Runtime.releaseObjectGroup", { objectGroup: worldName }))))
  )

  /**
   * Creates the world in the frame's current document, or finds it there,
   * and returns the handle on its global object. Bindings added by the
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
   * after.
   */
  const create = Effect.fn("IsolatedWorld.create")(function*() {
    for (let attempt = 0; attempt < creationAttempts; attempt++) {
      const { executionContextId } = yield* page.send("Page.createIsolatedWorld", { frameId, worldName })
      yield* page.send("Runtime.addBinding", { name: consoleBinding, executionContextName: worldName })
      const found = yield* noneIfGone(page.send("Runtime.evaluate", {
        ...worldCheck(consoleBinding),
        contextId: executionContextId,
        objectGroup: worldName
      }))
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
      }))
      if (Option.isNone(routed) || routed.value.exceptionDetails !== undefined) continue
      for (const name of callersBindings) {
        yield* page.send("Runtime.addBinding", { name, executionContextName: worldName })
      }
      yield* Ref.set(globalHandle, global)
      return global.value
    }
    return yield* new WorldUnavailable({ frameId })
  })

  const ensure = creating.withPermits(1)(
    Effect.flatMap(Ref.get(globalHandle), Option.match({ onNone: create, onSome: Effect.succeed }))
  )

  const runOnGlobal = (global: Runtime.RemoteObjectId, expression: string, { timeout }: EvaluateOptions) =>
    page.send(
      "Runtime.callFunctionOn",
      {
        objectId: global,
        functionDeclaration: asJson(expression),
        awaitPromise: true,
        returnByValue: true,
        silent: true
      },
      timeout === undefined ? {} : { timeout }
    )

  const evaluate = Effect.fn("IsolatedWorld.evaluate")(function*(
    expression: string,
    evaluateOptions: EvaluateOptions = {}
  ) {
    const global = yield* ensure
    // Gone once the frame has gone to another document: the code never ran,
    // so it runs once more in the world created again.
    const answer = yield* runOnGlobal(global, expression, evaluateOptions).pipe(
      Effect.catchIf(
        isContextGone,
        () =>
          Ref.update(globalHandle, (handle) => Option.contains(handle, global) ? Option.none() : handle).pipe(
            Effect.andThen(ensure),
            Effect.flatMap((created) => runOnGlobal(created, expression, evaluateOptions))
          )
      )
    )
    if (answer.exceptionDetails !== undefined) {
      return yield* new EvaluationError({ message: thrown(answer.exceptionDetails) })
    }
    const value = decodeValue(answer.result.value)
    if (Option.isNone(value)) {
      return yield* new EvaluationError({ message: "The value's JSON could not be read" })
    }
    return Option.fromUndefinedOr(value.value)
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

  const world: IsolatedWorld = {
    frameId,
    evaluate,
    listen: Effect.map(page.listen("Runtime.bindingCalled"), Stream.filterMap(toEvent))
  }
  return world
})
