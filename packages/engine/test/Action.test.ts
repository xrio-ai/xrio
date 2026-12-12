// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-dev/content"
import { Page } from "@xrio-dev/driver"
import { Clock, Deferred, Effect, Exit, Fiber, Random, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { type Action as ActionRequest } from "xrio-contract"
import * as Action from "../src/Action.ts"
import * as Monotonic from "../src/Monotonic.ts"
import { type Emit, makeStandIn, type Received, Refusal } from "./StandIn.ts"
import { hour } from "./WallClock.ts"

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
 * way, the browser never answers whether the new document is active. Each
 * input command the page receives goes on `sent`, by its method, and on
 * `timed`, by its type, with when it came on Effect's clock.
 */
const clickedPage = (
  afterClick: AfterClick,
  sent: Array<string> = [],
  timed: Array<{ readonly type: string; readonly at: number }> = []
) =>
  Effect.gen(function*() {
    let clicked = false
    let reported = false
    const answer = (command: Received, emit: Emit) =>
      Effect.gen(function*() {
        if (command.method.startsWith("Input.")) {
          sent.push(command.method)
          const { params } = command
          const type = typeof params === "object" && params !== null && "type" in params ? String(params.type) : ""
          timed.push({ type, at: yield* Clock.currentTimeMillis })
        }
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
 * snapshot of it, for a Fetch that ends at `closeBy`, by default far off,
 * with Humanize should `humanize` say so, by default without.
 */
const prepared = (
  page: Page.Page,
  actions: ReadonlyArray<ActionRequest>,
  closeBy = Monotonic.at(Number.MAX_SAFE_INTEGER),
  humanize = false
) =>
  Effect.gen(function*() {
    const snapshot = yield* Page.observeDocument(page)
    return yield* Action.prepare(
      page,
      snapshot,
      actions,
      { os: "windows", humanize },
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
      const deadline = Monotonic.after(yield* Monotonic.now, 300)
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
      const startedAt = yield* Monotonic.now
      const error = yield* Effect.flip(actions.run(Monotonic.after(startedAt, 300), Effect.void))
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
      const running = yield* Effect.forkChild(actions.run(Monotonic.after(yield* Monotonic.now, 10_000), Effect.void))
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
      const startedAt = yield* Monotonic.now
      yield* Effect.flip(
        actions.run(Monotonic.after(startedAt, 300), Effect.void, {
          onStep: (index, reached) => steps.push(`${index} ${reached}`)
        })
      )
      // Sent as the code went out, then not, as the browser said it never ran, and the world made again never answered.
      assert.deepStrictEqual(steps, ["0 began", "0 sent", "0 began"])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("sends the script's code with the page's own deadline, told as a moment on the wall clock, not a share of it", () =>
    Effect.gen(function*() {
      const { page, runDeadlines } = yield* heldPage()
      const actions = yield* prepared(page, [looping])
      const deadline = Monotonic.after(yield* Monotonic.now, 300)
      // A wall clock that reads an hour past the monotonic clock's last reading, so that both are of one instant:
      // the page's own deadline is told the driver as that hour past it exactly, where a share of it would come
      // out a good part of its 300 ms sooner.
      const base = yield* Clock.Clock
      let last = base.monotonicTimeNanosUnsafe()
      const monotonic = () => (last = base.monotonicTimeNanosUnsafe())
      const wall = () => Number(last / 1_000_000n) + hour
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: wall,
        currentTimeMillis: Effect.sync(wall),
        currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
        monotonicTimeNanosUnsafe: monotonic,
        monotonicTimeNanos: Effect.sync(monotonic),
        sleep: (duration) => base.sleep(duration)
      }
      const error = yield* Effect.flip(
        actions.run(deadline, Effect.void).pipe(Effect.provideService(Clock.Clock, clock))
      )
      assert.strictEqual(error._tag, "ActionOutOfTime")
      assert.deepStrictEqual(runDeadlines, [deadline + hour])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("sends no stop when its time runs out before the caller's code could be sent", () =>
    Effect.gen(function*() {
      const { page, sent, holdReads } = yield* heldPage()
      const scope = yield* Scope.make()
      const actions = yield* prepared(page, [looping]).pipe(Scope.provide(scope))
      // The browser holds the read of the page's document that comes before the script is sent.
      yield* holdReads
      const startedAt = yield* Monotonic.now
      const error = yield* Effect.flip(actions.run(Monotonic.after(startedAt, 300), Effect.void))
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
        const startedAt = yield* Monotonic.now
        const deadline = Monotonic.after(startedAt, 300)
        const actions = yield* prepared(page, [looping], Monotonic.after(deadline, leftMs)).pipe(
          Scope.provide(scope)
        )
        const error = yield* Effect.flip(actions.run(deadline, Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "ActionOutOfTime" ? error.action : ""],
          ["ActionOutOfTime", "actions[0], the script"]
        )
        const closing = yield* Clock.currentTimeMillis
        yield* Scope.close(scope, Exit.void)
        // The browser answers neither stop command, so the close takes the wait the Fetch has left. On Windows,
        // whose timers tick about every 15.6 ms, a hosted two-core runner took 40 ms with 10 left, so there the
        // bound is 39 ms over what is left: still under the commands' own 50 ms, which a wrong close waits.
        const slackMs = process.platform === "win32" ? 39 : 30
        assert.isBelow((yield* Clock.currentTimeMillis) - closing, leftMs + slackMs, `${leftMs} ms left`)
        assert.deepStrictEqual(
          stops(sent),
          ["Emulation.setScriptExecutionDisabled", "Runtime.terminateExecution"],
          `${leftMs} ms left`
        )
        // The world closes with its page, so nothing more is sent for it.
        assert.notInclude(sent, "Runtime.removeBinding")
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("describes an action by its selector without a URL's query or user info, which a message must not hold", () =>
    Effect.gen(function*() {
      const page = yield* clickedPage("commits")
      const selector = "a[href='https://reader:PASSWORD7740@shop.example/p?token=QUERY8812']"
      const actions = yield* prepared(page, [{ type: "click", selector }])
      const [description] = actions.descriptions
      assert.include(description, "a click on a[href='https://shop.example/p")
      assert.notInclude(description, "QUERY8812")
      assert.notInclude(description, "PASSWORD7740")
      // An unquoted value, whose `#` is escaped, as a relative URL's fragment may be.
      const unquoted = yield* prepared(page, [{ type: "click", selector: "a[href=orders\\#FRAGMENT5521]" }])
      assert.notInclude(unquoted.descriptions[0], "FRAGMENT5521")
      // A CSS escape in hexadecimal of a `#`, which matches the same link.
      const escaped = yield* prepared(page, [{ type: "click", selector: "a[href=orders\\000023FRAGMENT5521]" }])
      assert.notInclude(escaped.descriptions[0], "FRAGMENT5521")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends a click that took the page to a loaded document by the deadline, however late the browser answers for it", () =>
    Effect.gen(function*() {
      const page = yield* clickedPage("commits")
      const actions = yield* prepared(page, [click])
      const startedAt = yield* Monotonic.now
      // It ends, settled on the new document, rather than with its timeout.
      yield* actions.run(Monotonic.after(startedAt, 500), Effect.void)
      // Not the two seconds the wait for an active page takes on its own.
      assert.isBelow((yield* Monotonic.now) - startedAt, 1_000)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("sends no input when a Humanized action's pause outlasts the action's time", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const page = yield* clickedPage("commits", sent)
      const actions = yield* prepared(page, [click], Monotonic.at(Number.MAX_SAFE_INTEGER), true)
      // 300 ms, where the pause before an action takes at least 500: by 400 ms, before any pause could have ended,
      // the action has run out of time, with no input sent.
      const running = yield* actions.run(Monotonic.after(yield* Monotonic.now, 300), Effect.void).pipe(
        Effect.flip,
        Effect.forkScoped
      )
      yield* TestClock.adjust("400 millis")
      for (let turn = 0; turn < 50 && running.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
      const ended = running.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended) && ended.value._tag === "ActionOutOfTime")
      assert.deepStrictEqual(sent, [])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("leaves the pause before a first click, typing or scroll to the caller with Humanize, which then takes none", () =>
    Effect.gen(function*() {
      const scroll: ActionRequest = { type: "scroll", x: 0, y: 100 }
      const wait: ActionRequest = { type: "wait", for: { type: "time", ms: 100 } }
      // A pause for the caller only with Humanize, and only when the first action is one a person pauses before: not a
      // wait or a script.
      const offered = (humanize: boolean, actions: ReadonlyArray<ActionRequest>) =>
        Effect.gen(function*() {
          // A page whose world parses a script's code, for a script among the actions.
          const page = actions.some((action) => action.type === "script")
            ? (yield* heldPage()).page
            : yield* clickedPage("commits")
          return (yield* prepared(page, actions, Monotonic.at(Number.MAX_SAFE_INTEGER), humanize)).pauseFirst !==
            undefined
        })
      assert.deepStrictEqual(
        [
          yield* offered(true, [click]),
          yield* offered(true, [scroll]),
          yield* offered(true, [wait, click]),
          yield* offered(true, [{ type: "script", code: "return 1" }, click]),
          yield* offered(false, [click])
        ],
        [true, true, false, false, false]
      )
      // Told it was taken, a scroll moves the pointer within 300 ms, where its own pause would take 500 at least.
      const sent: Array<string> = []
      const page = yield* clickedPage("commits", sent)
      const actions = yield* prepared(page, [scroll], Monotonic.at(Number.MAX_SAFE_INTEGER), true)
      const running = yield* actions.run(Monotonic.after(yield* Monotonic.now, 10_000), Effect.void, { paused: true })
        .pipe(
          Effect.forkScoped
        )
      for (let ms = 0; ms < 300 && !sent.includes("Input.dispatchMouseEvent"); ms += 10) {
        yield* TestClock.adjust("10 millis")
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      }
      assert.include(sent, "Input.dispatchMouseEvent")
      yield* Fiber.interrupt(running)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("pauses before a Humanized scroll, then moves the pointer along a path, on the test's clock", () =>
    Effect.gen(function*() {
      const timed: Array<{ readonly type: string; readonly at: number }> = []
      const page = yield* clickedPage("commits", [], timed)
      const actions = yield* prepared(
        page,
        [{ type: "scroll", x: 0, y: 100 }],
        Monotonic.at(Number.MAX_SAFE_INTEGER),
        true
      )
      const startedAt = yield* Monotonic.now
      const running = yield* actions.run(Monotonic.after(startedAt, 60_000), Effect.void).pipe(Effect.forkScoped)
      // The pause, of 2 s at most, and the pointer's travel to the viewport's center, the clock turned 10 ms at a time.
      for (let ms = 0; ms < 3_000; ms += 10) {
        yield* TestClock.adjust("10 millis")
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      }
      yield* Fiber.interrupt(running)
      const moves = timed.filter(({ type }) => type === "mouseMoved").map(({ at }) => at - startedAt)
      // A pause of 500 ms at least before the first move, to where the pointer enters the page, and then a path of
      // more moves, not a jump: the seed puts that entry far from the viewport's center, 13 moves away.
      assert.isAtLeast(moves[0] ?? 0, 500)
      assert.isAtLeast(moves.length, 4)
    }).pipe(Effect.scoped, Effect.provide(Content.layer), Random.withSeed("a pointer far from the center")))

  it.live("tells as each action begins, and as a click has sent its input, in that order", () =>
    Effect.gen(function*() {
      const page = yield* clickedPage("commits")
      const actions = yield* prepared(page, [click])
      const told: Array<string> = []
      yield* actions.run(
        Monotonic.after(yield* Monotonic.now, 500),
        Effect.void,
        { onStep: (index, reached) => void told.push(`${index} ${reached}`) }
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
          Monotonic.after(yield* Monotonic.now, 5_000),
          Effect.void,
          { onStep: (index, step) => void told.push(`${index} ${step}`) }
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
          Monotonic.after(yield* Monotonic.now, 5_000),
          Effect.void,
          { onStep: (index, step) => void told.push(`${index} ${step}`) }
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
        const startedAt = yield* Monotonic.now
        const error = yield* Effect.flip(run.run(Monotonic.after(startedAt, 500), Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "ActionOutOfTime" ? error.action : ""],
          ["ActionOutOfTime", "actions[0], a click on a"],
          `${actions.length} actions`
        )
        assert.isBelow((yield* Monotonic.now) - startedAt, 1_000)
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
        const startedAt = yield* Monotonic.now
        const error = yield* Effect.flip(run.run(Monotonic.after(startedAt, 3_000), Effect.void))
        assert.deepStrictEqual(
          [error._tag, error._tag === "PageCrashed" ? error.url : ""],
          ["PageCrashed", first.url],
          name
        )
        // Not the deadline's three seconds, which a crashed renderer's silence would otherwise take.
        assert.isBelow((yield* Monotonic.now) - startedAt, 1_000, name)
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
            Monotonic.after(yield* Monotonic.now, 1_000),
            Effect.sync(() => {
              inputBegun = true
            })
          )
        )
        assert.deepStrictEqual([error._tag, inputBegun], ["PageCrashed", false], name)
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("ends with PageCrashed, before any input's bookkeeping, when the renderer crashes in the pause before a click", () =>
    Effect.gen(function*() {
      // With the click first, and after a wait of 100 ms; the crash comes 200 ms into the click's pause, which takes
      // at least 500, as the test's clock reads it.
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<ActionRequest>, number]> = [
        ["a click first", [click], 0],
        ["a click after a wait", [{ type: "wait", for: { type: "time", ms: 100 } }, click], 100]
      ]
      for (const [name, actions, waitMs] of cases) {
        const { crash, page } = yield* crashingPage("whenTold")
        const run = yield* prepared(page, actions, Monotonic.at(Number.MAX_SAFE_INTEGER), true)
        let inputBegun = false
        const steps: Array<string> = []
        const running = yield* run.run(
          Monotonic.after(yield* Monotonic.now, 5_000),
          Effect.sync(() => {
            inputBegun = true
          }),
          { onStep: (index, reached) => steps.push(`${index} ${reached}`) }
        ).pipe(Effect.flip, Effect.forkScoped)
        if (waitMs > 0) {
          yield* TestClock.adjust(`${waitMs} millis`)
          for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
        }
        yield* TestClock.adjust("200 millis")
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
        // The click has begun and has not reached its press, and its input has not begun.
        const clickAt = actions.length - 1
        assert.deepStrictEqual(
          [running.pollUnsafe(), inputBegun, steps.at(-1)],
          [undefined, false, `${clickAt} began`],
          name
        )
        yield* crash
        for (let turn = 0; turn < 50 && running.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
        const ended = running.pollUnsafe()
        assert.deepStrictEqual(
          [ended !== undefined && Exit.isSuccess(ended) ? ended.value._tag : "", inputBegun],
          ["PageCrashed", false],
          name
        )
      }
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("ends with PageCrashed when the renderer crashes as the first input's bookkeeping runs, past the deadline", () =>
    Effect.gen(function*() {
      const { crash, page } = yield* crashingPage("whenTold")
      const run = yield* prepared(page, [click])
      const deadline = Monotonic.after(yield* Monotonic.now, 500)
      // The crash comes inside the step, as its input begins, and the bookkeeping holds the step past the deadline.
      const error = yield* Effect.flip(
        run.run(deadline, Effect.andThen(crash, Effect.sleep("700 millis")))
      )
      assert.strictEqual(error._tag, "PageCrashed")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.live("names the document the page was at when it crashed, after an earlier click took it on", () =>
    Effect.gen(function*() {
      const { page } = yield* crashingPage("secondRelease")
      const run = yield* prepared(page, [click, click])
      const error = yield* Effect.flip(run.run(Monotonic.after(yield* Monotonic.now, 3_000), Effect.void))
      assert.deepStrictEqual([error._tag, error._tag === "PageCrashed" ? error.url : ""], ["PageCrashed", second.url])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))
})
