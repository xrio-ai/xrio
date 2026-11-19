// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Option, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
import * as Page from "../src/Page.ts"
import { type Answer, makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"

const contextGone: Answer = { error: { code: -32000, message: "Cannot find context with specified id" } }

/** An answer of `Runtime.evaluate` or `Runtime.callFunctionOn` whose result is `object`. */
const remote = (object: object, exceptionDetails?: object): Answer => ({
  result: { result: object, ...(exceptionDetails === undefined ? {} : { exceptionDetails }) }
})

/** The JSON of `value`, as the caller's code returns it. */
const json = (value: unknown) => remote({ type: "string", value: JSON.stringify(value) })

/** What an exception's details hold when `exception` was thrown. */
const threw = (exception: object) => ({ exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception })

const paramsOf = (command: SentCommand): Record<string, unknown> =>
  typeof command.params === "object" && command.params !== null ? { ...command.params } : {}

/** Whether a command runs the caller's code rather than the world's own setup. */
const runsCallersCode = (command: SentCommand) =>
  command.method === "Runtime.callFunctionOn" && paramsOf(command)["awaitPromise"] === true

/**
 * How the fake browser answers. Each world it creates has the next context
 * number, and its global object the handle `G<number>`.
 */
interface Behavior {
  /** The answer to the check of a world's binding: by default, the world's global object. */
  readonly found?: (contextId: number) => Answer
  /** The answer to the world's console setup on `global`: by default, nothing thrown. */
  readonly routed?: (global: string) => Answer
  /** The answer to the caller's code run on `global`, or none: by default, the JSON of 42. */
  readonly ran?: (global: string) => Answer | undefined
}

/**
 * A page opened with `Page.open` on a fake browser that answers as
 * `behavior` says, its main frame `F1` attached as `S1`, and a world of it
 * prepared with `options`. `sent` holds every command from the first.
 */
const setUp = (behavior: Behavior = {}, options: IsolatedWorld.IsolatedWorldOptions = {}) =>
  Effect.gen(function*() {
    let contexts = 0
    const sent: Array<SentCommand> = []
    const browser = yield* makeFakeBrowser((command): Answer | undefined => {
      sent.push(command)
      const params = paramsOf(command)
      switch (command.method) {
        case "Target.createBrowserContext":
          return { result: { browserContextId: "C1" } }
        case "Target.createTarget":
          return { result: { targetId: "F1" } }
        case "Target.attachToTarget":
          return { result: { sessionId: "S1" } }
        case "Page.createIsolatedWorld":
          return { result: { executionContextId: ++contexts } }
        case "Runtime.evaluate": {
          const contextId = Number(params["contextId"])
          return behavior.found?.(contextId) ?? remote({ type: "object", objectId: `G${contextId}` })
        }
        case "Runtime.callFunctionOn": {
          if (!runsCallersCode(command)) {
            return behavior.routed?.(String(params["objectId"])) ?? remote({ type: "undefined" })
          }
          return behavior.ran === undefined ? json(42) : behavior.ran(String(params["objectId"]))
        }
        default:
          return { result: {} }
      }
    })
    const connection = yield* Connection.make(browser.transport)
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    const opened = sent.length
    const scope = yield* Scope.make()
    const world = yield* Scope.provide(IsolatedWorld.make(page, options), scope)
    return { browser, world, scope, sent, opened }
  })

/** What evaluating fails with when the caller's code throws `exception`. */
const failing = (exception: object) =>
  Effect.flatMap(
    setUp({ ran: () => remote({ type: "object" }, threw(exception)) }),
    ({ world }) => Effect.flip(world.evaluate("boom()"))
  )

/** The parameters of the first command of `method`. */
const firstOf = (sent: ReadonlyArray<SentCommand>, method: string) => {
  const command = sent.find((each) => each.method === method)
  return command === undefined ? {} : paramsOf(command)
}

/** The name the world gave its console binding, which it adds first. */
const consoleBindingOf = (sent: ReadonlyArray<SentCommand>) => String(firstOf(sent, "Runtime.addBinding")["name"])

/** The global object each run of the caller's code was sent to. */
const ranOn = (sent: ReadonlyArray<SentCommand>) =>
  sent.filter(runsCallersCode).map((command) => paramsOf(command)["objectId"])

/** The handle each `Runtime.callFunctionOn`, the world's setup included, was sent to. */
const calledOn = (sent: ReadonlyArray<SentCommand>) =>
  sent.filter((command) => command.method === "Runtime.callFunctionOn").map((command) => paramsOf(command)["objectId"])

/** How many times the world was created. */
const creations = (sent: ReadonlyArray<SentCommand>) =>
  sent.filter((command) => command.method === "Page.createIsolatedWorld").length

describe("IsolatedWorld", () => {
  it.effect("creates the world when code first runs, reaches it by its global object and never enables Runtime", () =>
    Effect.gen(function*() {
      const { world, sent, opened } = yield* setUp({}, { bindings: ["report"] })
      assert.strictEqual(sent.length, opened)
      assert.deepStrictEqual(yield* world.evaluate("6 * 7"), Option.some(42))
      // Only the world's own binding comes between its creation and the check; the caller's come after.
      assert.deepStrictEqual(sent.slice(opened).map((command) => command.method), [
        "Page.createIsolatedWorld",
        "Runtime.addBinding",
        "Runtime.evaluate",
        "Runtime.callFunctionOn",
        "Runtime.addBinding",
        "Runtime.callFunctionOn"
      ])
      const [created, consoleBinding, found, routed, report, ran] = sent.slice(opened).map(paramsOf)
      const worldName = created?.["worldName"]
      assert.deepStrictEqual(created, { frameId: "F1", worldName })
      // Bindings by the world's name reach no other world, in whichever process.
      assert.deepStrictEqual(consoleBinding, { name: consoleBindingOf(sent), executionContextName: worldName })
      assert.deepStrictEqual(report, { name: "report", executionContextName: worldName })
      // Only the check of the world's own binding names the context by number, under the side-effect check.
      assert.deepStrictEqual(found, {
        expression: `typeof ${consoleBindingOf(sent)} === "function" ? this : void 0`,
        contextId: 1,
        objectGroup: worldName,
        throwOnSideEffect: true,
        silent: true
      })
      assert.strictEqual(routed?.["objectId"], "G1")
      assert.strictEqual(ran?.["objectId"], "G1")
      assert.notProperty(ran, "executionContextId")
      assert.include(String(ran?.["functionDeclaration"]), "\n6 * 7\n")
      // Opening the page included.
      assert.isFalse(sent.some((command) => command.method === "Runtime.enable"))
    }))

  it.effect("keeps the world, then runs the code once more, with its bindings, once the browser says it is gone", () =>
    Effect.gen(function*() {
      // After a navigation, the first world's context is gone.
      let navigated = false
      const { world, sent } = yield* setUp(
        { ran: (global) => navigated && global === "G1" ? contextGone : json("again") },
        { bindings: ["report"] }
      )
      yield* world.evaluate("1")
      yield* world.evaluate("1")
      assert.strictEqual(creations(sent), 1)
      navigated = true
      assert.deepStrictEqual(yield* world.evaluate("1"), Option.some("again"))
      assert.strictEqual(creations(sent), 2)
      assert.strictEqual(sent.filter((command) => command.method === "Runtime.addBinding").length, 4)
      assert.deepStrictEqual(ranOn(sent), ["G1", "G1", "G1", "G2"])
    }))

  it.effect("takes the world only from a context that has its binding", () =>
    Effect.gen(function*() {
      // The first context number names another context by the time it is used, as after a navigation to another site.
      const { world, sent } = yield* setUp({
        found: (contextId) =>
          contextId === 1 ? remote({ type: "undefined" }) : remote({ type: "object", objectId: `G${contextId}` })
      })
      yield* world.evaluate("1")
      assert.strictEqual(creations(sent), 2)
      // Nothing but the check ran in the first context.
      assert.deepStrictEqual(calledOn(sent), ["G2", "G2"])
    }))

  it.effect("never takes the handle of what a check threw for a world", () =>
    Effect.gen(function*() {
      // As when the side-effect check stops the check in a context with a getter of that name.
      const error = { type: "object", subtype: "error", objectId: "thrown", description: "EvalError: side effect" }
      const { world, sent } = yield* setUp({
        found: (contextId) =>
          contextId === 1 ? remote(error, threw(error)) : remote({ type: "object", objectId: `G${contextId}` })
      })
      yield* world.evaluate("1")
      assert.deepStrictEqual(calledOn(sent), ["G2", "G2"])
    }))

  it.effect("creates the world again when its console setup threw or found it gone", () =>
    Effect.gen(function*() {
      const error = { type: "object", subtype: "error", description: "TypeError: setup" }
      const { world, sent } = yield* setUp({
        routed: (global) =>
          global === "G1" ? remote(error, threw(error)) : global === "G2" ? contextGone : remote({ type: "undefined" })
      }, { bindings: ["report"] })
      yield* world.evaluate("1")
      assert.strictEqual(creations(sent), 3)
      assert.deepStrictEqual(ranOn(sent), ["G3"])
      // The caller's bindings come once the world is ready.
      assert.deepStrictEqual(
        sent.filter((command) => command.method === "Runtime.addBinding").map((command) => paramsOf(command)["name"]),
        [consoleBindingOf(sent), consoleBindingOf(sent), consoleBindingOf(sent), "report"]
      )
    }))

  it.effect("gives up when the world's setup fails three times", () =>
    Effect.gen(function*() {
      const error = { type: "object", subtype: "error", description: "TypeError: setup" }
      const { world, sent } = yield* setUp({ routed: () => remote(error, threw(error)) })
      assert.deepStrictEqual(
        yield* Effect.flip(world.evaluate("1")),
        new IsolatedWorld.WorldUnavailable({ frameId: "F1" })
      )
      assert.deepStrictEqual(ranOn(sent), [])
    }))

  it.effect("gives up when no context has the world's binding three times", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({ found: () => contextGone })
      const failure = yield* Effect.flip(world.evaluate("1"))
      assert.deepStrictEqual(failure, new IsolatedWorld.WorldUnavailable({ frameId: "F1" }))
      assert.strictEqual(creations(sent), 3)
      assert.deepStrictEqual(calledOn(sent), [])
    }))

  it.effect("fails with what the code threw, an error with its stack and any other value as it is", () =>
    Effect.gen(function*() {
      const messages = yield* Effect.forEach([
        { type: "object", subtype: "error", description: "TypeError: boom\n    at <anonymous>:3:7" },
        { type: "string", value: "no" },
        { type: "object", subtype: "null", value: null },
        { type: "object", value: { code: 7 } },
        { type: "bigint", unserializableValue: "10n" },
        { type: "undefined" }
      ], failing)
      assert.deepStrictEqual(
        messages.map((failure) => failure._tag === "EvaluationError" ? failure.message : failure._tag),
        ["TypeError: boom\n    at <anonymous>:3:7", "no", "null", "{\"code\":7}", "10n", "undefined"]
      )
    }))

  it.effect("returns None for a value without JSON, and fails for JSON it cannot read", () =>
    Effect.gen(function*() {
      const none = yield* setUp({ ran: () => remote({ type: "undefined" }) })
      assert.deepStrictEqual(yield* none.world.evaluate("undefined"), Option.none())
      const unreadable = yield* setUp({ ran: () => remote({ type: "string", value: "{" }) })
      assert.strictEqual((yield* Effect.flip(unreadable.world.evaluate("1")))._tag, "EvaluationError")
    }))

  it.effect("stops waiting for the value after its timeout", () =>
    Effect.gen(function*() {
      const { world } = yield* setUp({ ran: () => undefined })
      const waiting = yield* world.evaluate("new Promise(() => {})", { timeout: "5 seconds" }).pipe(
        Effect.flip,
        Effect.forkScoped
      )
      yield* TestClock.adjust("4 seconds")
      assert.isUndefined(waiting.pollUnsafe())
      yield* TestClock.adjust("1 second")
      const failure = yield* Fiber.join(waiting)
      assert.deepStrictEqual([failure._tag, failure._tag === "CdpTimeout" ? failure.timeoutMs : 0], [
        "CdpTimeout",
        5000
      ])
    }))

  it.effect("reports the world's console messages and its bindings' calls, in order, and nothing else", () =>
    Effect.gen(function*() {
      const { browser, world, sent } = yield* setUp({}, { bindings: ["report"] })
      yield* world.evaluate("1")
      const consoleBinding = consoleBindingOf(sent)
      const events = yield* world.listen
      const collected = yield* events.pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped)
      const called = (name: string, payload: string) =>
        browser.emit("Runtime.bindingCalled", { name, payload, executionContextId: 1 }, "S1")
      yield* called(consoleBinding, JSON.stringify({ method: "warn", text: "first" }))
      yield* called("report", "second")
      yield* called("other", "a binding of another world")
      yield* called(consoleBinding, JSON.stringify({ method: "shout", text: "not a method" }))
      yield* called(consoleBinding, "not JSON")
      yield* called(consoleBinding, JSON.stringify({ method: "table", text: "third", context: "named" }))
      assert.deepStrictEqual(yield* Fiber.join(collected), [
        { _tag: "ConsoleMessage", method: "warn", text: "first" },
        { _tag: "BindingCalled", name: "report", payload: "second" },
        { _tag: "ConsoleMessage", method: "table", text: "third", context: "named" }
      ])
    }))

  it.effect("removes its bindings and releases its objects when its scope closes", () =>
    Effect.gen(function*() {
      const { world, scope, sent } = yield* setUp({}, { bindings: ["report"] })
      yield* world.evaluate("1")
      const consoleBinding = consoleBindingOf(sent)
      const worldName = firstOf(sent, "Page.createIsolatedWorld")["worldName"]
      const before = sent.length
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(sent.slice(before).map((command) => [command.method, paramsOf(command)]), [
        ["Runtime.removeBinding", { name: consoleBinding }],
        ["Runtime.removeBinding", { name: "report" }],
        ["Runtime.releaseObjectGroup", { objectGroup: worldName }]
      ])
    }))
})
