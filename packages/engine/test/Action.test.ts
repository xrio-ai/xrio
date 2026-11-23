// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { type Action as ActionRequest } from "@xrio/contract"
import { Page } from "@xrio/driver"
import { Clock, Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import * as Action from "../src/Action.ts"
import { type Emit, makeStandIn, type Received, Refusal } from "./StandIn.ts"

const Released = Schema.Struct({ type: Schema.Literal("mouseReleased") })
const isReleased = Schema.is(Released)

/** Whether a command sends the key `key` down to the page. */
const isKeyOf = (command: Received, key: string) =>
  command.method === "Input.dispatchKeyEvent" && typeof command.params === "object" && command.params !== null &&
  "key" in command.params && command.params.key === key && "type" in command.params &&
  (command.params.type === "rawKeyDown" || command.params.type === "keyDown")

const isShift = (command: Received) => isKeyOf(command, "Shift")
const isCapitalA = (command: Received) => isKeyOf(command, "A")

/** Whether a command sends a key, or text, to the page. */
const isKey = (command: Received) =>
  command.method === "Input.dispatchKeyEvent" || command.method === "Input.insertText"

/** The page's frame, as `Page.getFrameTree` gives it, at each of its two documents. */
const first = { id: "F1", loaderId: "L1", url: "https://a.test/" }
const second = { id: "F1", loaderId: "L2", url: "https://a.test/next" }

/** The answers of a stand-in page whose element `a` has a box wholly on screen. */
const elementAnswers: Readonly<Record<string, object>> = {
  "DOM.getDocument": { root: { nodeId: 1 } },
  "DOM.querySelector": { nodeId: 2 },
  "DOM.getContentQuads": { quads: [[10, 10, 50, 10, 50, 30, 10, 30]] },
  "Page.getLayoutMetrics": {
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
    contentSize: { x: 0, y: 0, width: 800, height: 600 },
    cssContentSize: { x: 0, y: 0, width: 800, height: 600 }
  }
}

/** The browser's reports of a document of the page that has loaded and gone quiet. */
const loadedAndQuiet = (emit: Emit, document: typeof first) =>
  Effect.gen(function*() {
    yield* emit("Network.responseReceived", {
      requestId: document.loaderId,
      loaderId: document.loaderId,
      timestamp: 1,
      type: "Document",
      response: { url: document.url, status: 200 },
      hasExtraInfo: false,
      frameId: document.id
    })
    for (const name of ["load", "networkAlmostIdle"]) {
      yield* emit("Page.lifecycleEvent", { frameId: document.id, loaderId: document.loaderId, name, timestamp: 1 })
    }
  })

/** What the page does when a click on it is released. */
type AfterClick = "commits" | "neverCommits"

/**
 * A stand-in page at its first document, loaded and quiet, as the browser
 * reports it once the page's document is first read. A click on it takes it to
 * another document: one that `commits` as the click is released, and loads
 * and goes quiet, or one that `neverCommits`, which the page asks for and
 * the browser never answers for, holding every read of the frame. Either
 * way, the browser never answers whether the new document is active.
 */
const clickedPage = (afterClick: AfterClick) =>
  Effect.gen(function*() {
    let clicked = false
    let reported = false
    const answer = (command: Received, emit: Emit) =>
      Effect.gen(function*() {
        if (command.method === "Page.getNavigationHistory") return undefined
        if (command.method === "Page.getFrameTree") {
          if (!reported) {
            reported = true
            yield* loadedAndQuiet(emit, first)
          }
          if (clicked && afterClick === "neverCommits") return undefined
          return { frameTree: { frame: clicked ? second : first } }
        }
        if (command.method === "Input.dispatchMouseEvent" && isReleased(command.params)) {
          clicked = true
          if (afterClick === "neverCommits") {
            yield* emit("Page.frameRequestedNavigation", {
              frameId: "F1",
              reason: "anchorClick",
              url: second.url,
              disposition: "currentTab"
            })
          } else {
            yield* emit("Page.frameNavigated", { frame: second, type: "Navigation" })
            yield* loadedAndQuiet(emit, second)
          }
        }
        return elementAnswers[command.method] ?? {}
      })
    const { page } = yield* makeStandIn(answer)
    return page
  })

/**
 * When a stand-in page's renderer crashes: when the test says; as a click on
 * it is released; as a second click is released, the first having taken it
 * to its second document; or this long after it is first read.
 */
type CrashAt = "whenTold" | "release" | "secondRelease" | number

/**
 * A stand-in page at its first document, loaded and quiet, whose renderer
 * crashes `at` the moment given, or through `crash`. A crashed renderer
 * answers nothing, so a click's release is never answered once it has
 * crashed. The browser reports the crash at once.
 */
const crashingPage = (at: CrashAt) =>
  Effect.gen(function*() {
    let crashed = false
    const crash = (emit: Emit) =>
      Effect.andThen(
        Effect.sync(() => {
          crashed = true
        }),
        emit("Inspector.targetCrashed", {})
      )
    let reported = false
    let releases = 0
    let emitted: Emit | undefined
    const answer = (command: Received, emit: Emit) =>
      Effect.gen(function*() {
        emitted = emit
        if (command.method === "Page.getFrameTree") {
          if (!reported) {
            reported = true
            yield* loadedAndQuiet(emit, first)
            if (typeof at === "number") yield* crash(emit).pipe(Effect.delay(at), Effect.forkDetach)
          }
          return { frameTree: { frame: at === "secondRelease" && releases > 0 ? second : first } }
        }
        if (command.method === "Input.dispatchMouseEvent" && isReleased(command.params)) {
          releases++
          if (at === "release" || (at === "secondRelease" && releases === 2)) yield* crash(emit)
          if (at === "secondRelease" && releases === 1) {
            yield* emit("Page.frameNavigated", { frame: second, type: "Navigation" })
            yield* loadedAndQuiet(emit, second)
          }
          if (crashed) return undefined
        }
        return elementAnswers[command.method] ?? {}
      })
    const { page } = yield* makeStandIn(answer)
    // The page has been read, by the snapshot, before a test tells it to crash.
    return { page, crash: Effect.suspend(() => emitted === undefined ? Effect.void : crash(emitted)) }
  })

/**
 * Prepares `actions` on the page, its document read through the driver's
 * snapshot of it, for a Fetch that ends at `closeBy`, by default far off.
 */
const prepared = (page: Page.Page, actions: ReadonlyArray<ActionRequest>, closeBy = Number.MAX_SAFE_INTEGER) =>
  Effect.gen(function*() {
    const snapshot = yield* Page.observeDocument(page)
    return yield* Action.prepare(
      page,
      snapshot,
      actions,
      "windows",
      first.url,
      yield* Content.Content,
      closeBy,
      Page.BodyBytes.make(100 * 1024 * 1024)
    )
  })

const click: ActionRequest = { type: "click", selector: "a" }

/**
 * A stand-in page at its first document, loaded and quiet, whose renderer a
 * script holds: the world is created, and its code checked, as in a browser,
 * but the browser never answers the script's run, nor the commands that stop
 * it; nor, once `holdReads` is set, any read of the page's document. With
 * `goneOnce`, the browser answers the script's first run that its world has
 * gone, as for a document gone, and never answers the world's creation after.
 * Each command is kept in `sent`.
 */
const heldPage = (goneOnce = false) =>
  Effect.gen(function*() {
    const sent: Array<string> = []
    // The deadline each run of the script's code was sent with.
    const runDeadlines: Array<number | undefined> = []
    const reads = { held: false }
    let created = 0
    let runs = 0
    let reported = false
    const answer = (command: Received, emit: Emit) =>
      Effect.gen(function*() {
        sent.push(command.method)
        const params: Record<string, unknown> = typeof command.params === "object" && command.params !== null
          ? { ...command.params }
          : {}
        switch (command.method) {
          case "Page.getFrameTree":
            if (!reported) {
              reported = true
              yield* loadedAndQuiet(emit, first)
            }
            return reads.held ? undefined : { frameTree: { frame: first } }
          case "Page.createIsolatedWorld":
            created++
            return goneOnce && created > 1 ? undefined : { executionContextId: created }
          case "Runtime.evaluate":
            return { result: { type: "object", objectId: "G1" } }
          case "Runtime.callFunctionOn": {
            const declaration = String(params["functionDeclaration"])
            // The world's runner, made as it is created.
            if (declaration.includes("asText")) return { result: { type: "function", objectId: "W1" } }
            // The check of the script's code, which compiles it.
            if (declaration.includes("new Function")) return { result: { type: "string", value: undefined } }
            // The script's own run, which never ends, or which first finds its world gone.
            if (params["awaitPromise"] === true) {
              runs++
              runDeadlines.push(command.deadline)
              return goneOnce && runs === 1 ? new Refusal("Cannot find context with specified id") : undefined
            }
            return { result: { type: "undefined" } }
          }
          case "Emulation.setScriptExecutionDisabled":
          case "Runtime.terminateExecution":
            return undefined
          default:
            return elementAnswers[command.method] ?? {}
        }
      })
    const { page } = yield* makeStandIn(answer)
    return { page, sent, runDeadlines, holdReads: Effect.sync(() => (reads.held = true)) }
  })

/** The commands of the stop of a script's world, in the order sent. */
const stops = (sent: ReadonlyArray<string>) =>
  sent.filter((method) => method === "Emulation.setScriptExecutionDisabled" || method === "Runtime.terminateExecution")

const looping: ActionRequest = { type: "script", code: "while (true) {}" }

describe("Action", () => {
  it.effect("sends the stop and waits for none of it once the Fetch's time is out", () =>
    Effect.gen(function*() {
      const { page, sent } = yield* heldPage()
      const scope = yield* Scope.make()
      const deadline = (yield* Clock.currentTimeMillis) + 300
      // The Fetch's time ends with its page's.
      const actions = yield* prepared(page, [looping], deadline).pipe(Scope.provide(scope))
      const running = yield* actions.run(deadline, Effect.void).pipe(Effect.flip, Effect.forkScoped)
      yield* TestClock.adjust("300 millis")
      assert.strictEqual((yield* Fiber.join(running))._tag, "ActionOutOfTime")
      // The close ends with no time passing on the clock: nothing of the stop is waited for.
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
      for (let turn = 0; turn < 10 && closing.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
      assert.isDefined(closing.pollUnsafe())
      assert.deepStrictEqual(stops(sent), ["Emulation.setScriptExecutionDisabled", "Runtime.terminateExecution"])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("sends no stop when the browser answers that the code never ran, and the world's creation then runs out of time", () =>
    Effect.gen(function*() {
      const { page, sent } = yield* heldPage(true)
      const scope = yield* Scope.make()
      const actions = yield* prepared(page, [looping]).pipe(Scope.provide(scope))
      const startedAt = yield* Clock.currentTimeMillis
      const error = yield* Effect.flip(actions.run(startedAt + 300, Effect.void))
      assert.strictEqual(error._tag, "ActionOutOfTime")
      yield* Scope.close(scope, Exit.void)
      // The code was sent once, the browser said it never ran, and the world made again never answered.
      assert.strictEqual(sent.filter((method) => method === "Page.createIsolatedWorld").length, 2)
      assert.deepStrictEqual(stops(sent), [])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("gives a script whose code was sent and whose value has not come as one with no value", () =>
    Effect.gen(function*() {
      const { page, runDeadlines } = yield* heldPage()
      const actions = yield* prepared(page, [looping])
      // A deadline far past the wait below, so that the run is still under way when it is read.
      const running = yield* Effect.forkChild(actions.run((yield* Clock.currentTimeMillis) + 10_000, Effect.void))
      assert.deepStrictEqual(actions.scripts(), [])
      // Its own run sent, which awaits its promise, and which the browser never answers: waited for a while at most.
      for (let turn = 0; turn < 1_000 && runDeadlines.length === 0; turn++) yield* Effect.sleep("5 millis")
      assert.deepStrictEqual(actions.scripts(), [{ index: 0 }])
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("counts a script sent while its code goes to the browser, and not once the browser says it never ran", () =>
    Effect.gen(function*() {
      const { page } = yield* heldPage(true)
      const actions = yield* prepared(page, [looping])
      const steps: Array<string> = []
      const startedAt = yield* Clock.currentTimeMillis
      yield* Effect.flip(
        actions.run(startedAt + 300, Effect.void, (index, reached) => steps.push(`${index} ${reached}`))
      )
      // Sent as the code went out, then not, as the browser said it never ran, and the world made again never answered.
      assert.deepStrictEqual(steps, ["0 began", "0 sent", "0 began"])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("sends the script's code with the page's own deadline, not a share of it read later", () =>
    Effect.gen(function*() {
      const { page, runDeadlines } = yield* heldPage()
      const actions = yield* prepared(page, [looping])
      const deadline = (yield* Clock.currentTimeMillis) + 300
      // Each reading of the wall clock is a millisecond later than the one before, so that a deadline read again
      // from the time left, later, would come out past the page's.
      const base = yield* Clock.Clock
      let readings = 0
      const creeping = (): number => base.currentTimeMillisUnsafe() + ++readings
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: creeping,
        currentTimeMillis: Effect.sync(creeping),
        currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
        currentTimeNanos: base.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: base.monotonicTimeNanos,
        sleep: (duration) => base.sleep(duration)
      }
      const error = yield* Effect.flip(
        actions.run(deadline, Effect.void).pipe(Effect.provideService(Clock.Clock, clock))
      )
      assert.strictEqual(error._tag, "ActionOutOfTime")
      assert.deepStrictEqual(runDeadlines, [deadline])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("sends no stop when its time runs out before the caller's code could be sent", () =>
    Effect.gen(function*() {
      const { page, sent, holdReads } = yield* heldPage()
      const scope = yield* Scope.make()
      const actions = yield* prepared(page, [looping]).pipe(Scope.provide(scope))
      // The browser holds the read of the page's document that comes before the script is sent.
      yield* holdReads
      const startedAt = yield* Clock.currentTimeMillis
      const error = yield* Effect.flip(actions.run(startedAt + 300, Effect.void))
      assert.strictEqual(error._tag, "ActionOutOfTime")
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(stops(sent), [])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("stops a script that holds the renderer once, as its scope closes, waiting only what is left of the Fetch's time", () =>
    Effect.gen(function*() {
      // A Fetch whose time ends 10 ms after its page's, and one whose time has ended with it: the close then waits
      // for the stop's answers that 10 ms, or for neither, not the commands' own 50.
      for (const leftMs of [10, 0]) {
        const { page, sent } = yield* heldPage()
        const scope = yield* Scope.make()
        const startedAt = yield* Clock.currentTimeMillis
        const deadline = startedAt + 300
        const actions = yield* prepared(page, [looping], deadline + leftMs).pipe(
          Scope.provide(scope)
        )
        const error = yield* Effect.flip(actions.run(deadline, Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "ActionOutOfTime" ? error.action : ""],
          ["ActionOutOfTime", "actions[0], the script"]
        )
        const closing = yield* Clock.currentTimeMillis
        yield* Scope.close(scope, Exit.void)
        // The browser answers neither stop command, so the close takes the wait the Fetch has left.
        assert.isBelow((yield* Clock.currentTimeMillis) - closing, leftMs + 30, `${leftMs} ms left`)
        assert.deepStrictEqual(
          stops(sent),
          ["Emulation.setScriptExecutionDisabled", "Runtime.terminateExecution"],
          `${leftMs} ms left`
        )
        // The world closes with its page, so nothing more is sent for it.
        assert.notInclude(sent, "Runtime.removeBinding")
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends a click that took the page to a loaded document by the deadline, however late the browser answers for it", () =>
    Effect.gen(function*() {
      const page = yield* clickedPage("commits")
      const actions = yield* prepared(page, [click])
      const startedAt = yield* Clock.currentTimeMillis
      // It ends, settled on the new document, rather than with its timeout.
      yield* actions.run(startedAt + 500, Effect.void)
      // Not the two seconds the wait for an active page takes on its own.
      assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 1_000)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("tells as each action begins, and as a click has sent its input, in that order", () =>
    Effect.gen(function*() {
      const page = yield* clickedPage("commits")
      const actions = yield* prepared(page, [click])
      const told: Array<string> = []
      yield* actions.run(
        (yield* Clock.currentTimeMillis) + 500,
        Effect.void,
        (index, reached) => void told.push(`${index} ${reached}`)
      )
      assert.deepStrictEqual(told, ["0 began", "0 sent"])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("tells a click as sent once the pointer is over its target, before the browser answers its press, and not before", () =>
    Effect.gen(function*() {
      const isPressed = Schema.is(Schema.Struct({ type: Schema.Literal("mousePressed") }))
      const isMoved = Schema.is(Schema.Struct({ type: Schema.Literal("mouseMoved") }))
      // Held where the browser has the command and gives no answer to it.
      const cases: ReadonlyArray<readonly [string, (command: Received) => boolean, ReadonlyArray<string>]> = [
        ["looking up its target", (command) => command.method === "DOM.querySelector", ["0 began"]],
        [
          "moving the pointer to it",
          (command) => command.method === "Input.dispatchMouseEvent" && isMoved(command.params),
          ["0 began"]
        ],
        [
          "its input sent",
          (command) => command.method === "Input.dispatchMouseEvent" && isReleased(command.params),
          ["0 began", "0 sent"]
        ],
        [
          "its first event sent",
          (command) => command.method === "Input.dispatchMouseEvent" && isPressed(command.params),
          ["0 began", "0 sent"]
        ]
      ]
      for (const [name, withheld, expected] of cases) {
        const reached = yield* Deferred.make<void>()
        // From the run on, the actions' preparing having read the page.
        let armed = false
        let reported = false
        const { page } = yield* makeStandIn((command, emit) =>
          Effect.gen(function*() {
            if (armed && withheld(command)) {
              yield* Deferred.succeed(reached, undefined)
              return undefined
            }
            if (command.method === "Page.getNavigationHistory") return undefined
            if (command.method === "Page.getFrameTree") {
              if (!reported) {
                reported = true
                yield* loadedAndQuiet(emit, first)
              }
              return { frameTree: { frame: first } }
            }
            return elementAnswers[command.method] ?? {}
          })
        )
        const actions = yield* prepared(page, [click])
        armed = true
        const told: Array<string> = []
        const running = yield* Effect.forkChild(actions.run(
          (yield* Clock.currentTimeMillis) + 5_000,
          Effect.void,
          (index, step) => void told.push(`${index} ${step}`)
        ))
        yield* Deferred.await(reached)
        assert.deepStrictEqual(told, expected, name)
        yield* Fiber.interrupt(running)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("tells typing as sent once its text starts to go, not while its click focuses the element", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [string, (command: Received) => boolean, ReadonlyArray<string>]> = [
        [
          "its click's release",
          (command) => command.method === "Input.dispatchMouseEvent" && isReleased(command.params),
          ["0 began"]
        ],
        ["its first key", isKey, ["0 began", "0 sent"]]
      ]
      // A capital's Shift goes before its key, and is no character yet.
      const all: ReadonlyArray<readonly [string, (command: Received) => boolean, ReadonlyArray<string>, string]> = [
        ...cases.map(([name, withheld, expected]) => [name, withheld, expected, "hi"] as const),
        ["a capital's Shift", isShift, ["0 began"], "A"],
        ["a capital's own key", isCapitalA, ["0 began", "0 sent"], "A"]
      ]
      for (const [name, withheld, expected, text] of all) {
        const reached = yield* Deferred.make<void>()
        let armed = false
        let reported = false
        const { page } = yield* makeStandIn((command, emit) =>
          Effect.gen(function*() {
            if (armed && withheld(command)) {
              yield* Deferred.succeed(reached, undefined)
              return undefined
            }
            if (command.method === "Page.getNavigationHistory") return undefined
            if (command.method === "Page.getFrameTree") {
              if (!reported) {
                reported = true
                yield* loadedAndQuiet(emit, first)
              }
              return { frameTree: { frame: first } }
            }
            return elementAnswers[command.method] ?? {}
          })
        )
        const actions = yield* prepared(page, [{ type: "type", selector: "a", text }])
        armed = true
        const told: Array<string> = []
        const running = yield* Effect.forkChild(actions.run(
          (yield* Clock.currentTimeMillis) + 5_000,
          Effect.void,
          (index, step) => void told.push(`${index} ${step}`)
        ))
        yield* Deferred.await(reached)
        assert.deepStrictEqual(told, expected, name)
        yield* Fiber.interrupt(running)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with the click's own timeout when the navigation it started never commits, alone or before another", () =>
    Effect.gen(function*() {
      for (const actions of [[click], [click, click]]) {
        const page = yield* clickedPage("neverCommits")
        const run = yield* prepared(page, actions)
        const startedAt = yield* Clock.currentTimeMillis
        const error = yield* Effect.flip(run.run(startedAt + 500, Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "ActionOutOfTime" ? error.action : ""],
          ["ActionOutOfTime", "actions[0], a click on a"],
          `${actions.length} actions`
        )
        assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 1_000)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed as soon as the renderer crashes, during a click's input or a wait", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<ActionRequest>, CrashAt]> = [
        ["a click", [click], "release"],
        ["a wait", [{ type: "wait", for: { type: "time", ms: 2_000 } }], 100]
      ]
      for (const [name, actions, at] of cases) {
        const { page } = yield* crashingPage(at)
        const run = yield* prepared(page, actions)
        const startedAt = yield* Clock.currentTimeMillis
        const error = yield* Effect.flip(run.run(startedAt + 3_000, Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "PageCrashed" ? error.url : ""],
          ["PageCrashed", first.url],
          name
        )
        // Not the deadline's three seconds, which a crashed renderer's silence would otherwise take.
        assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, 1_000, name)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed, before any input's bookkeeping, when the renderer crashed before the actions run", () =>
    Effect.gen(function*() {
      // A click, and a wait longer than the time left, which would end at once for want of it.
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<ActionRequest>]> = [
        ["a click", [click]],
        ["a wait", [{ type: "wait", for: { type: "time", ms: 5_000 } }]]
      ]
      for (const [name, actions] of cases) {
        const { crash, page } = yield* crashingPage("whenTold")
        const run = yield* prepared(page, actions)
        yield* crash
        // The browser's report of the crash reaches the watch.
        yield* Effect.sleep("50 millis")
        let inputBegun = false
        const error = yield* Effect.flip(
          run.run(
            (yield* Clock.currentTimeMillis) + 1_000,
            Effect.sync(() => {
              inputBegun = true
            })
          )
        )
        assert.deepStrictEqual([error._tag, inputBegun], ["PageCrashed", false], name)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed when the renderer crashes as input begins, though the deadline passes before the step", () =>
    Effect.gen(function*() {
      const { crash, page } = yield* crashingPage("whenTold")
      const run = yield* prepared(page, [click])
      const deadline = (yield* Clock.currentTimeMillis) + 500
      // The crash comes after the check before the step, and the deadline passes before the step begins.
      const error = yield* Effect.flip(
        run.run(deadline, Effect.andThen(crash, Effect.sleep("700 millis")))
      )
      assert.strictEqual(error._tag, "PageCrashed")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("names the document the page was at when it crashed, after an earlier click took it on", () =>
    Effect.gen(function*() {
      const { page } = yield* crashingPage("secondRelease")
      const run = yield* prepared(page, [click, click])
      const error = yield* Effect.flip(run.run((yield* Clock.currentTimeMillis) + 3_000, Effect.void))
      assert.deepStrictEqual([error._tag, error._tag === "PageCrashed" ? error.url : ""], ["PageCrashed", second.url])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))
})
