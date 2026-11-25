// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect, Exit, Fiber, Option, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import { CdpTimeout } from "../src/Errors.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
import * as Page from "../src/Page.ts"
import { type Answer, makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"
import { steppableWallClock } from "./SteppableClock.ts"

const contextGone: Answer = { error: { code: -32000, message: "Cannot find context with specified id" } }

/** An answer of `Runtime.evaluate` or `Runtime.callFunctionOn` whose result is `object`. */
const remote = (object: object, exceptionDetails?: object): Answer => ({
  result: { result: object, ...(exceptionDetails === undefined ? {} : { exceptionDetails }) }
})

/** An answer whose value comes by value. */
const valued = (value: unknown) => remote({ type: value === null ? "object" : typeof value, value })

/** The world's writer's answer for `value`: its JSON. */
const json = (value: unknown) => valued(JSON.stringify(value))

/** What an exception's details hold when `exception` was thrown. */
const threw = (exception: object) => ({ exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception })

const paramsOf = (command: SentCommand): Record<string, unknown> =>
  typeof command.params === "object" && command.params !== null ? { ...command.params } : {}

/** Whether a command runs the caller's code rather than the world's own setup. */
const runsCallersCode = (command: SentCommand) =>
  command.method === "Runtime.callFunctionOn" && paramsOf(command)["awaitPromise"] === true

/** Whether a command asks a world's runner, whose handles are `W<number>`, to describe what was thrown. */
const callsWriter = (command: SentCommand) =>
  command.method === "Runtime.callFunctionOn" && !runsCallersCode(command) &&
  String(paramsOf(command)["objectId"]).startsWith("W")

/** The arguments a command was called with. */
const argumentsOf = (command: SentCommand) => paramsOf(command)["arguments"]

/**
 * How the fake browser answers. Each world it creates has the next context
 * number, and its global object the handle `G<number>`.
 */
interface Behavior {
  /** The answer to the check of a world's binding, or none: by default, the world's global object. */
  readonly found?: (contextId: number) => Answer | undefined
  /** The answer to the world's console setup on `global`: by default, nothing thrown. */
  readonly routed?: (global: string) => Answer
  /**
   * The answer to the caller's code run through `runner`, which writes its
   * value in the same command, or none: by default, the JSON of 42.
   */
  readonly ran?: (runner: string) => Answer | undefined
  /** Commands the browser never answers. */
  readonly unanswered?: ReadonlySet<string>
  /** The answer of the world's runner to a description of what was thrown, or none: by default, `{}`. */
  readonly described?: Answer | undefined
  /** Told of each command as the browser receives it, before it answers. */
  readonly received?: (command: SentCommand) => void
  /** The answer to a node's resolving in a world's context: by default, the node's handle `N<context>`. */
  readonly resolved?: (contextId: number) => Answer
  /** The answer to `callOn`'s call on a world's global object, or none: by default, the value `"called"`. */
  readonly calledOnNode?: (global: string) => Answer | undefined
  /** The answer to a hold's check, asking nothing, of a world's global object: by default, found. */
  readonly checked?: (global: string) => Answer
}

/** The parameters of `callOn`'s call among `sent`, failing the test without one. */
const callOnNodeOf = (sent: ReadonlyArray<SentCommand>) => {
  const call = sent.find(callsOnNode)
  if (call === undefined) return assert.fail("no call on a node was sent")
  return paramsOf(call)
}

/** Whether a command is `callOn`'s call, on a world's global with a node as its first argument. */
const callsOnNode = (command: SentCommand) =>
  command.method === "Runtime.callFunctionOn" &&
  String(paramsOf(command)["functionDeclaration"]).includes(".apply(node")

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
      behavior.received?.(command)
      const params = paramsOf(command)
      if (behavior.unanswered?.has(command.method) === true) return undefined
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
          return behavior.found === undefined
            ? remote({ type: "object", objectId: `G${contextId}` })
            : behavior.found(contextId)
        }
        case "DOM.resolveNode": {
          const contextId = Number(params["executionContextId"])
          return behavior.resolved?.(contextId) ??
            { result: { object: { type: "object", subtype: "node", objectId: `N${contextId}` } } }
        }
        case "Runtime.callFunctionOn": {
          const objectId = String(params["objectId"])
          if (callsOnNode(command)) {
            return behavior.calledOnNode === undefined ? valued("called") : behavior.calledOnNode(objectId)
          }
          if (runsCallersCode(command)) return behavior.ran === undefined ? json(42) : behavior.ran(objectId)
          if (params["functionDeclaration"] === "function () {}") {
            return behavior.checked?.(objectId) ?? remote({ type: "undefined" })
          }
          if (callsWriter(command)) return "described" in behavior ? behavior.described : valued("{}")
          // The world's own setup on its global object: its console, then its writer.
          if (String(params["functionDeclaration"]).includes("asText")) {
            return remote({ type: "function", objectId: objectId.replace("G", "W") })
          }
          return behavior.routed?.(objectId) ?? remote({ type: "undefined" })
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

/** JSON of arrays `depth` deep, one within another. */
const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth)

/** The parameters of the first command of `method`. */
const firstOf = (sent: ReadonlyArray<SentCommand>, method: string) => {
  const command = sent.find((each) => each.method === method)
  return command === undefined ? {} : paramsOf(command)
}

/** The name the world gave its console binding, which it adds first. */
const consoleBindingOf = (sent: ReadonlyArray<SentCommand>) => String(firstOf(sent, "Runtime.addBinding")["name"])

/** The world's own setup: what creates it, and its writer's calls. */
const isSetUp = (command: SentCommand) => !runsCallersCode(command) && !callsWriter(command)

/** The global object each run of the caller's code was sent to. */
const ranOn = (sent: ReadonlyArray<SentCommand>) =>
  sent.filter(runsCallersCode).map((command) => paramsOf(command)["objectId"])

/** The handle each `Runtime.callFunctionOn`, the world's setup included, was sent to. */
const calledOn = (sent: ReadonlyArray<SentCommand>) =>
  sent.filter((command) => command.method === "Runtime.callFunctionOn").map((command) => paramsOf(command)["objectId"])

/** How many times the world was created. */
const creations = (sent: ReadonlyArray<SentCommand>) =>
  sent.filter((command) => command.method === "Page.createIsolatedWorld").length

/**
 * A failure's tag and, for a `CdpTimeout`, its fields, which an assertion of
 * deep equality on the error itself, by its name and message alone, would not
 * compare.
 */
const timeoutOf = (failure: { readonly _tag: string }) =>
  failure instanceof CdpTimeout
    ? { _tag: failure._tag, method: failure.method, timeoutMs: failure.timeoutMs, sent: failure.sent }
    : { _tag: failure._tag }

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
        "Runtime.callFunctionOn",
        "Runtime.addBinding",
        "Runtime.callFunctionOn"
      ])
      const [created, consoleBinding, found, routed, madeWriter, report, ran] = sent.slice(opened).map(paramsOf)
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
      // The runner is made before any code of the caller's runs, and kept apart from the world's globals.
      assert.deepStrictEqual([madeWriter?.["objectId"], madeWriter?.["objectGroup"]], ["G1", worldName])
      // The code runs through the runner, as a function of its own, with nothing of the driver's in its
      // scope; it starts the first line, so that its lines keep their numbers, and the limit comes after it.
      assert.strictEqual(ran?.["objectId"], "W1")
      assert.notProperty(ran, "executionContextId")
      assert.notProperty(ran, "arguments")
      assert.deepStrictEqual(String(ran?.["functionDeclaration"]).split("\n"), [
        "function () { return this(function () { return (6 * 7",
        `) }, ${Number.MAX_SAFE_INTEGER}) }`
      ])
      assert.deepStrictEqual([ran?.["returnByValue"], ran?.["objectGroup"]], [true, worldName])
      // Opening the page included.
      assert.isFalse(sent.some((command) => command.method === "Runtime.enable"))
    }))

  it.effect("tells that the code never ran each time the browser answers so, the second run's refusal included", () =>
    Effect.gen(function*() {
      // Every run finds its world gone, as for a frame that keeps going to other documents.
      const { world } = yield* setUp({ ran: () => contextGone })
      const told: Array<boolean> = []
      const failure = yield* Effect.flip(world.evaluate("1", { onRunning: (running) => told.push(running) }))
      assert.strictEqual(failure._tag, "CdpProtocolError")
      assert.deepStrictEqual(told, [true, false, true, false])
    }))

  it.effect("sends no code when telling onRunning takes the evaluation past its deadline, and tells that it never ran", () =>
    Effect.gen(function*() {
      // A wall clock the callback moves, as a callback that takes its time would: the evaluation's deadline is read
      // from it, and only the callback moves it.
      const { clock, step } = yield* steppableWallClock
      const { world, sent } = yield* setUp()
      yield* world.evaluate("0")
      const told: Array<boolean> = []
      const before = sent.length
      const failure = yield* Effect.flip(world.evaluate("1", {
        timeout: "20 millis",
        onRunning: (running) => {
          told.push(running)
          // Four times the evaluation's whole time.
          if (running) step(80)
        }
      })).pipe(Effect.provideService(Clock.Clock, clock))
      assert.deepStrictEqual(timeoutOf(failure), {
        _tag: "CdpTimeout",
        method: "Runtime.callFunctionOn",
        timeoutMs: 20,
        sent: false
      })
      assert.deepStrictEqual(told, [true, false])
      assert.deepStrictEqual(sent.slice(before).filter(runsCallersCode), [])
    }))

  it.effect("tells that the code never ran when the connection, past the deadline, did not send it", () =>
    Effect.gen(function*() {
      // The deadline passes between the world's last read of the time and the connection's, as a slow write would.
      const { clock, step } = yield* steppableWallClock
      const { world, sent } = yield* setUp()
      yield* world.evaluate("0")
      const told: Array<boolean> = []
      const before = sent.length
      // After onRunning is told, the world reads the time once more, then the connection: that read finds it past.
      let readsSinceTold: number | undefined
      const late: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.sync(() => {
          if (readsSinceTold !== undefined && ++readsSinceTold === 2) step(80)
          return clock.currentTimeMillisUnsafe()
        }),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration)
      }
      const failure = yield* Effect.flip(world.evaluate("1", {
        timeout: "20 millis",
        onRunning: (running) => {
          told.push(running)
          if (running) readsSinceTold = 0
        }
      })).pipe(Effect.provideService(Clock.Clock, late))
      assert.deepStrictEqual(
        [failure._tag, failure._tag === "CdpTimeout" ? failure.sent : undefined],
        ["CdpTimeout", false]
      )
      assert.deepStrictEqual(told, [true, false])
      assert.deepStrictEqual(sent.slice(before).filter(runsCallersCode), [])
    }))

  it.effect("keeps the world, then runs the code once more, with its bindings, once the browser says it is gone", () =>
    Effect.gen(function*() {
      // After a navigation, the first world's context is gone.
      let navigated = false
      const { world, sent } = yield* setUp(
        { ran: (runner) => navigated && runner === "W1" ? contextGone : json("again") },
        { bindings: ["report"] }
      )
      yield* world.evaluate("1")
      yield* world.evaluate("1")
      assert.strictEqual(creations(sent), 1)
      navigated = true
      // Told the code may run as it is sent, that it never ran when the world is found gone, and then again.
      const told: Array<boolean> = []
      const onRunning = (running: boolean) => {
        told.push(running)
      }
      assert.deepStrictEqual(yield* world.evaluate("1", { onRunning }), Option.some("again"))
      assert.deepStrictEqual(told, [true, false, true])
      assert.strictEqual(creations(sent), 2)
      assert.strictEqual(sent.filter((command) => command.method === "Runtime.addBinding").length, 4)
      assert.deepStrictEqual(ranOn(sent), ["W1", "W1", "W1", "W2"])
    }))

  it.effect("holds a node in a group of its own, calls on it through the world's global, and lets go of the group", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp()
      const value = yield* Effect.scoped(Effect.gen(function*() {
        const held = yield* world.holdNode(5)
        return yield* world.callOn(held, "function (a) { return a }", [7])
      }))
      assert.deepStrictEqual(value, Option.some("called"))
      const resolve = firstOf(sent, "DOM.resolveNode")
      assert.deepStrictEqual([resolve["nodeId"], resolve["executionContextId"]], [5, 1])
      const call = callOnNodeOf(sent)
      // On the world's own global, so that the browser refuses a node of any other world.
      assert.strictEqual(call["objectId"], "G1")
      assert.deepStrictEqual(call["arguments"], [{ objectId: "N1" }, { value: 7 }])
      // Its value once a promise it returns has settled, as the scroll's read of its element needs.
      assert.strictEqual(call["awaitPromise"], true)
      // Whatever it returns or throws held in the node's own group, released with it as the holding scope closes.
      assert.strictEqual(call["objectGroup"], resolve["objectGroup"])
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))
      assert.strictEqual(firstOf(sent, "Runtime.releaseObjectGroup")["objectGroup"], resolve["objectGroup"])
    }))

  it.effect("makes the world again for a hold whose world's context has gone, and asks for the node there", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({
        resolved: (contextId) =>
          contextId === 1 ? contextGone : { result: { object: { type: "object", objectId: `N${contextId}` } } }
      })
      yield* world.evaluate("1")
      // The world's context went with an earlier document; the node the id names is the current document's.
      const value = yield* Effect.scoped(Effect.gen(function*() {
        return yield* world.callOn(yield* world.holdNode(5), "function () { return 1 }", [])
      }))
      assert.deepStrictEqual(value, Option.some("called"))
      assert.deepStrictEqual(
        sent.filter((command) => command.method === "DOM.resolveNode").map((command) =>
          paramsOf(command)["executionContextId"]
        ),
        [1, 2]
      )
      assert.strictEqual(creations(sent), 2)
      assert.strictEqual(callOnNodeOf(sent)["objectId"], "G2")
    }))

  it.effect("fails a hold whose world's context has gone again, and makes the world again for the next", () =>
    Effect.gen(function*() {
      const gone = { now: true }
      const { world, sent } = yield* setUp({
        resolved: (contextId) =>
          gone.now ? contextGone : { result: { object: { type: "object", objectId: `N${contextId}` } } }
      })
      yield* world.evaluate("1")
      const first = yield* Effect.flip(Effect.scoped(world.holdNode(5)))
      assert.strictEqual(first._tag, "DocumentLeft")
      assert.strictEqual(sent.filter((command) => command.method === "DOM.resolveNode").length, 2)
      // The next hold, once the document has settled, makes the world again there.
      gone.now = false
      const value = yield* Effect.scoped(Effect.gen(function*() {
        return yield* world.callOn(yield* world.holdNode(6), "function () { return 1 }", [])
      }))
      assert.deepStrictEqual(value, Option.some("called"))
      assert.strictEqual(creations(sent), 3)
      assert.strictEqual(callOnNodeOf(sent)["objectId"], "G3")
    }))

  it.effect("makes the world again when the browser refuses the node and the world's global is gone, as a kept document's context", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({
        resolved: (contextId) =>
          contextId === 1
            ? { error: { code: -32000, message: "Node with given id does not belong to the document" } }
            : { result: { object: { type: "object", objectId: `N${contextId}` } } },
        checked: (global) => global === "G1" ? contextGone : remote({ type: "undefined" })
      })
      yield* world.evaluate("1")
      const value = yield* Effect.scoped(Effect.gen(function*() {
        return yield* world.callOn(yield* world.holdNode(5), "function () { return 1 }", [])
      }))
      assert.deepStrictEqual(value, Option.some("called"))
      assert.strictEqual(creations(sent), 2)
      assert.strictEqual(callOnNodeOf(sent)["objectId"], "G2")
    }))

  it.effect("fails a hold whose node the browser refuses twice with both worlds' contexts gone, and lets the second go", () =>
    Effect.gen(function*() {
      const kept = { now: true }
      const { world, sent } = yield* setUp({
        resolved: (contextId) =>
          kept.now
            ? { error: { code: -32000, message: "No node with given id found" } }
            : { result: { object: { type: "object", objectId: `N${contextId}` } } },
        checked: () => kept.now ? contextGone : remote({ type: "undefined" })
      })
      yield* world.evaluate("1")
      // Each world's context of a document the browser kept, as after two navigations in a row.
      const first = yield* Effect.flip(Effect.scoped(world.holdNode(5)))
      assert.strictEqual(first._tag, "DocumentLeft")
      assert.strictEqual(creations(sent), 2)
      // The second world is let go of too, so that the next hold makes a third, and not the stale second, again.
      kept.now = false
      const value = yield* Effect.scoped(Effect.gen(function*() {
        return yield* world.callOn(yield* world.holdNode(6), "function () { return 1 }", [])
      }))
      assert.deepStrictEqual(value, Option.some("called"))
      assert.strictEqual(creations(sent), 3)
      assert.strictEqual(callOnNodeOf(sent)["objectId"], "G3")
    }))

  it.effect("fails a hold, and lets each world go, when the page leaves its document as the world's global is checked", () =>
    Effect.gen(function*() {
      const leaving = { now: true }
      const { world, sent } = yield* setUp({
        resolved: (contextId) =>
          leaving.now
            ? { error: { code: -32000, message: "No node with given id found" } }
            : { result: { object: { type: "object", objectId: `N${contextId}` } } },
        // The first world's context found gone; the second's check answered as the page goes to another document.
        checked: (global) =>
          !leaving.now
            ? remote({ type: "undefined" })
            : global === "G1"
            ? contextGone
            : { error: { code: -32000, message: "Inspected target navigated or closed" } }
      })
      yield* world.evaluate("1")
      const first = yield* Effect.flip(Effect.scoped(world.holdNode(5)))
      assert.strictEqual(first._tag, "DocumentLeft")
      assert.strictEqual(creations(sent), 2)
      // The second world let go of too: the next hold makes a third.
      leaving.now = false
      yield* Effect.scoped(world.holdNode(6))
      assert.strictEqual(creations(sent), 3)
    }))

  it.effect("fails a hold, and lets its world go, when the page leaves its document as the first world's global is checked", () =>
    Effect.gen(function*() {
      const leaving = { now: true }
      const { world, sent } = yield* setUp({
        resolved: (contextId) =>
          leaving.now
            ? { error: { code: -32000, message: "No node with given id found" } }
            : { result: { object: { type: "object", objectId: `N${contextId}` } } },
        checked: () =>
          leaving.now
            ? { error: { code: -32000, message: "Inspected target navigated or closed" } }
            : remote({ type: "undefined" })
      })
      yield* world.evaluate("1")
      const first = yield* Effect.flip(Effect.scoped(world.holdNode(5)))
      assert.strictEqual(first._tag, "DocumentLeft")
      // No world made again during the hold, and the first let go of: the next hold makes a second.
      assert.strictEqual(creations(sent), 1)
      leaving.now = false
      yield* Effect.scoped(world.holdNode(6))
      assert.strictEqual(creations(sent), 2)
    }))

  it.effect("keeps the browser's refusal of a node while the world's global is found, as for a node that has gone", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({
        resolved: () => ({ error: { code: -32000, message: "No node with given id found" } })
      })
      yield* world.evaluate("1")
      const failure = yield* Effect.flip(Effect.scoped(world.holdNode(5)))
      assert.deepStrictEqual(
        [failure._tag, "message" in failure ? failure.message : ""],
        ["CdpProtocolError", "No node with given id found"]
      )
      assert.strictEqual(sent.filter((command) => command.method === "DOM.resolveNode").length, 1)
      assert.strictEqual(creations(sent), 1)
    }))

  it.effect("lets go of a world whose context a call found gone, so that the next hold makes it again", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({
        calledOnNode: (global) => global === "G1" ? contextGone : valued("again")
      })
      const first = yield* Effect.flip(Effect.scoped(Effect.gen(function*() {
        return yield* world.callOn(yield* world.holdNode(5), "function () { return 1 }", [])
      })))
      assert.strictEqual(first._tag, "DocumentLeft")
      // The next click's hold, in the document now, makes the world again and calls through its global.
      const value = yield* Effect.scoped(Effect.gen(function*() {
        return yield* world.callOn(yield* world.holdNode(6), "function () { return 1 }", [])
      }))
      assert.deepStrictEqual(value, Option.some("again"))
      assert.strictEqual(creations(sent), 2)
    }))

  it.effect("reports a refusal that came past the call's time as its timeout", () =>
    Effect.gen(function*() {
      const turned = yield* Clock.Clock
      const late: Clock.Clock = {
        currentTimeMillisUnsafe: () => turned.currentTimeMillisUnsafe(),
        currentTimeMillis: turned.currentTimeMillis,
        currentTimeNanosUnsafe: () => turned.currentTimeNanosUnsafe(),
        currentTimeNanos: turned.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => turned.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: turned.monotonicTimeNanos,
        sleep: () => Effect.never
      }
      const sentCall: { command?: SentCommand } = {}
      const { world, browser } = yield* setUp({
        received: (command) => {
          if (callsOnNode(command)) sentCall.command = command
        },
        calledOnNode: () => undefined
      })
      const calling = yield* Effect.forkChild(Effect.scoped(Effect.gen(function*() {
        const held = yield* world.holdNode(5)
        return yield* world.callOn(held, "function () { return 1 }", [], { timeout: "10 millis" }).pipe(
          Effect.provideService(Clock.Clock, late)
        )
      })))
      while (sentCall.command === undefined) yield* Effect.yieldNow
      const call = sentCall.command
      // The browser's refusal, as for a context gone, comes at 11 ms, the call's timer still asleep.
      yield* TestClock.adjust("11 millis")
      yield* browser.reply({
        id: call.id,
        error: { code: -32000, message: "Cannot find context with specified id" },
        sessionId: "S1"
      })
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))
      const ended = calling.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isFailure(ended), String(ended))
      if (ended !== undefined && Exit.isFailure(ended)) {
        assert.include(String(ended.cause), "CdpTimeout")
      }
    }))

  it.effect("lets go of the node's group when the hold is cut short while the node is resolved", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({ unanswered: new Set(["DOM.resolveNode"]) })
      const holding = yield* Effect.forkChild(Effect.scoped(world.holdNode(5)))
      while (!sent.some((command) => command.method === "DOM.resolveNode")) yield* Effect.yieldNow
      yield* Fiber.interrupt(holding)
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))
      assert.strictEqual(
        firstOf(sent, "Runtime.releaseObjectGroup")["objectGroup"],
        firstOf(sent, "DOM.resolveNode")["objectGroup"]
      )
    }))

  it.effect("holds as long as told to, the world's making included, past the connection's own 30 seconds", () =>
    Effect.gen(function*() {
      // Each in a world of its own, so that neither waits on the other's making.
      const endless = yield* setUp({ unanswered: new Set(["Page.createIsolatedWorld"]) })
      const minute = yield* setUp({ unanswered: new Set(["Page.createIsolatedWorld"]) })
      const holdingEndlessly = yield* Effect.forkChild(
        Effect.scoped(endless.world.holdNode(5, { timeout: Duration.infinity }))
      )
      const holdingAMinute = yield* Effect.forkChild(Effect.scoped(minute.world.holdNode(5, { timeout: "60 seconds" })))
      yield* TestClock.adjust("31 seconds")
      assert.isUndefined(holdingEndlessly.pollUnsafe())
      assert.isUndefined(holdingAMinute.pollUnsafe())
      yield* TestClock.adjust("30 seconds")
      const ended = holdingAMinute.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isFailure(ended), String(ended))
      assert.isUndefined(holdingEndlessly.pollUnsafe())
    }))

  it.effect("takes no answer that comes past a call's timeout, however late its timer, and sends none past it", () =>
    Effect.gen(function*() {
      // The test's clock, but for its timers, which never wake, as a timer the scheduler is late with.
      const turned = yield* Clock.Clock
      const late: Clock.Clock = {
        currentTimeMillisUnsafe: () => turned.currentTimeMillisUnsafe(),
        currentTimeMillis: turned.currentTimeMillis,
        currentTimeNanosUnsafe: () => turned.currentTimeNanosUnsafe(),
        currentTimeNanos: turned.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => turned.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: turned.monotonicTimeNanos,
        sleep: () => Effect.never
      }
      const sentCall: { command?: SentCommand } = {}
      const { world, browser } = yield* setUp({
        received: (command) => {
          if (callsOnNode(command)) sentCall.command = command
        },
        calledOnNode: () => undefined
      })
      const answered = yield* Effect.forkChild(Effect.scoped(Effect.gen(function*() {
        const held = yield* world.holdNode(5)
        return yield* world.callOn(held, "function () { return 1 }", [], { timeout: "10 millis" }).pipe(
          Effect.provideService(Clock.Clock, late)
        )
      })))
      while (sentCall.command === undefined) yield* Effect.yieldNow
      const call = sentCall.command
      // The answer comes at 11 ms, the call's timer still asleep.
      yield* TestClock.adjust("11 millis")
      yield* browser.reply({ id: call.id, result: { result: { type: "string", value: "late" } }, sessionId: "S1" })
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))
      const ended = answered.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isFailure(ended), String(ended))
      // With no time at all, the call sends nothing.
      const { world: none, sent } = yield* setUp()
      const failed = yield* Effect.flip(Effect.scoped(Effect.gen(function*() {
        return yield* none.callOn(yield* none.holdNode(5), "function () { return 1 }", [], { timeout: 0 })
      })))
      assert.strictEqual(failed._tag, "CdpTimeout")
      assert.isFalse(sent.some(callsOnNode))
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
      assert.deepStrictEqual(calledOn(sent), ["G2", "G2", "W2"])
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
      assert.deepStrictEqual(calledOn(sent), ["G2", "G2", "W2"])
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
      assert.deepStrictEqual(ranOn(sent), ["W3"])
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

  it.effect("fails with what the code threw, an error with its stack and any other value as it is, apart from its message", () =>
    Effect.gen(function*() {
      const failures = yield* Effect.forEach([
        { type: "object", subtype: "error", description: "TypeError: boom\n    at <anonymous>:3:7" },
        { type: "string", value: "no" },
        { type: "object", subtype: "null", value: null },
        { type: "object", value: { code: 7 } },
        { type: "bigint", unserializableValue: "10n" },
        { type: "undefined" }
      ], failing)
      assert.deepStrictEqual(
        failures.map((failure) => failure._tag === "EvaluationError" ? [failure.kind, failure.thrown] : failure._tag),
        [
          ["threw", "TypeError: boom\n    at <anonymous>:3:7"],
          ["threw", "no"],
          ["threw", "null"],
          ["threw", "{\"code\":7}"],
          ["threw", "10n"],
          ["threw", "undefined"]
        ]
      )
      // What was thrown can hold anything of the page's, and traces record messages.
      for (const failure of failures) {
        assert.strictEqual(failure.message, "The expression threw, or its promise rejected")
      }
    }))

  it.effect("describes an object thrown that is no error with the world's writer", () =>
    Effect.gen(function*() {
      const thrownObject = { type: "object", className: "Object", description: "Object", objectId: "T1" }
      const { world, sent } = yield* setUp({
        ran: () => remote(thrownObject, threw(thrownObject)),
        described: valued("{\"code\":7}")
      })
      const failure = yield* Effect.flip(world.evaluate("boom()"))
      assert.deepStrictEqual(
        failure._tag === "EvaluationError" ? [failure.kind, failure.thrown] : failure._tag,
        ["threw", "{\"code\":7}"]
      )
      assert.deepStrictEqual(sent.filter(callsWriter).map(argumentsOf), [[{ objectId: "T1" }]])
    }))

  it.effect("asks the runner for its description within the evaluation's deadline", () =>
    Effect.gen(function*() {
      const thrownObject = { type: "object", className: "Object", description: "Object", objectId: "T1" }
      const { world, sent } = yield* setUp({
        ran: () => remote(thrownObject, threw(thrownObject)),
        described: valued("{\"code\":7}")
      })
      const deadline = (yield* Clock.currentTimeMillis) + 300
      yield* Effect.flip(world.evaluate("boom()", { timeout: "300 millis" }))
      // The deadline goes with the command, so that the connection and the pipe drop it once it has passed, past
      // the timeout's own wait.
      assert.deepStrictEqual(sent.filter(callsWriter).map((command) => command.deadline), [deadline])
    }))

  it.effect("falls back to the browser's description of what was thrown when the runner's does not come", () =>
    Effect.gen(function*() {
      // As for an object whose toJSON never ends: the runner's description never comes.
      const thrownObject = { type: "object", className: "Object", description: "Object", objectId: "T1" }
      const { world } = yield* setUp({ ran: () => remote(thrownObject, threw(thrownObject)), described: undefined })
      const evaluating = yield* world.evaluate("boom()", { timeout: "60 seconds" }).pipe(Effect.flip, Effect.forkScoped)
      yield* TestClock.adjust("500 millis")
      const failure = yield* Fiber.join(evaluating)
      assert.deepStrictEqual(
        failure._tag === "EvaluationError" ? [failure.kind, failure.thrown] : failure._tag,
        ["threw", "Object"]
      )
    }))

  it.effect("keeps the browser's description of what was thrown when the evaluation's time leaves none for the runner's", () =>
    Effect.gen(function*() {
      const thrownObject = { type: "object", className: "Object", description: "Object", objectId: "T1" }
      const { world } = yield* setUp({ ran: () => remote(thrownObject, threw(thrownObject)), described: undefined })
      // The runner's description waits only what is left of the evaluation's 300 ms, not its own 500.
      const evaluating = yield* world.evaluate("boom()", { timeout: "300 millis" }).pipe(Effect.flip, Effect.forkScoped)
      yield* TestClock.adjust("300 millis")
      const failure = yield* Fiber.join(evaluating)
      assert.deepStrictEqual(
        failure._tag === "EvaluationError" ? [failure.kind, failure.thrown] : failure._tag,
        ["threw", "Object"]
      )
    }))

  it.effect("fails with notJson for a value the writer cannot write, or nested too deep, or JSON it cannot read", () =>
    Effect.gen(function*() {
      const outcomes = yield* Effect.forEach(
        [
          valued("!TypeError: Converting circular structure to JSON"),
          valued(nested(IsolatedWorld.maxValueDepth + 1)),
          // Brackets in a string nest nothing.
          valued(`["${"[".repeat(2_000)}"]`),
          valued(nested(IsolatedWorld.maxValueDepth)),
          valued("{")
        ],
        (written) => Effect.flatMap(setUp({ ran: () => written }), ({ world }) => Effect.result(world.evaluate("1")))
      )
      assert.deepStrictEqual(
        outcomes.map((outcome) =>
          outcome._tag === "Success"
            ? "written"
            : outcome.failure._tag === "EvaluationError"
            ? [outcome.failure.kind, outcome.failure.thrown]
            : outcome.failure._tag
        ),
        [
          ["notJson", "TypeError: Converting circular structure to JSON"],
          ["notJson", "The value is nested more than 1000 arrays and objects deep"],
          "written",
          "written",
          ["notJson", "The value's JSON could not be read"]
        ]
      )
    }))

  it.effect.prop(
    "refuses a value exactly when it nests more than maxValueDepth arrays and objects, whatever its strings hold",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 990, maximum: 1_010 })),
      Schema.NonEmptyArray(Schema.Union([Schema.Literal("array"), Schema.String])),
      Schema.Array(Schema.String).check(Schema.isMaxLength(4))
    ],
    ([depth, levels, strings]) =>
      Effect.gen(function*() {
        // Each level is an array, or an object whose key, like the strings inside, may hold quotes, backslashes and
        // brackets; the strings sit in an array one level further in, when there are any.
        let value: unknown = strings
        for (let level = 0; level < depth; level++) {
          const kind = levels[level % levels.length] ?? "array"
          value = kind === "array" ? [value] : { [kind]: value }
        }
        const deepest = depth + 1
        const { world } = yield* setUp({ ran: () => json(value) })
        const outcome = yield* Effect.result(world.evaluate("1"))
        assert.strictEqual(outcome._tag === "Success", deepest <= IsolatedWorld.maxValueDepth, String(deepest))
      })
  )

  it.effect("passes the limit to the runner as a whole number of bytes, and refuses what it refuses", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp({ ran: () => valued(null) })
      const refused = yield* Effect.flip(world.evaluate("1", { maxBytes: 0.5 }))
      assert.deepStrictEqual([refused._tag, refused._tag === "ValueTooLarge" ? refused.maxBytes : -1], [
        "ValueTooLarge",
        0
      ])
      assert.deepStrictEqual(
        sent.filter(runsCallersCode).map((command) => String(paramsOf(command)["functionDeclaration"]).split("\n")[1]),
        [") }, 0) }"]
      )
    }))

  it.effect("waits for the world's creation as long as the evaluation's timeout gives", () =>
    Effect.gen(function*() {
      // A page whose renderer holds the check, as a long task of its own does.
      const { world, sent } = yield* setUp({ found: () => undefined })
      const waiting = yield* world.evaluate("1", { timeout: "45 seconds" }).pipe(Effect.flip, Effect.forkScoped)
      yield* TestClock.adjust("44 seconds")
      assert.isUndefined(waiting.pollUnsafe())
      yield* TestClock.adjust("1 second")
      const failure = yield* Fiber.join(waiting)
      assert.deepStrictEqual(
        // The check's own command, or the creation it is part of, whichever the clock reaches first.
        [failure._tag, failure._tag === "CdpTimeout" ? failure.timeoutMs : 0],
        ["CdpTimeout", 45_000]
      )
      assert.isTrue(sent.every((command) => isSetUp(command)))
    }))

  it.effect("returns None for a value without JSON", () =>
    Effect.gen(function*() {
      const none = yield* setUp({ ran: () => remote({ type: "undefined" }) })
      assert.deepStrictEqual(yield* none.world.evaluate("undefined"), Option.none())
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

  it.effect("stops the code running though the browser does not answer the command that turns scripts off", () =>
    Effect.gen(function*() {
      const unanswered = new Set(["Emulation.setScriptExecutionDisabled"])
      const { world, sent } = yield* setUp({ unanswered })
      const before = sent.length
      const stopping = yield* world.stop().pipe(Effect.flip, Effect.forkScoped)
      yield* TestClock.adjust("50 millis")
      const failure = yield* Fiber.join(stopping)
      assert.strictEqual(
        failure._tag === "CdpTimeout" ? failure.method : failure._tag,
        "Emulation.setScriptExecutionDisabled"
      )
      assert.deepStrictEqual(sent.slice(before).map((command) => command.method), [
        ...unanswered,
        "Runtime.terminateExecution"
      ])
    }))

  it.effect("sends no code once the evaluation's time is out, waiting for the world's creation included", () =>
    Effect.gen(function*() {
      // No time at all: nothing is sent.
      const none = yield* setUp()
      const before = none.sent.length
      const failure = yield* Effect.flip(none.world.evaluate("1", { timeout: 0 }))
      assert.deepStrictEqual(timeoutOf(failure), {
        _tag: "CdpTimeout",
        method: "Page.createIsolatedWorld",
        timeoutMs: 0,
        sent: false
      })
      assert.deepStrictEqual(none.sent.slice(before), [])
      // A second evaluation waits behind the first's creation of the world, which the browser holds, for its own
      // 20 ms alone, and never sends its code.
      const held = yield* setUp({ found: () => undefined })
      yield* held.world.evaluate("1", { timeout: "10 seconds" }).pipe(Effect.ignore, Effect.forkScoped)
      // Of 20.5 ms, as a share of a request's time can be: reported in whole milliseconds, as the connection does.
      const waiting = yield* held.world.evaluate("2", { timeout: Duration.millis(20.5) }).pipe(
        Effect.flip,
        Effect.forkScoped
      )
      yield* TestClock.adjust("21 millis")
      // Its wait for another's creation, under way, is no command of its own that was not sent.
      assert.deepStrictEqual(timeoutOf(yield* Fiber.join(waiting)), {
        _tag: "CdpTimeout",
        method: "Page.createIsolatedWorld",
        timeoutMs: 21,
        sent: undefined
      })
      assert.deepStrictEqual(held.sent.filter(runsCallersCode), [])
    }))

  it.effect("keeps to a deadline given as a time, however late the evaluation starts, or to an earlier timeout", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp()
      const before = sent.length
      // The caller's deadline passes before it calls: nothing is sent, as the time read then would have allowed.
      const deadline = (yield* Clock.currentTimeMillis) + 100
      yield* TestClock.adjust("150 millis")
      const late = yield* Effect.flip(world.evaluate("1", { deadline }))
      assert.deepStrictEqual(timeoutOf(late), {
        _tag: "CdpTimeout",
        method: "Page.createIsolatedWorld",
        timeoutMs: 0,
        sent: false
      })
      // A deadline that is no number has passed, whatever the timeout.
      const notANumber = yield* Effect.flip(world.evaluate("1", { deadline: Number.NaN, timeout: "10 seconds" }))
      assert.deepStrictEqual(timeoutOf(notANumber), {
        _tag: "CdpTimeout",
        method: "Page.createIsolatedWorld",
        timeoutMs: 0,
        sent: false
      })
      // A timeout earlier than the deadline holds.
      const later = (yield* Clock.currentTimeMillis) + 10_000
      const early = yield* Effect.flip(world.evaluate("1", { deadline: later, timeout: 0 }))
      assert.deepStrictEqual(timeoutOf(early), {
        _tag: "CdpTimeout",
        method: "Page.createIsolatedWorld",
        timeoutMs: 0,
        sent: false
      })
      assert.deepStrictEqual(sent.slice(before), [])
    }))

  it.effect("waits for the stop's answers only until its deadline, read once both sends have started", () =>
    Effect.gen(function*() {
      const { clock, step } = yield* steppableWallClock
      // The wall clock passes the deadline as the commands go out, and the browser answers neither.
      const { world } = yield* setUp({
        unanswered: new Set(["Emulation.setScriptExecutionDisabled", "Runtime.terminateExecution"]),
        received: (command) => {
          if (command.method === "Emulation.setScriptExecutionDisabled") step(1_000)
        }
      })
      const deadline = clock.currentTimeMillisUnsafe() + 500
      const stopping = yield* world.stop("50 millis", deadline).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.forkScoped
      )
      // No timer has moved: a wait read before the commands went out would still be waiting on its 50 ms.
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(stopping.pollUnsafe(), Exit.void)
    }))

  it.effect("succeeds with a deadline whatever the browser answers the stop, in time or past it", () =>
    Effect.gen(function*() {
      const methods = ["Emulation.setScriptExecutionDisabled", "Runtime.terminateExecution"]
      const { browser, world, sent } = yield* setUp({ unanswered: new Set(methods) })
      const { clock, step } = yield* steppableWallClock
      const before = sent.length
      const deadline = clock.currentTimeMillisUnsafe() + 500
      const stopping = yield* world.stop("2 seconds", deadline).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.exit,
        Effect.forkScoped
      )
      yield* TestClock.adjust("1 millis")
      // The wall clock passes the deadline, and the browser then refuses both before the timer fires.
      step(1_000)
      for (const command of sent.slice(before).filter((each) => methods.includes(each.method))) {
        yield* browser.reply({ id: command.id, sessionId: command.sessionId, error: { code: -32000, message: "Late" } })
      }
      assert.deepStrictEqual(yield* Fiber.join(stopping), Exit.void)
      // Refused in time, it succeeds too: a stop with a deadline is for a page about to close.
      const refusedBefore = sent.length
      const refusing = yield* world.stop("2 seconds", clock.currentTimeMillisUnsafe() + 500).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.exit,
        Effect.forkScoped
      )
      yield* TestClock.adjust("1 millis")
      for (const command of sent.slice(refusedBefore).filter((each) => methods.includes(each.method))) {
        yield* browser.reply({ id: command.id, sessionId: command.sessionId, error: { code: -32000, message: "No" } })
      }
      assert.deepStrictEqual(yield* Fiber.join(refusing), Exit.void)
    }))

  it.effect("keeps the caller's timeout for the stop's commands within its deadline", () =>
    Effect.gen(function*() {
      // Both answered after 200 ms, past the commands' default 50 ms, within a timeout of 2 s and a deadline 1 s away.
      const methods = ["Emulation.setScriptExecutionDisabled", "Runtime.terminateExecution"]
      const { browser, world, sent } = yield* setUp({ unanswered: new Set(methods) })
      const before = sent.length
      const deadline = (yield* Clock.currentTimeMillis) + 1_000
      const stopping = yield* world.stop("2 seconds", deadline).pipe(Effect.exit, Effect.forkScoped)
      yield* TestClock.adjust("200 millis")
      // Still waiting for both, past the commands' default 50 ms: each waits the caller's 2 s, within the deadline.
      assert.strictEqual(stopping.pollUnsafe(), undefined)
      for (const command of sent.slice(before).filter((each) => methods.includes(each.method))) {
        yield* browser.reply({ id: command.id, sessionId: command.sessionId, result: {} })
      }
      assert.deepStrictEqual(yield* Fiber.join(stopping), Exit.void)
    }))

  it.effect("stops by turning the page's scripts off, then the code running, each at once", () =>
    Effect.gen(function*() {
      const { world, sent } = yield* setUp()
      const before = sent.length
      yield* world.stop()
      assert.deepStrictEqual(sent.slice(before).map((command) => [command.method, paramsOf(command)]), [
        ["Emulation.setScriptExecutionDisabled", { value: true }],
        ["Runtime.terminateExecution", {}]
      ])
    }))

  it.effect("sends nothing as its scope closes when the world closes with its page", () =>
    Effect.gen(function*() {
      const { world, scope, sent } = yield* setUp({}, { bindings: ["report"], closesWithPage: true })
      yield* world.evaluate("1")
      const before = sent.length
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(sent.slice(before), [])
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
