// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Scheduler,
  Schema,
  Scope,
  Stream
} from "effect"
import { TestClock } from "effect/testing"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import { CdpTargetGone, CdpTimeout } from "../src/Errors.ts"
import * as Page from "../src/Page.ts"
import * as Targets from "../src/Targets.ts"
import { type Answer, makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"
import { persona } from "./Persona.ts"
import { hour, steppableWallClock } from "./SteppableClock.ts"

interface Script {
  /** The answer to Page.navigate; none leaves it unanswered. */
  readonly navigate?: object
  /**
   * How many attempts to read the HTML fail first, as when the page went on
   * to another document meanwhile: each such attempt's document node no
   * longer names a node, as `DOM.describeNode` then answers for it.
   */
  readonly staleReads?: number
  /**
   * How many attempts to read the HTML the browser refuses first with this
   * message, the document's node still naming its node.
   */
  readonly refusedReads?: { readonly count: number; readonly message: string }
  /** The nodes `DOM.querySelectorAll` matches, which the browser binds as it names them; none by default. */
  readonly matches?: ReadonlyArray<number>
  /** Methods left unanswered, for the test to answer. */
  readonly unanswered?: ReadonlyArray<string>
  /** How many requests for the page's history the browser refuses first, as before it has processed a commit. */
  readonly refusedHistories?: number
  /** What the browser refuses the page's history with; Chromium's refusal before it has processed a commit by default. */
  readonly historyRefusal?: string
  /** The code it refuses the page's history with; -32000 by default, as for the refusal before a commit. */
  readonly historyRefusalCode?: number
  /** The main frame's document as the frame tree reports it when asked, which the test may change meanwhile. */
  readonly document?: { loaderId: string; url: string }
}

/** The node a command's parameters name by its `nodeId`, if they name one. */
const nodeIdOf = (params: unknown) =>
  typeof params === "object" && params !== null && "nodeId" in params ? params.nodeId : undefined

/** Answers the commands of opening and reading a page, and navigates as the script says. */
const answers = (script: Script) => {
  let staleReads = script.staleReads ?? 0
  let refusedReads = script.refusedReads?.count ?? 0
  // The id of the current document's node, which each document the page goes on to gives anew.
  let documentNode = 1
  let refusedHistories = script.refusedHistories ?? 0
  return (command: SentCommand): Answer | undefined => {
    if (script.unanswered?.includes(command.method) === true) return undefined
    switch (command.method) {
      case "Page.getNavigationHistory":
        if (refusedHistories > 0) {
          refusedHistories -= 1
          return {
            error: {
              code: script.historyRefusalCode ?? -32000,
              message: script.historyRefusal ?? "Not attached to an active page"
            }
          }
        }
        return { result: { currentIndex: 0, entries: [] } }
      case "Target.createBrowserContext":
        return { result: { browserContextId: "C1" } }
      case "Target.createTarget":
        return { result: { targetId: "F1" } }
      case "Target.attachToTarget":
        return { result: { sessionId: "S1" } }
      case "Page.navigate":
        return script.navigate === undefined ? undefined : { result: script.navigate }
      case "Page.getFrameTree":
        return script.document === undefined
          ? { result: {} }
          : { result: { frameTree: { frame: { id: "F1", ...script.document } } } }
      case "DOM.getDocument":
        return { result: { root: { nodeId: documentNode } } }
      case "DOM.describeNode":
        return nodeIdOf(command.params) === documentNode
          ? { result: { node: { nodeId: documentNode, backendNodeId: 1, nodeType: 9, nodeName: "#document" } } }
          : { error: { code: -32000, message: "Could not find node with given id" } }
      case "DOM.querySelectorAll":
        return { result: { nodeIds: script.matches ?? [] } }
      case "DOM.getOuterHTML":
        // A node other than the document's is one the page took away, as is the document's once it goes on.
        if (nodeIdOf(command.params) !== documentNode) {
          return { error: { code: -32000, message: "Could not find node with given id" } }
        }
        if (staleReads > 0) {
          staleReads -= 1
          documentNode += 1
          return { error: { code: -32000, message: "Could not find node with given id" } }
        }
        if (refusedReads > 0) {
          refusedReads -= 1
          return { error: { code: -32000, message: script.refusedReads?.message ?? "" } }
        }
        return { result: { outerHTML: "<!DOCTYPE html><html><body>Hello</body></html>" } }
      default:
        return { result: {} }
    }
  }
}

const openPage = (script: Script = { navigate: { frameId: "F1", loaderId: "L1" } }) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser(answers(script))
    const connection = yield* Connection.make(browser.transport)
    const browserContext = yield* BrowserContext.make(connection)
    const page = yield* Page.open(browserContext)
    const emit = (method: string, params: object) => browser.emit(method, params, "S1")
    return {
      browser,
      connection,
      browserContext,
      page,
      lifecycle: (name: string, loaderId = "L1", frameId = "F1") =>
        emit("Page.lifecycleEvent", { frameId, loaderId, name, timestamp: 1 }),
      committed: (url: string, loaderId = "L1", frameId = "F1") =>
        emit("Page.frameNavigated", { frame: { id: frameId, loaderId, url }, type: "Navigation" }),
      responded: (url: string, status: number, loaderId = "L1", frameId = "F1") =>
        emit("Network.responseReceived", {
          requestId: loaderId,
          loaderId,
          timestamp: 1,
          type: "Document",
          response: { url, status },
          hasExtraInfo: false,
          frameId
        }),
      crashed: emit("Inspector.targetCrashed", {})
    }
  })

/** The DOM domain's commands the browser was sent that no test has taken yet, in order. */
const domCommands = (browser: FakeBrowser) =>
  Effect.map(browser.sentCommands, (sent) => sent.map(({ method }) => method).filter((m) => m.startsWith("DOM.")))

/** A read of the current document's matches for `p`. */
const queryParagraphs = (channel: Page.Page) =>
  Effect.gen(function*() {
    const { root } = yield* channel.send("DOM.getDocument", { depth: 0 })
    return yield* channel.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "p" })
  })

/**
 * A page at `https://a.test/` (`L1`), its response come, observed by its
 * document snapshot, with what tells its network idle: `sent` reports a
 * request of its, of the main frame (`F1`) unless told otherwise.
 */
const countingPage = Effect.gen(function*() {
  const document = { loaderId: "L1", url: "https://a.test/" }
  const { browser, lifecycle, page, responded } = yield* openPage({ document })
  const emit = (method: string, params: object) => browser.emit(method, params, "S1")
  const snapshot = yield* Page.observeDocument(page)
  yield* responded(document.url, 200, "L1")
  const sent = (requestId: string, method = "GET", loaderId = "L1", type = "Fetch", frameId = "F1", url?: string) =>
    emit("Network.requestWillBeSent", {
      requestId,
      loaderId,
      documentURL: document.url,
      request: { url: url ?? `https://a.test/data/${requestId}`, method, headers: {} },
      timestamp: 1,
      wallTime: 1,
      initiator: { type: "script" },
      type,
      frameId,
      redirectHasExtraInfo: false
    })
  return {
    emit,
    lifecycle,
    sent,
    idle: Effect.map(snapshot(), ({ networkIdle }) => networkIdle),
    quiet: Effect.map(snapshot(), ({ networkQuiet }) => networkQuiet),
    // After a snapshot, by whose answer the events the browser sent before it are taken.
    dataIdle: Effect.map(snapshot(), () => !snapshot.awaitingData("L1"))
  }
})

type FakeBrowser = Effect.Success<ReturnType<typeof makeFakeBrowser>>

/** Collects the methods sent up to and including the first with this method. */
const sentUntil = (browser: FakeBrowser, method: string) =>
  Effect.gen(function*() {
    const methods: Array<string> = []
    let command = yield* browser.nextSent
    while (command.method !== method) {
      methods.push(command.method)
      command = yield* browser.nextSent
    }
    return [...methods, method]
  })

/** The methods sent before the first with this method, and that command. */
const sentUpTo = (browser: FakeBrowser, method: string) =>
  Effect.gen(function*() {
    const methods: Array<string> = []
    let command = yield* browser.nextSent
    while (command.method !== method) {
      methods.push(command.method)
      command = yield* browser.nextSent
    }
    return { methods, command }
  })

/** A frame tree whose main frame is at this document. */
const frameOf = (loaderId: string, url: string) => ({ frameTree: { frame: { id: "F1", loaderId, url } } })

/**
 * A page's document snapshot, each of whose reads of the frame the test
 * answers by hand, so that each commit comes while the snapshot waits for the
 * response of the document it last read.
 */
const snapshotWaiting = Effect.gen(function*() {
  const { browser, page, committed, crashed } = yield* openPage({ unanswered: ["Page.getFrameTree"] })
  const observing = yield* Effect.forkChild(Page.observeDocument(page))
  const setUp = yield* browser.waitFor("Page.getFrameTree")
  yield* browser.reply({ id: setUp.id, result: frameOf("L1", "https://a.test/first"), sessionId: "S1" })
  const snapshot = yield* Fiber.join(observing)
  // Answers the snapshot's next read of the frame with this document, whose response has not been reported.
  const answer = (loaderId: string, url: string) =>
    Effect.gen(function*() {
      const read = yield* browser.waitFor("Page.getFrameTree")
      yield* browser.reply({ id: read.id, result: frameOf(loaderId, url), sessionId: "S1" })
    })
  return {
    browser,
    page,
    snapshot,
    answer,
    committed,
    crashed,
    waitForRead: Effect.asVoid(browser.waitFor("Page.getFrameTree")),
    emit: (method: string, params: object) => browser.emit(method, params, "S1")
  }
})

/**
 * A snapshot, with a yield after every operation, whose read of the frame is
 * answered with L1, and after `yields` more an event: a navigation's request
 * or L2's commit. Whether the snapshot had ended before the event, and what it
 * gave.
 */
const eventAfterRead = (yields: number, event: "request" | "commit") =>
  Effect.gen(function*() {
    const { snapshot, answer, committed, emit } = yield* snapshotWaiting
    const reading = yield* Effect.forkChild(
      snapshot().pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
    )
    // A frame with no web document, whose read waits for no response.
    yield* answer("L1", "about:blank")
    for (let yielded = 0; yielded < yields; yielded++) yield* Effect.yieldNow
    const ended = reading.pollUnsafe() !== undefined
    if (event === "commit") yield* committed("about:blank#second", "L2")
    else {
      yield* emit("Page.frameRequestedNavigation", {
        frameId: "F1",
        reason: "anchorClick",
        url: "https://a.test/second",
        disposition: "currentTab"
      })
    }
    // Any later read is answered with L2.
    yield* Effect.forkChild(Effect.forever(answer("L2", "about:blank#second")))
    return { ended, after: yield* Fiber.join(reading) }
  }).pipe(Effect.scoped)

const summary = (navigation: Page.Navigation) => ({
  url: navigation.url,
  status: navigation.response?.status,
  loaded: navigation.loaded,
  networkQuiet: navigation.networkQuiet
})

const maxWait = "30 seconds"

/** A `fetch()` of the main frame's (`F1`) document `L1`, sent as `requestId`. */
const fetchSent = (requestId: string) => ({
  requestId,
  loaderId: "L1",
  documentURL: "https://a.test/",
  request: { url: `https://a.test/data/${requestId}`, method: "GET", headers: {} },
  timestamp: 1,
  wallTime: 1,
  initiator: { type: "script" },
  type: "Fetch",
  frameId: "F1",
  redirectHasExtraInfo: false
})

/** The response to the `fetch()` `requestId`, as `fetchSent` sends it. */
const fetchAnswered = (requestId: string) => ({
  requestId,
  loaderId: "L1",
  timestamp: 1,
  type: "Fetch",
  response: { url: `https://a.test/data/${requestId}`, status: 200 },
  hasExtraInfo: false,
  frameId: "F1"
})

/**
 * The browser's report of a request of the page for `loaderId`'s document,
 * answered with a redirect when `redirectedFrom` names the URL redirected.
 */
const documentRequest = (loaderId: string, url: string, redirectedFrom?: string) => ({
  method: "Network.requestWillBeSent",
  params: {
    requestId: loaderId,
    loaderId,
    documentURL: url,
    request: { url },
    type: "Document",
    frameId: "F1",
    redirectHasExtraInfo: false,
    ...(redirectedFrom === undefined ? {} : { redirectResponse: { url: redirectedFrom, status: 302 } })
  }
})

/** The browser's report that it sent the request `requestId` on the wire. */
const sentOnTheWire = (requestId: string) => ({
  method: "Network.requestWillBeSentExtraInfo",
  params: { requestId, associatedCookies: [], headers: {}, connectTiming: { requestTime: 1 } }
})

/**
 * Whether a navigation with 10 seconds to wait comes back loaded, when the
 * browser answers 2 seconds in, the wall clock then steps by `stepMs`, and
 * the page loads `loadAfterMs` after the answer.
 */
const loadedAfterStep = (stepMs: number, loadAfterMs: number) =>
  Effect.gen(function*() {
    const { browser, committed, lifecycle, page, responded } = yield* openPage({})
    const { clock, step } = yield* steppableWallClock
    const fiber = yield* Effect.forkChild(
      Page.navigate(page, "https://a.test/", { maxWait: "10 seconds", until: "load" }).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
    )
    const command = yield* browser.waitFor("Page.navigate")
    yield* TestClock.adjust("2 seconds")
    step(stepMs)
    yield* browser.reply({ id: command.id, result: { frameId: "F1", loaderId: "L1" }, sessionId: "S1" })
    yield* responded("https://a.test/", 200)
    yield* committed("https://a.test/")
    yield* lifecycle("init")
    yield* TestClock.adjust(`${loadAfterMs} millis`)
    yield* lifecycle("load")
    return (yield* Fiber.join(fiber)).loaded
  })

/**
 * Whether the page's network counts as quiet within a wait of `waitMs`, when
 * its one request has just ended, the wall clock then steps by `stepMs`, and
 * the wait starts.
 */
const quietAfterStep = (stepMs: number, waitMs: number) =>
  Effect.gen(function*() {
    const { browser, page } = yield* openPage({ document: { loaderId: "L1", url: "https://a.test/" } })
    const { clock, step } = yield* steppableWallClock
    const waitForNetwork = yield* Page.observeNetwork(page).pipe(Effect.provideService(Clock.Clock, clock))
    const { method, params } = documentRequest("L1", "https://a.test/")
    yield* browser.emit(method, params, "S1")
    yield* TestClock.adjust("1 second")
    yield* browser.emit("Network.loadingFinished", { requestId: "L1", timestamp: 1, encodedDataLength: 0 }, "S1")
    yield* TestClock.adjust("1 millis")
    step(stepMs)
    const fiber = yield* Effect.forkChild(
      waitForNetwork(`${waitMs} millis`).pipe(Effect.provideService(Clock.Clock, clock))
    )
    yield* TestClock.adjust(`${waitMs} millis`)
    return yield* Fiber.join(fiber)
  })

/** Chrome's answer to a navigation that failed on its TLS handshake, or after it. */
const tlsFailure = { frameId: "F1", loaderId: "L1", errorText: "net::ERR_SSL_PROTOCOL_ERROR" }

/**
 * How long a navigation, held or not, given `wait`, takes to fail by the
 * test's clock when the browser answers it with `answer` and a busy renderer
 * answers no read of the page's frames, with its error. Once the navigation
 * has its answer, the clock moves by a command's whole time.
 */
const failedBehindBusyRenderer = (held: boolean, answer: object, wait: Duration.Input) =>
  Effect.gen(function*() {
    const { browser, page } = yield* openPage({ navigate: answer, unanswered: ["Page.getFrameTree"] })
    // Only its failure is read.
    const navigation: Effect.Effect<
      void,
      Effect.Error<ReturnType<typeof Page.navigate>> | Effect.Error<ReturnType<typeof Page.navigateHeld>>
    > = held
      ? Effect.asVoid(
        Page.navigateHeld(page, "https://a.test/", { maxWait: wait, maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      : Effect.asVoid(Page.navigate(page, "https://a.test/", { maxWait: wait }))
    const fiber = yield* Effect.forkChild(Effect.timed(Effect.flip(navigation)))
    yield* browser.waitFor("Page.navigate")
    yield* drain
    yield* TestClock.adjust(Connection.defaultTimeout)
    const [took, error] = yield* Fiber.join(fiber)
    return [Duration.toMillis(took), error] as const
  })

/** Whether a navigation that fails after the browser sent `reports` says a server may have read its request. */
const requestSentAfter = (reports: ReadonlyArray<{ readonly method: string; readonly params: object }>) =>
  Effect.gen(function*() {
    const { browser, page } = yield* openPage({})
    const fiber = yield* Effect.forkChild(Effect.flip(Page.navigate(page, "https://a.test/", { maxWait })))
    const command = yield* browser.waitFor("Page.navigate")
    for (const { method, params } of reports) yield* browser.emit(method, params, "S1")
    yield* browser.reply({ id: command.id, result: tlsFailure, sessionId: "S1" })
    const error = yield* Fiber.join(fiber)
    return error._tag === "NavigationError" ? error.requestSent : undefined
  })

/**
 * Whether a failed navigation says a server may have read its request when the
 * browser reports writing it after its answer, just before it answers the
 * `nth` command the driver sends after that.
 */
const requestSentReportedBefore = (nth: number) =>
  Effect.gen(function*() {
    const { browser, page } = yield* openPage({ unanswered: ["Browser.getVersion"] })
    const fiber = yield* Effect.forkChild(Effect.flip(Page.navigate(page, "https://a.test/", { maxWait })))
    const command = yield* browser.waitFor("Page.navigate")
    yield* browser.reply({ id: command.id, result: tlsFailure, sessionId: "S1" })
    const { method, params } = sentOnTheWire("L1")
    yield* Effect.forkChild(Effect.gen(function*() {
      for (let answered = 1;; answered++) {
        const next = yield* browser.waitFor("Browser.getVersion")
        if (answered === nth) yield* browser.emit(method, params, "S1")
        yield* browser.reply({ id: next.id, result: {}, sessionId: "S1" })
      }
    }))
    const error = yield* Fiber.join(fiber)
    return error._tag === "NavigationError" ? error.requestSent : undefined
  })

describe("Page.open's dialogs", () => {
  it.effect("answers each dialog after its own wait, drawn as it opens, so that one's wait holds no other's answer", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ navigate: { frameId: "F1", loaderId: "L1" } }))
      const connection = yield* Connection.make(browser.transport)
      // The waits the dialogs get, in the order they open.
      const waits = [400, 400, 0]
      yield* Page.open(yield* BrowserContext.make(connection), {
        dialogWait: Effect.sync(() => waits.shift() ?? 0)
      })
      for (const message of ["one", "two", "three"]) {
        yield* browser.emit("Page.javascriptDialogOpening", {
          url: "http://example.com/",
          frameId: "F1",
          message,
          type: "alert",
          hasBrowserHandler: false,
          defaultPrompt: ""
        }, "S1")
      }
      const answered = yield* browser.waitFor("Page.handleJavaScriptDialog").pipe(Effect.forkScoped)
      // The third, which waits nothing, is answered before either wait of 400 ms has passed.
      yield* TestClock.adjust("1 millis")
      // The fibers that read the events and answer them, given their turns, with the clock still.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))
      assert.isDefined(answered.pollUnsafe())
      assert.deepStrictEqual(waits, [])
    }))
})

/** An alert's or a confirm's opening, as the browser reports it. */
const opening = (type: "alert" | "confirm") => ({
  url: "http://example.com/",
  frameId: "F1",
  message: type,
  type,
  hasBrowserHandler: false,
  defaultPrompt: ""
})

/** Lets every fiber that can run take its turns, as the module's do once an event arrives. */
const drain = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))

/** The clock `base`, but for the members `except` gives. */
const clockExcept = (base: Clock.Clock, except: Partial<Clock.Clock>): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeMillis: base.currentTimeMillis,
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: base.monotonicTimeNanos,
  sleep: (duration) => base.sleep(duration),
  ...except
})

describe("Page's dialogs, further", () => {
  it.effect("answers a dialog only once its whole wait has passed, should the timer wake early", () =>
    Effect.gen(function*() {
      // The test's clock, but for the first sleep once armed, which wakes at once.
      const turned = yield* Clock.Clock
      let armed = false
      const early = clockExcept(turned, {
        sleep: (duration) => {
          if (!armed) return turned.sleep(duration)
          armed = false
          return Effect.void
        }
      })
      let answered = 0
      const script = answers({ navigate: { frameId: "F1", loaderId: "L1" } })
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Page.handleJavaScriptDialog") answered += 1
        return script(command)
      })
      const connection = yield* Connection.make(browser.transport)
      yield* Page.open(yield* BrowserContext.make(connection), { dialogWait: Effect.succeed(100) }).pipe(
        Effect.provideService(Clock.Clock, early)
      )
      armed = true
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* drain
      yield* TestClock.adjust("99 millis")
      yield* drain
      // The timer woke at once, and slept again for the rest.
      assert.strictEqual(answered, 0)
      yield* TestClock.adjust("1 millis")
      yield* drain
      assert.strictEqual(answered, 1)
    }))

  it.effect("sends no answer whose dialog closed while the answer waited to go to the transport", () =>
    Effect.gen(function*() {
      // The test's clock, but for its next read of the time once armed, which waits on `go`: the connection's read
      // right before it hands a command to the transport, so that the alert's answer is held there.
      const turned = yield* Clock.Clock
      const go = yield* Deferred.make<void>()
      const hold = { armed: false, holding: false }
      const gated = clockExcept(turned, {
        currentTimeMillis: Effect.suspend(() => {
          if (!hold.armed) return turned.currentTimeMillis
          hold.armed = false
          hold.holding = true
          return Effect.andThen(Deferred.await(go), turned.currentTimeMillis)
        })
      })
      const answered: Array<unknown> = []
      const script = answers({ navigate: { frameId: "F1", loaderId: "L1" } })
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Page.handleJavaScriptDialog") answered.push(command.params)
        return script(command)
      })
      const connection = yield* Connection.make(browser.transport)
      yield* Page.open(yield* BrowserContext.make(connection), { dialogWait: Effect.succeed(100) }).pipe(
        Effect.provideService(Clock.Clock, gated)
      )
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* drain
      // The alert's wait ends, and its answer is held right before the transport.
      hold.armed = true
      yield* TestClock.adjust("100 millis")
      while (!hold.holding) yield* Effect.yieldNow
      // The alert closes, and a confirm opens, while its answer waits there; then the answer goes on.
      yield* browser.emit("Page.javascriptDialogClosed", { frameId: "F1", result: true, userInput: "" }, "S1")
      yield* browser.emit("Page.javascriptDialogOpening", opening("confirm"), "S1")
      yield* drain
      yield* Deferred.succeed(go, undefined)
      yield* drain
      // The alert's answer, which would accept the confirm, is not sent.
      assert.deepStrictEqual(answered, [])
    }))

  it.effect("leaves unanswered a dialog that closed before its wait ended, and answers the next its own way", () =>
    Effect.gen(function*() {
      const accepts: Array<unknown> = []
      const script = answers({ navigate: { frameId: "F1", loaderId: "L1" } })
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Page.handleJavaScriptDialog") {
          const params: unknown = command.params
          accepts.push(typeof params === "object" && params !== null && "accept" in params ? params.accept : undefined)
        }
        return script(command)
      })
      const connection = yield* Connection.make(browser.transport)
      yield* Page.open(yield* BrowserContext.make(connection), { dialogWait: Effect.succeed(400) })
      // An alert, which the browser closes before its wait ends, as when the page goes on, and then a confirm.
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* browser.emit("Page.javascriptDialogClosed", { frameId: "F1", result: true, userInput: "" }, "S1")
      yield* browser.emit("Page.javascriptDialogOpening", opening("confirm"), "S1")
      yield* drain
      yield* TestClock.adjust("400 millis")
      yield* drain
      // The alert's answer, which would accept, is not sent to the confirm; the confirm's own dismisses it.
      assert.deepStrictEqual(accepts, [false])
    }))

  it.effect("leaves a dialog unanswered that closed while the answers' stream was still on another's wait", () =>
    Effect.gen(function*() {
      const sentAnswers: Array<readonly [string, unknown]> = []
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Page.handleJavaScriptDialog") {
          const params: unknown = command.params
          sentAnswers.push([
            command.sessionId ?? "",
            typeof params === "object" && params !== null && "accept" in params ? params.accept : undefined
          ])
        }
        return command.method === "Target.createBrowserContext"
          ? { result: { browserContextId: "C1" } }
          : { result: {} }
      })
      const connection = yield* Connection.make(browser.transport)
      // S1's alert waits 100 ms; S2's wait takes 1 s to draw, which holds the answers' stream meanwhile.
      let drawn = 0
      const wait = Effect.suspend(() => {
        drawn += 1
        return drawn === 1
          ? Effect.succeed(100)
          : drawn === 2
          ? Effect.as(Effect.sleep("1 second"), 0)
          : Effect.succeed(0)
      })
      const dialogs = yield* Page.answerPopUpDialogs(
        yield* Targets.make(connection),
        yield* BrowserContext.make(connection),
        wait
      )
      yield* dialogs.add("S1")
      yield* dialogs.add("S2")
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S2")
      // S1's alert closes, and a confirm opens, while S2's wait is still being drawn.
      yield* browser.emit("Page.javascriptDialogClosed", { frameId: "F1", result: true, userInput: "" }, "S1")
      yield* browser.emit("Page.javascriptDialogOpening", opening("confirm"), "S1")
      yield* drain
      yield* TestClock.adjust("100 millis")
      yield* drain
      // The alert's answer, which would accept, is not sent: the confirm is open now.
      assert.deepStrictEqual(sentAnswers, [])
      yield* TestClock.adjust("1 second")
      yield* drain
      assert.deepStrictEqual(sentAnswers.toSorted(([first], [second]) => first.localeCompare(second)), [["S1", false], [
        "S2",
        true
      ]])
    }))

  it.effect("stops answering a page's dialogs once the page has closed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Target.createBrowserContext"
          ? { result: { browserContextId: "C1" } }
          : command.method === "Target.createTarget"
          ? { result: { targetId: "F1" } }
          : command.method === "Target.attachToTarget"
          ? { result: { sessionId: "S1" } }
          : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const browserContext = yield* BrowserContext.make(connection)
      let drawn = 0
      const dialogs = yield* Page.answerPopUpDialogs(
        yield* Targets.make(connection),
        browserContext,
        Effect.sync(() => {
          drawn += 1
          return 0
        })
      )
      const pageScope = yield* Scope.make()
      yield* Scope.provide(Page.open(browserContext, { dialogs }), pageScope)
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* drain
      assert.strictEqual(drawn, 1)
      yield* Scope.close(pageScope, Exit.void)
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* drain
      // The closed page's dialog takes no wait of the Session's.
      assert.strictEqual(drawn, 1)
    }))

  it.effect("sends no answer still waiting once its page has closed, to the dialog then open or any other", () =>
    Effect.gen(function*() {
      const sentAnswers: Array<unknown> = []
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Page.handleJavaScriptDialog") sentAnswers.push(command.params)
        return command.method === "Target.createBrowserContext"
          ? { result: { browserContextId: "C1" } }
          : command.method === "Target.createTarget"
          ? { result: { targetId: "F1" } }
          : command.method === "Target.attachToTarget"
          ? { result: { sessionId: "S1" } }
          : { result: {} }
      })
      const connection = yield* Connection.make(browser.transport)
      const browserContext = yield* BrowserContext.make(connection)
      const dialogs = yield* Page.answerPopUpDialogs(
        yield* Targets.make(connection),
        browserContext,
        Effect.succeed(100)
      )
      const pageScope = yield* Scope.make()
      yield* Scope.provide(Page.open(browserContext, { dialogs }), pageScope)
      yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), "S1")
      yield* drain
      // The page closes while its alert waits; the alert then closes, and a confirm opens, as the page goes.
      yield* Scope.close(pageScope, Exit.void)
      yield* browser.emit("Page.javascriptDialogClosed", { frameId: "F1", result: true, userInput: "" }, "S1")
      yield* browser.emit("Page.javascriptDialogOpening", opening("confirm"), "S1")
      yield* drain
      yield* TestClock.adjust("100 millis")
      yield* drain
      // The alert's answer, which would accept the confirm, is not sent.
      assert.deepStrictEqual(sentAnswers, [])
    }))

  it.effect("takes the dialogs' waits in the order the browser opened them, whichever target opened each", () =>
    Effect.gen(function*() {
      for (const [first, second] of [["S1", "S2"], ["S2", "S1"]] as const) {
        const answered: Array<string> = []
        const browser = yield* makeFakeBrowser((command) => {
          if (command.method === "Page.handleJavaScriptDialog") answered.push(command.sessionId ?? "")
          return command.method === "Target.createBrowserContext"
            ? { result: { browserContextId: "C1" } }
            : { result: {} }
        })
        const connection = yield* Connection.make(browser.transport)
        const targets = yield* Targets.make(connection)
        const waits = [50, 0]
        const dialogs = yield* Page.answerPopUpDialogs(
          targets,
          yield* BrowserContext.make(connection),
          Effect.sync(() => waits.shift() ?? 0)
        )
        yield* dialogs.add("S1")
        yield* dialogs.add("S2")
        yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), first)
        yield* browser.emit("Page.javascriptDialogOpening", opening("alert"), second)
        yield* drain
        yield* TestClock.adjust("1 millis")
        yield* drain
        // The first to open takes the first wait, of 50 ms; the second, which waits nothing, is answered first.
        assert.deepStrictEqual(answered, [second], first)
        yield* TestClock.adjust("50 millis")
        yield* drain
        assert.deepStrictEqual(answered, [second, first], first)
      }
    }))
})

/**
 * The test's clock, but for a sleep of `duration`, which ends only when
 * `gate` opens: a wait's time, ended at the step a test chooses.
 */
const gatedSleep = (base: Clock.Clock, duration: Duration.Duration, gate: Deferred.Deferred<void>) =>
  clockExcept(base, {
    sleep: (slept) =>
      Duration.toMillis(slept) === Duration.toMillis(duration) ? Deferred.await(gate) : base.sleep(slept)
  })

/**
 * How a navigation to a page that closes ends, when the navigation's time
 * runs out in the step the connection reads the page's end, the navigation
 * yielding after every step: `answered`, the browser answers the navigation
 * and the page commits first, so that its time runs out as it waits for the
 * load; otherwise its time runs out as it waits for the answer. `thenClosed`,
 * the connection closes right after, before the navigation has ended.
 */
const navigationEndedAsTimeRunsOut = (answered: boolean, thenClosed = false) =>
  Effect.gen(function*() {
    const { browser, committed, connection, lifecycle, page, responded } = yield* openPage({
      navigate: { frameId: "F1", loaderId: "L1" },
      unanswered: answered ? ["Page.getFrameTree"] : ["Page.getFrameTree", "Page.navigate"]
    })
    // A time no command's own timeout shares, so that the gate holds the navigation's alone.
    const navigationTime = Duration.seconds(7)
    const gate = yield* Deferred.make<void>()
    // Opened as the connection reads the page's end, in that same step, once the end is recorded.
    yield* connection.observe(["Target.detachedFromTarget"], () => Deferred.doneUnsafe(gate, Exit.void))
    const fiber = yield* Effect.forkChild(
      Effect.result(Page.navigate(page, "https://a.test/", { maxWait: navigationTime, until: "load" })).pipe(
        Effect.provideService(Clock.Clock, gatedSleep(yield* Clock.Clock, navigationTime, gate)),
        Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
      )
    )
    yield* browser.waitFor("Page.navigate")
    if (answered) {
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
    }
    yield* drain
    yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
    if (thenClosed) yield* browser.close
    const ended = yield* Fiber.join(fiber)
    return Result.isFailure(ended) ? ended.failure : summary(ended.success)
  })

describe("Page.navigate", () => {
  it.effect("waits for the document to load and the network to go quiet", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage()
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      yield* lifecycle("load")
      yield* lifecycle("networkAlmostIdle")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://a.test/",
        status: 200,
        loaded: true,
        networkQuiet: true
      })
    }))

  it.effect(
    "settles once the page has loaded and none of its requests has counted for half a second, though Chrome never calls its network almost idle",
    () =>
      Effect.gen(function*() {
        const { browser, committed, lifecycle, page, responded } = yield* openPage()
        const emit = (method: string, params: object) => browser.emit(method, params, "S1")
        const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
        yield* browser.waitFor("Page.navigate")
        yield* responded("https://a.test/", 200)
        yield* committed("https://a.test/")
        yield* lifecycle("init")
        // Three bodies the page never reads, which Chrome counts in flight for good: more than the two it allows.
        for (const requestId of ["R1", "R2", "R3"]) {
          yield* emit("Network.requestWillBeSent", fetchSent(requestId))
          yield* emit("Network.responseReceived", fetchAnswered(requestId))
        }
        yield* lifecycle("load")
        yield* drain
        // Each stops counting a second after its response, and the network is idle half a second later.
        yield* TestClock.adjust("1499 millis")
        yield* drain
        assert.isUndefined(fiber.pollUnsafe())
        yield* TestClock.adjust("51 millis")
        assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
          url: "https://a.test/",
          status: 200,
          loaded: true,
          networkQuiet: true
        })
      })
  )

  it.effect(
    "waits for the data a load handler asks for, though none of the page's requests counted at its load, as when a frame held it",
    () =>
      Effect.gen(function*() {
        const { browser, committed, lifecycle, page, responded } = yield* openPage()
        const emit = (method: string, params: object) => browser.emit(method, params, "S1")
        const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
        yield* browser.waitFor("Page.navigate")
        yield* responded("https://a.test/", 200)
        yield* committed("https://a.test/")
        yield* lifecycle("init")
        yield* lifecycle("load")
        yield* drain
        yield* TestClock.adjust("10 millis")
        yield* emit("Network.requestWillBeSent", fetchSent("R1"))
        yield* drain
        // Its answer comes nine seconds later: the navigation waits for it, and for half a second after it.
        yield* TestClock.adjust("9 seconds")
        yield* drain
        assert.isUndefined(fiber.pollUnsafe())
        yield* emit("Network.responseReceived", fetchAnswered("R1"))
        yield* emit("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 0 })
        yield* drain
        yield* TestClock.adjust("499 millis")
        yield* drain
        assert.isUndefined(fiber.pollUnsafe())
        yield* TestClock.adjust("51 millis")
        assert.strictEqual(summary(yield* Fiber.join(fiber)).networkQuiet, true)
      })
  )

  it.effect("settles when Chrome calls the network almost idle, though a request of the page's has no answer yet", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage()
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      // A request the site never answers, which the count holds until its answer.
      yield* browser.emit("Network.requestWillBeSent", fetchSent("R1"), "S1")
      yield* lifecycle("load")
      yield* drain
      yield* TestClock.adjust("10 seconds")
      yield* drain
      assert.isUndefined(fiber.pollUnsafe())
      yield* lifecycle("networkAlmostIdle")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://a.test/",
        status: 200,
        loaded: true,
        networkQuiet: true
      })
    }))

  it.effect("fails with the connection's own closing when it closes on a defect while the page loads", () =>
    Effect.gen(function*() {
      const { browser, committed, page } = yield* openPage()
      // An observer whose handler throws on the page's commit, as one that cannot read an event would.
      yield* page.observe(["Page.frameNavigated"], () => {
        throw new Error("An event it cannot read")
      })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      )
      yield* browser.waitFor("Page.navigate")
      yield* committed("https://a.test/")
      const error = yield* Fiber.join(fiber)
      // The driver's own failure, as the connection says it closed, not the browser's.
      assert.deepStrictEqual([error._tag, error._tag === "CdpConnectionClosed" ? error.defect : undefined], [
        "CdpConnectionClosed",
        true
      ])
    }))

  it.effect("fails with PageCrashed at once when the renderer crashes before the browser answers the navigation", () =>
    Effect.gen(function*() {
      const { browser, crashed, page } = yield* openPage({ unanswered: ["Page.navigate"] })
      const fiber = yield* Effect.forkChild(Effect.flip(Page.navigate(page, "https://a.test/", { maxWait })))
      yield* browser.waitFor("Page.navigate")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "PageCrashed")
    }))

  it.effect("ends a held navigation with PageCrashed at once when the renderer crashes before anything is held", () =>
    Effect.gen(function*() {
      const { browser, crashed, page } = yield* openPage({ unanswered: ["Page.navigate"] })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigateHeld(page, "https://a.test/", { maxWait, maxBodyBytes: Page.BodyBytes.make(1024) }))
      )
      yield* browser.waitFor("Page.navigate")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "PageCrashed")
    }))

  it.effect("ends a held navigation at once with CdpTargetGone when the page closes before anything is held", () =>
    Effect.gen(function*() {
      const { browser, connection, page } = yield* openPage({ unanswered: ["Page.navigate", "Page.getFrameTree"] })
      // Timed by the test's clock, which moves only once the page has closed: an end at once takes none of it.
      const fiber = yield* Effect.forkChild(
        Effect.timed(
          Effect.flip(Page.navigateHeld(page, "https://a.test/", { maxWait, maxBodyBytes: Page.BodyBytes.make(1024) }))
        )
      )
      yield* browser.waitFor("Page.navigate")
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      // Answered after the detach, so that the connection has read it; then what follows it runs.
      yield* connection.send("Browser.getVersion")
      yield* drain
      yield* TestClock.adjust(maxWait)
      const [took, error] = yield* Fiber.join(fiber)
      // The held responses' end and the navigation's command give the same error, whichever comes first.
      assert.deepStrictEqual([Duration.toMillis(took), error], [0, new CdpTargetGone({ method: "Page.navigate" })])
    }))

  it.effect("ends a held navigation with PageCrashed when the renderer crashes after its response is held", () =>
    Effect.gen(function*() {
      const { browser, crashed, page } = yield* openPage({
        unanswered: ["Page.navigate", "Fetch.takeResponseBodyAsStream", "IO.read"]
      })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigateHeld(page, "https://a.test/", { maxWait, maxBodyBytes: Page.BodyBytes.make(1024) }))
      )
      yield* browser.waitFor("Page.navigate")
      // The document's response, held, read and failed; the browser then owes the navigation's answer.
      yield* browser.emit("Fetch.requestPaused", {
        requestId: "R1",
        request: { url: "https://a.test/", method: "GET", headers: {} },
        frameId: "F1",
        resourceType: "Document",
        responseStatusCode: 200,
        responseHeaders: []
      }, "S1")
      // Its body read as a stream, as a held body is, up to its bound.
      const stream = yield* browser.waitFor("Fetch.takeResponseBodyAsStream")
      yield* browser.reply({ id: stream.id, result: { stream: "H1" }, sessionId: "S1" })
      const read = yield* browser.waitFor("IO.read")
      yield* browser.reply({
        id: read.id,
        result: { data: Buffer.from("Hello").toString("base64"), base64Encoded: true, eof: true },
        sessionId: "S1"
      })
      yield* browser.waitFor("Fetch.failRequest")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "PageCrashed")
    }))

  it.effect("fails with PageCrashed when the renderer crashes as the page's history is read after its load", () =>
    Effect.gen(function*() {
      const { browser, committed, crashed, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        unanswered: ["Page.getNavigationHistory"]
      })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      )
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("load")
      // Loaded: the browser is asked for the page's history, which this stand-in leaves unanswered, as a browser
      // could once the renderer has gone; the crash ends the wait.
      yield* browser.waitFor("Page.getNavigationHistory")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "PageCrashed")
    }))

  it.effect("stops at the load event when asked to", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage()
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      // A request the site has not answered, so that the network is not quiet at the load.
      yield* browser.emit("Network.requestWillBeSent", fetchSent("R1"), "S1")
      yield* lifecycle("load")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://a.test/",
        status: 200,
        loaded: true,
        networkQuiet: false
      })
    }))

  it.live("returns once the browser answers the page's own commands for the new document", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        refusedHistories: 2
      })
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      // The new renderer's load event, before the browser has processed the commit.
      yield* lifecycle("load")
      assert.isTrue(summary(yield* Fiber.join(fiber)).loaded)
      assert.deepStrictEqual(yield* page.send("Page.getNavigationHistory"), { currentIndex: 0, entries: [] })
    }))

  it.effect("returns the loaded page after two seconds when the browser keeps refusing the page's own commands", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        refusedHistories: Number.POSITIVE_INFINITY
      })
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      // A request the site has not answered, so that the network is not quiet at the load.
      yield* browser.emit("Network.requestWillBeSent", fetchSent("R1"), "S1")
      yield* lifecycle("load")
      yield* browser.waitFor("Page.getNavigationHistory")
      yield* TestClock.adjust("1999 millis")
      assert.isUndefined(fiber.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://a.test/",
        status: 200,
        loaded: true,
        networkQuiet: false
      })
    }))

  it.effect("returns the loaded page at once when the browser refuses its history for another reason", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        refusedHistories: Number.POSITIVE_INFINITY,
        historyRefusal: "Command can only be executed on top-level targets"
      })
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      yield* lifecycle("load")
      // The test clock never moves, so waiting to ask again would never end.
      assert.isTrue(summary(yield* Fiber.join(fiber)).loaded)
    }))

  it.effect("fails with CdpTargetGone when the page has gone by the time it asks for the page's history", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        refusedHistories: Number.POSITIVE_INFINITY,
        historyRefusalCode: -32001,
        historyRefusal: "Session with given id not found."
      })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigate(page, "https://a.test/", { maxWait, until: "load" }))
      )
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      yield* lifecycle("load")
      assert.deepStrictEqual(yield* Fiber.join(fiber), new CdpTargetGone({ method: "Page.getNavigationHistory" }))
    }))

  it.effect("gives the browser the page a navigation arrives from and its policy, and no referrer without one", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({})
      yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait, referrer: "https://b.test/results" }))
      assert.deepStrictEqual((yield* browser.waitFor("Page.navigate")).params, {
        url: "https://a.test/",
        referrer: "https://b.test/results"
      })
      yield* Effect.forkChild(
        Page.navigate(page, "http://a.test/", { maxWait, referrer: "https://b.test/", referrerPolicy: "origin" })
      )
      assert.deepStrictEqual((yield* browser.waitFor("Page.navigate")).params, {
        url: "http://a.test/",
        referrer: "https://b.test/",
        referrerPolicy: "origin"
      })
      yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
      assert.deepStrictEqual((yield* browser.waitFor("Page.navigate")).params, { url: "https://a.test/" })
    }))

  it.effect("follows a scripted redirect to the final document", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage()
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/start", { maxWait }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/start", 200)
      yield* committed("https://a.test/start")
      yield* lifecycle("init")
      yield* lifecycle("DOMContentLoaded")
      // The page's script navigates before it has loaded.
      yield* lifecycle("init", "L2")
      yield* responded("https://a.test/final", 201, "L2")
      yield* committed("https://a.test/final", "L2")
      // Late events of the first document change nothing.
      yield* lifecycle("load")
      yield* lifecycle("networkAlmostIdle")
      yield* lifecycle("load", "L2")
      yield* lifecycle("networkAlmostIdle", "L2")
      const navigation = yield* Fiber.join(fiber)
      assert.deepStrictEqual(summary(navigation), {
        url: "https://a.test/final",
        status: 201,
        loaded: true,
        networkQuiet: true
      })
      // The loader of the document the navigation ended on, the script's.
      assert.strictEqual(navigation.loaderId, "L2")
    }))

  it.effect("ignores the events of other frames", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage()
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      yield* responded("https://ads.test/frame", 500, "L9", "F2")
      yield* committed("https://ads.test/frame", "L9", "F2")
      yield* lifecycle("load", "L9", "F2")
      yield* lifecycle("networkAlmostIdle", "L9", "F2")
      yield* lifecycle("load")
      yield* lifecycle("networkAlmostIdle")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://a.test/",
        status: 200,
        loaded: true,
        networkQuiet: true
      })
    }))

  it.effect("returns an HTTP error without a body as a navigation with its status", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1", errorText: "net::ERR_HTTP_RESPONSE_CODE_FAILURE" }
      })
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 403)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      yield* lifecycle("load")
      yield* lifecycle("networkAlmostIdle")
      assert.strictEqual((yield* Fiber.join(fiber)).response?.status, 403)
    }))

  it.live("returns what the page reached when it does not settle in time", () =>
    Effect.gen(function*() {
      const { browser, committed, lifecycle, page, responded } = yield* openPage()
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait: "300 millis" }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      // A request the site has not answered, so that the network is not quiet at the load.
      yield* browser.emit("Network.requestWillBeSent", fetchSent("R1"), "S1")
      yield* lifecycle("load")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://a.test/",
        status: 200,
        loaded: true,
        networkQuiet: false
      })
    }))

  it.effect("gives up on a server that never answers, and stops loading", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({})
      const fiber = yield* Effect.forkChild(Page.navigate(page, "https://slow.test/", { maxWait: "10 seconds" }))
      yield* browser.waitFor("Page.navigate")
      yield* TestClock.adjust("10 seconds")
      assert.deepStrictEqual(summary(yield* Fiber.join(fiber)), {
        url: "https://slow.test/",
        status: undefined,
        loaded: false,
        networkQuiet: false
      })
      yield* browser.waitFor("Page.stopLoading")
    }))

  it.effect("waits for the page to settle for what is left of its time, whichever way the wall clock steps", () =>
    Effect.gen(function*() {
      // The browser answers 2 seconds into 10, so 8 are left for the page to load in.
      for (const stepMs of [0, -hour, hour]) {
        assert.isTrue(yield* loadedAfterStep(stepMs, 7_900), `a step of ${stepMs} ms, loaded at 7.9 s`)
        assert.isFalse(yield* loadedAfterStep(stepMs, 8_100), `a step of ${stepMs} ms, loaded at 8.1 s`)
      }
    }))

  it.effect("fails when the page crashes", () =>
    Effect.gen(function*() {
      const { browser, committed, crashed, lifecycle, page } = yield* openPage()
      const fiber = yield* Effect.forkChild(Effect.flip(Page.navigate(page, "https://a.test/", { maxWait })))
      yield* browser.waitFor("Page.navigate")
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "PageCrashed")
    }))

  it.effect("fails at once with CdpTargetGone when the page closes while its load is waited for", () =>
    Effect.gen(function*() {
      // The browser answers no read of the page's frame, so that a navigation that asked the browser why the
      // page's events ended would get no answer.
      const { browser, committed, connection, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        unanswered: ["Page.getFrameTree"]
      })
      // Timed by the test's clock, which moves only once the page has closed: an end at once takes none of it.
      const fiber = yield* Effect.forkChild(
        Effect.timed(Effect.result(Page.navigate(page, "https://a.test/", { maxWait, until: "load" })))
      )
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      yield* lifecycle("init")
      // The page closes before its load event, as a script's `window.close()` or the browser can close it.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      // Answered after the detach, so that the connection has read it; then what follows it runs.
      yield* connection.send("Browser.getVersion")
      yield* drain
      yield* TestClock.adjust(maxWait)
      const [took, ended] = yield* Fiber.join(fiber)
      // Before the fix, the wait went on to `maxWait` and gave the page as not loaded.
      assert.deepStrictEqual(
        [Duration.toMillis(took), Result.isFailure(ended) ? ended.failure : summary(ended.success)],
        [0, new CdpTargetGone({ method: "Page.navigate" })]
      )
    }))

  it.effect("fails at once with CdpTargetGone when the page closes behind events its wait has yet to read", () =>
    Effect.gen(function*() {
      const { browser, committed, connection, lifecycle, page, responded } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        unanswered: ["Page.getFrameTree"]
      })
      // Timed by the test's clock, which moves only once the page has closed: an end at once takes none of it.
      const fiber = yield* Effect.forkChild(
        Effect.timed(Effect.result(Page.navigate(page, "https://a.test/", { maxWait, until: "load" })))
      )
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* committed("https://a.test/")
      // Many of the page's events, of a frame of its own, which the wait reads one by one after the connection has
      // read them all.
      for (let event = 0; event < 500; event++) yield* lifecycle("DOMContentLoaded", "L9", "F9")
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      // Answered after the detach, so that the connection has read it; the wait's reader is let fall behind.
      yield* connection.send("Browser.getVersion")
      yield* TestClock.adjust(maxWait)
      const [took, ended] = yield* Fiber.join(fiber)
      // Before, the wait learned the page's end only once its reader had read every event before it.
      assert.deepStrictEqual(
        [Duration.toMillis(took), Result.isFailure(ended) ? ended.failure : summary(ended.success)],
        [0, new CdpTargetGone({ method: "Page.navigate" })]
      )
    }))

  it.effect("keeps the page's end, not the connection's later close, when its time runs out between them", () =>
    Effect.gen(function*() {
      // Before, a navigation whose time ran out asked anew why its page ended, and took the later close for it.
      for (const answered of [true, false]) {
        assert.deepStrictEqual(
          yield* navigationEndedAsTimeRunsOut(answered, true),
          new CdpTargetGone({ method: "Page.navigate" }),
          answered ? "waiting for the load" : "waiting for the answer"
        )
      }
    }))

  it.effect("fails with CdpTargetGone when its time runs out in the step the connection reads the page's end, as it waits for the load", () =>
    Effect.gen(function*() {
      // Before, the time won, and the navigation came back as not loaded.
      assert.deepStrictEqual(yield* navigationEndedAsTimeRunsOut(true), new CdpTargetGone({ method: "Page.navigate" }))
    }))

  it.effect("fails with CdpTargetGone when its time runs out in the step the connection reads the page's end, as it waits for the answer", () =>
    Effect.gen(function*() {
      // Before, the time won, and the navigation came back as one the server never answered.
      assert.deepStrictEqual(yield* navigationEndedAsTimeRunsOut(false), new CdpTargetGone({ method: "Page.navigate" }))
    }))

  it.effect("fails when the connection closes while the page loads", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage()
      const fiber = yield* Effect.forkChild(Effect.flip(Page.navigate(page, "https://a.test/", { maxWait })))
      yield* browser.waitFor("Page.navigate")
      yield* browser.close
      assert.strictEqual((yield* Fiber.join(fiber))._tag, "CdpConnectionClosed")
    }))

  it.effect("runs onNavigating once the connection takes the navigation's command, and never on one closed before", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage()
      const asked: Array<string> = []
      const onNavigating = Effect.sync(() => asked.push("https://a.test/"))
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigate(page, "https://a.test/", { maxWait, onNavigating }))
      )
      yield* browser.waitFor("Page.navigate")
      yield* browser.close
      yield* Fiber.join(fiber)
      assert.deepStrictEqual(asked, ["https://a.test/"])
      // The connection closed, as when the browser has gone: no command reaches it, and the page was never asked for.
      const error = yield* Effect.flip(Page.navigate(page, "https://b.test/", { maxWait, onNavigating }))
      assert.strictEqual(error._tag, "CdpConnectionClosed")
      assert.deepStrictEqual(asked, ["https://a.test/"])
    }))

  it.effect("asks for no held page while the browser has not enabled interception, and gives up at a caller's cutoff", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        unanswered: ["Fetch.enable"]
      })
      const asked: Array<string> = []
      const onNavigating = Effect.sync(() => asked.push("https://a.test/"))
      // A caller's cutoff of 5 seconds, within the hold's 10.
      const fiber = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "10 seconds",
          onNavigating,
          maxBodyBytes: Page.BodyBytes.make(1024)
        }).pipe(Effect.timeoutOption("5 seconds"))
      )
      const enable = yield* browser.waitFor("Fetch.enable")
      yield* TestClock.adjust("5 seconds")
      // Ended at the cutoff, and the hold released, before the browser answers.
      yield* settle(() => fiber.pollUnsafe() !== undefined)
      assert.isDefined(fiber.pollUnsafe())
      yield* browser.waitFor("Fetch.disable")
      yield* browser.reply({ id: enable.id, result: {}, sessionId: "S1" })
      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)))
      // The page was never asked for.
      assert.deepStrictEqual(asked, [])
    }))

  it.effect("fails with the browser's reason when the page cannot load", () =>
    Effect.gen(function*() {
      const { page } = yield* openPage({ navigate: { frameId: "F1", errorText: "net::ERR_NAME_NOT_RESOLVED" } })
      const error = yield* Effect.flip(Page.navigate(page, "https://nowhere.test/", { maxWait }))
      assert.deepStrictEqual(
        error,
        new Page.NavigationError({
          url: "https://nowhere.test/",
          reason: "net::ERR_NAME_NOT_RESOLVED",
          download: false,
          requestSent: false
        })
      )
    }))

  it.effect("says whether a failed navigation's request was sent or redirected", () =>
    Effect.gen(function*() {
      // Asked for, as before a TLS handshake that fails, and never sent.
      assert.isFalse(yield* requestSentAfter([documentRequest("L1", "https://a.test/")]))
      // Another document's, such as an earlier navigation's, are not this one's.
      assert.isFalse(
        yield* requestSentAfter([
          documentRequest("L0", "https://b.test/", "http://b.test/"),
          sentOnTheWire("L0"),
          documentRequest("L1", "https://a.test/")
        ])
      )
      assert.isTrue(yield* requestSentAfter([documentRequest("L1", "https://a.test/"), sentOnTheWire("L1")]))
      assert.isTrue(
        yield* requestSentAfter([
          documentRequest("L1", "https://a.test/"),
          documentRequest("L1", "https://www.a.test/", "https://a.test/")
        ])
      )
    }))

  it.effect("names the loader of a navigation that failed, which the browser gave", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({})
      const fiber = yield* Effect.forkChild(Effect.flip(Page.navigate(page, "https://a.test/", { maxWait })))
      const command = yield* browser.waitFor("Page.navigate")
      yield* browser.reply({ id: command.id, result: tlsFailure, sessionId: "S1" })
      const error = yield* Fiber.join(fiber)
      assert.strictEqual(error._tag === "NavigationError" ? error.loaderId : undefined, "L1")
    }).pipe(Effect.scoped))
  it.effect("reads the report of a failed navigation's request that the browser makes after its answer", () =>
    Effect.gen(function*() {
      // As Chrome may: its report takes three tasks of its main thread, and the
      // failure's handling, which answers, can run before the last two.
      assert.deepStrictEqual(
        [yield* requestSentReportedBefore(1), yield* requestSentReportedBefore(2), yield* requestSentReportedBefore(3)],
        [true, true, true]
      )
    }))

  it.effect("fails with the browser's reason when it answers just before the time is up", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({ unanswered: ["Browser.getVersion"] })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigate(page, "https://a.test/", { maxWait: "10 seconds" }))
      )
      const command = yield* browser.waitFor("Page.navigate")
      yield* browser.reply({ id: command.id, result: tlsFailure, sessionId: "S1" })
      // The time runs out while the driver waits for the browser's reports.
      const first = yield* browser.waitFor("Browser.getVersion")
      yield* TestClock.adjust("10 seconds")
      yield* browser.reply({ id: first.id, result: {}, sessionId: "S1" })
      for (let answered = 1; answered < 3; answered++) {
        const next = yield* browser.waitFor("Browser.getVersion")
        yield* browser.reply({ id: next.id, result: {}, sessionId: "S1" })
      }
      const error = yield* Fiber.join(fiber)
      assert.deepStrictEqual(
        [error._tag, error._tag === "NavigationError" ? error.reason : ""],
        ["NavigationError", "net::ERR_SSL_PROTOCOL_ERROR"]
      )
    }))

  it.effect("tells a download from a page", () =>
    Effect.gen(function*() {
      const { page } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1", errorText: "net::ERR_ABORTED", isDownload: true }
      })
      const error = yield* Effect.flip(Page.navigate(page, "https://a.test/report.pdf", { maxWait }))
      assert.isTrue(error._tag === "NavigationError" && error.download)
    }))

  it.effect("fails a navigation that became a download at once, without waiting for a busy renderer", () =>
    Effect.gen(function*() {
      const download = { frameId: "F1", loaderId: "L1", errorText: "net::ERR_ABORTED", isDownload: true }
      for (const held of [false, true]) {
        const [took, error] = yield* failedBehindBusyRenderer(held, download, maxWait)
        assert.deepStrictEqual([took, error._tag === "NavigationError" && error.download], [0, true])
      }
    }))

  it.effect("waits for a busy renderer after an aborted navigation no longer than its time leaves", () =>
    Effect.gen(function*() {
      for (const held of [false, true]) {
        const [took, error] = yield* failedBehindBusyRenderer(
          held,
          { frameId: "F1", loaderId: "L1", errorText: "net::ERR_ABORTED" },
          "10 seconds"
        )
        assert.deepStrictEqual([took, error], [
          10_000,
          new Page.NavigationError({
            url: "https://a.test/",
            reason: "net::ERR_ABORTED",
            download: false,
            requestSent: false,
            loaderId: "L1"
          })
        ])
      }
    }))

  it.effect("refuses URLs other than http and https without navigating", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage()
      for (const url of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "not a url"]) {
        const error = yield* Effect.flip(Page.navigate(page, url, { maxWait }))
        assert.strictEqual(
          error._tag === "NavigationError" ? error.reason : "",
          "Only http and https URLs can be loaded"
        )
      }
      yield* Page.content(page)
      assert.notInclude(yield* sentUntil(browser, "DOM.getOuterHTML"), "Page.navigate")
    }))

  it.effect("returns at once for a navigation within the document", () =>
    Effect.gen(function*() {
      const { page } = yield* openPage({ navigate: { frameId: "F1" } })
      const navigation = yield* Page.navigate(page, "https://a.test/#section", { maxWait })
      assert.deepStrictEqual(summary(navigation), {
        url: "https://a.test/#section",
        status: undefined,
        loaded: true,
        networkQuiet: true
      })
    }))
})

/** How long `wait` took by the test's clock, with what it gave: its failure, or whether the network was quiet. */
const timedWait = <E>(wait: Effect.Effect<boolean, E>) =>
  Effect.map(
    Effect.timed(Effect.result(wait)),
    ([duration, ended]) =>
      [Duration.toMillis(duration), Result.isFailure(ended) ? ended.failure : ended.success] as const
  )

/**
 * A page's wait for a quiet network, its network quiet for a second by the
 * test's clock, or, `inFlight`, with a request of its document's in flight.
 * Once the wait is set up, the browser answers no read of the page's frame,
 * so that a wait that asked the browser why the page's events ended would
 * get no answer.
 */
const networkWaitOf = (inFlight: boolean) =>
  Effect.gen(function*() {
    const unanswered: Array<string> = []
    const opened = yield* openPage({ document: { loaderId: "L1", url: "https://a.test/" }, unanswered })
    const waitForNetwork = yield* Page.observeNetwork(opened.page)
    unanswered.push("Page.getFrameTree")
    if (inFlight) {
      const { method, params } = documentRequest("L1", "https://a.test/")
      yield* opened.browser.emit(method, params, "S1")
    }
    yield* TestClock.adjust("1 second")
    return { ...opened, waitForNetwork }
  })

describe("Page's navigations sent through a page", () => {
  const url = "https://a.test/"
  const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
  const referrer = "https://b.test/"

  it.effect("sends one as Xrio.navigateThrough on its BrowserContext's connection, and waits for its page as for any", () =>
    Effect.gen(function*() {
      const { browser, browserContext, committed, lifecycle, page } = yield* openPage({
        unanswered: ["Xrio.navigateThrough"]
      })
      const fiber = yield* Effect.forkChild(Page.navigate(page, url, {
        maxWait,
        until: "load",
        referrer,
        referrerPolicy: "origin",
        // As the browser writes it, so that the browser matches the page's request against it whole.
        through: { url: "HTTPS://b.test/goto?url=https%3A%2F%2Fa.test%2F", browserContext }
      }))
      const { methods, command } = yield* sentUpTo(browser, "Xrio.navigateThrough")
      assert.notInclude(methods, "Page.navigate")
      assert.deepStrictEqual([command.sessionId, command.params], [undefined, {
        targetId: "F1",
        url,
        through,
        referrer,
        referrerPolicy: "origin"
      }])
      yield* browser.reply({ id: command.id, result: { frameId: "F1", loaderId: "L1" } })
      yield* committed(url)
      yield* lifecycle("load")
      const navigation = yield* Fiber.join(fiber)
      assert.deepStrictEqual([navigation.url, navigation.loaded], [url, true])
    }))

  it.effect("refuses one that names no page it arrives from, before anything is sent", () =>
    Effect.gen(function*() {
      const { browser, browserContext, page } = yield* openPage()
      const options = { maxWait, through: { url: through, browserContext } } as const
      const refused = [
        yield* Effect.flip(Page.navigate(page, url, options)),
        yield* Effect.flip(Page.navigateHeld(page, url, { ...options, maxBodyBytes: Page.BodyBytes.make(1024) }))
      ]
      for (const error of refused) {
        assert.deepInclude(error, {
          _tag: "NavigationError",
          url,
          reason: "A navigation sent through a page needs the page it arrives from",
          requestSent: false
        })
      }
      yield* Page.content(page)
      const sent = yield* sentUntil(browser, "DOM.getOuterHTML")
      for (const method of ["Xrio.navigateThrough", "Page.navigate", "Fetch.enable"]) assert.notInclude(sent, method)
    }))

  it.effect("fails one with CdpTargetGone when the page goes before the browser answers it, its refusal read after", () =>
    Effect.gen(function*() {
      const { browser, browserContext, page } = yield* openPage({ unanswered: ["Xrio.navigateThrough"] })
      const fiber = yield* Effect.forkChild(
        Effect.flip(Page.navigate(page, url, { maxWait, referrer, through: { url: through, browserContext } }))
      )
      const command = yield* browser.waitFor("Xrio.navigateThrough")
      // In one step, so that both are read before either waiter runs.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      yield* browser.reply({ id: command.id, error: { code: -32000, message: "The page's session went" } })
      assert.deepStrictEqual(yield* Fiber.join(fiber), new CdpTargetGone({ method: "Page.navigate" }))
    }))

  it.effect("tells no request sent for a failed one whose only redirect is the browser's from the page sent through", () =>
    Effect.gen(function*() {
      const failedAfter = (reports: ReadonlyArray<{ readonly method: string; readonly params: object }>) =>
        Effect.gen(function*() {
          const { browser, browserContext, page } = yield* openPage({ unanswered: ["Xrio.navigateThrough"] })
          const fiber = yield* Effect.forkChild(
            Effect.flip(Page.navigate(page, url, { maxWait, referrer, through: { url: through, browserContext } }))
          )
          const command = yield* browser.waitFor("Xrio.navigateThrough")
          for (const { method, params } of reports) yield* browser.emit(method, params, "S1")
          yield* browser.reply({ id: command.id, result: tlsFailure })
          const error = yield* Fiber.join(fiber)
          return error._tag === "NavigationError" ? error.requestSent : undefined
        })
      // The page sent through, answered by the browser, then the URL, asked for and never sent.
      assert.isFalse(yield* failedAfter([documentRequest("L1", through), documentRequest("L1", url, through)]))
      // A site's redirect after it tells of the site's request.
      assert.isTrue(
        yield* failedAfter([
          documentRequest("L1", through),
          documentRequest("L1", url, through),
          documentRequest("L1", "https://www.a.test/", url)
        ])
      )
      // As does the URL's request sent on the wire.
      assert.isTrue(
        yield* failedAfter([documentRequest("L1", through), documentRequest("L1", url, through), sentOnTheWire("L1")])
      )
    }))
})

describe("Page.observeNetwork", () => {
  it.effect("counts the page quiet 500 ms after its last request, whichever way the wall clock steps", () =>
    Effect.gen(function*() {
      for (const stepMs of [0, -hour, hour]) {
        assert.isFalse(yield* quietAfterStep(stepMs, 400), `a step of ${stepMs} ms, a wait of 400 ms`)
        assert.isTrue(yield* quietAfterStep(stepMs, 600), `a step of ${stepMs} ms, a wait of 600 ms`)
      }
    }))

  it.effect("fails a wait at once with CdpTargetGone when the page closes with a request in flight, asking the browser nothing", () =>
    Effect.gen(function*() {
      const { browser, connection, waitForNetwork } = yield* networkWaitOf(true)
      const waiting = yield* Effect.forkChild(timedWait(waitForNetwork(maxWait)))
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      // Answered after the detach, so that the connection has read it; then what follows it runs.
      yield* connection.send("Browser.getVersion")
      yield* drain
      yield* TestClock.adjust(maxWait)
      // Before, the wait went on to `maxWait` and gave the network as not quiet.
      assert.deepStrictEqual(yield* Fiber.join(waiting), [0, new CdpTargetGone({ method: "Page.waitForNetworkQuiet" })])
    }))

  it.effect("fails a wait at once with the connection's closing when it closes with a request in flight", () =>
    Effect.gen(function*() {
      const { browser, waitForNetwork } = yield* networkWaitOf(true)
      const waiting = yield* Effect.forkChild(timedWait(waitForNetwork(maxWait)))
      yield* browser.close
      yield* drain
      yield* TestClock.adjust(maxWait)
      const [ms, ended] = yield* Fiber.join(waiting)
      // Before, the wait went on to `maxWait` and gave the network as not quiet.
      assert.deepStrictEqual([ms, typeof ended === "boolean" ? ended : ended._tag], [0, "CdpConnectionClosed"])
    }))

  it.effect("gives a page that has gone as gone, though the page's events before its end are still being read", () =>
    Effect.gen(function*() {
      const { browser, connection, waitForNetwork } = yield* networkWaitOf(false)
      // Many events of the page's, which the wait's reader takes one by one after the connection has read them all.
      for (let request = 0; request < 500; request++) {
        yield* browser.emit("Network.loadingFinished", {
          requestId: `R${request}`,
          timestamp: 1,
          encodedDataLength: 0
        }, "S1")
      }
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      // Answered after the detach, so that the connection has read it; the reader is let fall behind.
      yield* connection.send("Browser.getVersion")
      // Before, the wait learned the page's end from its reader, behind, and gave the network as quiet.
      assert.deepStrictEqual(
        yield* Effect.flip(waitForNetwork(maxWait)),
        new CdpTargetGone({ method: "Page.waitForNetworkQuiet" })
      )
    }))

  it.effect("fails a wait with CdpTargetGone, not as a network that did not go quiet, when its time runs out once the page has gone", () =>
    Effect.gen(function*() {
      // The time runs out at each point of the end's way to the wait, as for a navigation; a short wait, so that its
      // polls before the end are few.
      const shortWait = Duration.millis(200)
      for (let yields = 0; yields < 40; yields++) {
        const { browser, connection, waitForNetwork } = yield* networkWaitOf(true)
        const waiting = yield* Effect.forkChild(
          Effect.result(waitForNetwork(shortWait)).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
        )
        yield* drain
        yield* TestClock.adjust(Duration.subtract(shortWait, Duration.millis(1)))
        yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
        yield* connection.send("Browser.getVersion")
        for (let yielded = 0; yielded < yields; yielded++) yield* Effect.yieldNow
        yield* TestClock.adjust("1 millis")
        const ended = yield* Fiber.join(waiting)
        // Before, the time could win, and the wait answered that the network did not go quiet.
        assert.deepStrictEqual(
          Result.isFailure(ended) ? ended.failure : ended.success,
          new CdpTargetGone({ method: "Page.waitForNetworkQuiet" }),
          `${yields} yields`
        )
      }
    }))

  it.effect("gives its verdict on a page's network in one step, so that an end the connection reads meanwhile is never taken for quiet", () =>
    Effect.gen(function*() {
      const { browser, connection, waitForNetwork } = yield* networkWaitOf(false)
      const base = yield* Clock.Clock
      const reached = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      // The test's clock, but for its effectful read of monotonic time, which holds until the gate opens: where a
      // wait that read the time apart from the rest of its verdict would let the connection read a message between.
      const gated = clockExcept(base, {
        monotonicTimeNanos: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(base.monotonicTimeNanos)
        )
      })
      const waiting = yield* Effect.forkChild(
        Effect.result(waitForNetwork(maxWait).pipe(Effect.provideService(Clock.Clock, gated)))
      )
      // Held at the gate, or given its verdict already.
      const first = yield* Effect.raceFirst(
        Effect.as(Deferred.await(reached), "held" as const),
        Effect.as(Fiber.await(waiting), "ended" as const)
      )
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      // Answered after the detach, so that the connection has read it before the gate opens.
      yield* connection.send("Browser.getVersion")
      yield* Deferred.succeed(gate, undefined)
      const ended = yield* Fiber.join(waiting)
      // Before, the wait was held between its check of the page's end and the rest of its verdict, and gave the page
      // as quiet after the connection had read its end.
      assert.deepStrictEqual(
        [first, Result.isFailure(ended) ? ended.failure : ended.success],
        ["ended", true]
      )
    }))

  it.effect("keeps a page's end, not the connection's later close, when a wait's time runs out between them", () =>
    Effect.gen(function*() {
      const { browser, connection, waitForNetwork } = yield* networkWaitOf(true)
      // A time no poll's sleep shares, ended in the step the connection reads the page's end, as for a navigation.
      const waitTime = Duration.seconds(7)
      const gate = yield* Deferred.make<void>()
      yield* connection.observe(["Target.detachedFromTarget"], () => Deferred.doneUnsafe(gate, Exit.void))
      const waiting = yield* Effect.forkChild(
        Effect.result(waitForNetwork(waitTime)).pipe(
          Effect.provideService(Clock.Clock, gatedSleep(yield* Clock.Clock, waitTime, gate)),
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
        )
      )
      yield* drain
      // The page closes, then at once the connection, before the wait has ended.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      yield* browser.close
      const ended = yield* Fiber.join(waiting)
      // Before, a wait whose time ran out asked anew why its page ended, and took the later close for it.
      assert.deepStrictEqual(
        Result.isFailure(ended) ? ended.failure : ended.success,
        new CdpTargetGone({ method: "Page.waitForNetworkQuiet" })
      )
    }))

  it.effect("gives a page that has gone as gone, not quiet, though its network went quiet before", () =>
    Effect.gen(function*() {
      const { browser, connection, waitForNetwork } = yield* networkWaitOf(false)
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      yield* connection.send("Browser.getVersion")
      yield* drain
      // Before, a wait begun now gave the network as quiet.
      assert.deepStrictEqual(
        yield* Effect.flip(waitForNetwork(maxWait)),
        new CdpTargetGone({ method: "Page.waitForNetworkQuiet" })
      )
    }))
})

/**
 * Reports that the page sent `request`, a document's in the main frame unless
 * `options` says otherwise, again after a response of `redirectedFrom` when it
 * names one, whose headers the network has reported or will report unless
 * `headersReported` is false.
 */
const requestSent = (
  browser: FakeBrowser,
  request: { readonly id: string; readonly loaderId: string; readonly url: string },
  options: {
    readonly type?: string
    readonly frameId?: string
    readonly redirectedFrom?: number
    readonly headersReported?: boolean
  } = {}
) =>
  browser.emit("Network.requestWillBeSent", {
    requestId: request.id,
    loaderId: request.loaderId,
    documentURL: request.url,
    request: { url: request.url, method: "GET", headers: {} },
    timestamp: 1,
    wallTime: 1,
    initiator: { type: "other" },
    type: options.type ?? "Document",
    frameId: options.frameId ?? "F1",
    redirectHasExtraInfo: options.headersReported ?? true,
    ...(options.redirectedFrom === undefined
      ? {}
      : { redirectResponse: { url: request.url, status: options.redirectedFrom, headers: {} } })
  }, "S1")

/** Reports the headers of a response to the request `requestId` as the network received them. */
const headersReceived = (browser: FakeBrowser, requestId: string, statusCode: number, headers: object = {}) =>
  browser.emit("Network.responseReceivedExtraInfo", { requestId, statusCode, headers, blockedCookies: [] }, "S1")

/** A document response's report, as a tuple that reads in an assertion. */
const reportOf = (response: Page.DocumentResponse) =>
  response._tag === "Page"
    ? ["Page", response.loaderId, response.sentBefore, response.response.status]
    : response._tag === "Redirected"
    ? ["Redirected", response.loaderId, response.sentBefore, response.url, response.status]
    : ["Network", response.loaderId, response.sentBefore, response.url, response.status, response.headers]

describe("Page.observeDocumentResponses", () => {
  it.effect("gives each response to the page's documents as it arrives, with its loader, before the page loads, and no frame's", () =>
    Effect.gen(function*() {
      const { browser, page, responded } = yield* openPage()
      const responses = yield* Page.observeDocumentResponses(page)
      const statuses = yield* Effect.forkChild(Stream.runCollect(Stream.take(responses, 2)))
      const navigation = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait }))
      yield* browser.waitFor("Page.navigate")
      yield* responded("https://a.test/", 200)
      yield* responded("https://ads.test/frame", 500, "L9", "F2")
      // A document the page goes on to by itself.
      yield* responded("https://a.test/limited", 429, "L2")
      assert.deepStrictEqual(
        (yield* Fiber.join(statuses)).map((response) =>
          response._tag === "Page" ? [response.loaderId, response.response.status] : response._tag
        ),
        [
          ["L1", 200],
          ["L2", 429]
        ]
      )
      assert.isUndefined(navigation.pollUnsafe())
    }))

  it.effect(
    "gives what the network reports of a document's request in order, each response by its loader and the times its request was sent before it, and nothing of a frame's or a subresource's",
    () =>
      Effect.gen(function*() {
        const { browser, page, responded } = yield* openPage()
        const responses = yield* Page.observeDocumentResponses(page)
        const read = yield* Effect.forkChild(Stream.runCollect(Stream.take(responses, 4)))
        // A response before its request was seen is no document's that the reader knows of.
        yield* headersReceived(browser, "R0", 500)
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/hop" })
        yield* requestSent(browser, { id: "S1", loaderId: "L1", url: "https://a.test/app.js" }, { type: "Script" })
        yield* requestSent(browser, { id: "L9", loaderId: "L9", url: "https://ads.test/frame" }, { frameId: "F2" })
        yield* headersReceived(browser, "S1", 503)
        yield* headersReceived(browser, "L9", 503)
        yield* requestSent(browser, { id: "L9", loaderId: "L9", url: "https://ads.test/next" }, {
          frameId: "F2",
          redirectedFrom: 302
        })
        // As Chrome reported them in a probe: a redirect; a 403 that asks for a
        // critical client hint, and the request sent again for it, as a redirect
        // of its own; and the response to that request, of which only the page's
        // report comes.
        yield* headersReceived(browser, "L1", 302, { location: "/page" })
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" }, { redirectedFrom: 302 })
        yield* headersReceived(browser, "L1", 403, { "critical-ch": "Sec-CH-UA-Full-Version-List" })
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" }, { redirectedFrom: 307 })
        yield* responded("https://a.test/page", 429)
        // The page's next document, whose request the page's own script started.
        yield* requestSent(browser, { id: "L2", loaderId: "L2", url: "https://a.test/next" })
        yield* headersReceived(browser, "L2", 200)
        assert.deepStrictEqual((yield* Fiber.join(read)).map(reportOf), [
          ["Network", "L1", 0, "https://a.test/hop", 302, { location: "/page" }],
          ["Network", "L1", 1, "https://a.test/page", 403, { "critical-ch": "Sec-CH-UA-Full-Version-List" }],
          ["Page", "L1", 2, 429],
          ["Network", "L2", 0, "https://a.test/next", 200, {}]
        ])
      })
  )

  it.effect(
    "gives the headers of a response that come after the report that its request was sent again as that response's",
    () =>
      Effect.gen(function*() {
        const { browser, page, responded } = yield* openPage()
        const responses = yield* Page.observeDocumentResponses(page)
        const read = yield* Effect.forkChild(Stream.runCollect(Stream.take(responses, 5)))
        // The request sent again after a 302 whose headers come only after it, then a 503's.
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/hop" })
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" }, { redirectedFrom: 302 })
        yield* headersReceived(browser, "L1", 302, { location: "/page" })
        yield* headersReceived(browser, "L1", 503)
        yield* responded("https://a.test/page", 503)
        // A request sent again whose redirect's headers the browser says it reports none of: no redirect the
        // network received in this request, as one from its cache, which is not reported.
        yield* requestSent(browser, { id: "L2", loaderId: "L2", url: "https://a.test/one" })
        yield* requestSent(browser, { id: "L2", loaderId: "L2", url: "https://a.test/two" }, {
          redirectedFrom: 302,
          headersReported: false
        })
        yield* headersReceived(browser, "L2", 200)
        // The redirect the network received comes as the request is sent again, its headers too once they come.
        assert.deepStrictEqual((yield* Fiber.join(read)).map(reportOf), [
          ["Redirected", "L1", 0, "https://a.test/hop", 302],
          ["Network", "L1", 0, "https://a.test/hop", 302, { location: "/page" }],
          ["Network", "L1", 1, "https://a.test/page", 503, {}],
          ["Page", "L1", 1, 503],
          ["Network", "L2", 1, "https://a.test/two", 200, {}]
        ])
      })
  )

  it.effect("reports no redirect the network did not receive in the request, as one the browser made itself or took from its cache", () =>
    Effect.gen(function*() {
      const { browser, page, responded } = yield* openPage()
      const responses = yield* Page.observeDocumentResponses(page)
      const read = yield* Effect.forkChild(Stream.runCollect(Stream.take(responses, 2)))
      // An upgrade to HTTPS, then a redirect from the browser's cache, neither with headers to report, since the
      // network received neither in this request: neither is reported.
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "http://a.test/" })
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" }, {
        redirectedFrom: 307,
        headersReported: false
      })
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/home" }, {
        redirectedFrom: 301,
        headersReported: false
      })
      yield* headersReceived(browser, "L1", 200)
      yield* responded("https://a.test/home", 200)
      assert.deepStrictEqual((yield* Fiber.join(read)).map(reportOf), [
        ["Network", "L1", 2, "https://a.test/home", 200, {}],
        ["Page", "L1", 2, 200]
      ])
    }))

  it.effect("gives the headers of a response thrown away that come after the page's response as that response's", () =>
    Effect.gen(function*() {
      const { browser, page, responded } = yield* openPage()
      const responses = yield* Page.observeDocumentResponses(page)
      const read = yield* Effect.forkChild(Stream.runCollect(Stream.take(responses, 4)))
      // A critical-hint resend reported before the headers of the 429 it threw away, which come only after the
      // page's response; then a header report of no response owed, the page's own. The resend, whose report says the
      // headers before it are owed, follows a response the network received, so it is reported as the site's answer.
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" })
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" }, { redirectedFrom: 307 })
      yield* responded("https://a.test/page", 200)
      yield* headersReceived(browser, "L1", 429, { "retry-after": "600" })
      yield* headersReceived(browser, "L1", 200)
      assert.deepStrictEqual((yield* Fiber.join(read)).map(reportOf), [
        ["Redirected", "L1", 0, "https://a.test/page", 307],
        ["Page", "L1", 1, 200],
        ["Network", "L1", 0, "https://a.test/page", 429, { "retry-after": "600" }],
        ["Network", "L1", 1, "https://a.test/page", 200, {}]
      ])
    }))
})

// A page of `browser` on a connection that reads a message up to `maxMessageBytes`.
const pageWithin = (browser: Effect.Success<ReturnType<typeof makeFakeBrowser>>, maxMessageBytes: number) =>
  Effect.flatMap(
    Connection.make(browser.transport, { maxMessageBytes: Connection.MessageBytes.make(maxMessageBytes) }),
    (connection) => Effect.flatMap(BrowserContext.make(connection), Page.open)
  )

describe("Page", () => {
  it.effect("reads the page's HTML without running script in it", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage()
      assert.strictEqual(yield* Page.content(page), "<!DOCTYPE html><html><body>Hello</body></html>")
      assert.notInclude((yield* sentUntil(browser, "DOM.getOuterHTML")).join(" "), "Runtime.")
    }))

  it.effect("reads a page's HTML within a bound, and leaves a lower bound of the connection's its own failure", () =>
    Effect.gen(function*() {
      const long = `<p>${"a".repeat(70 * 1024)}</p>`
      // What the browser answers: a document whose root, or whose HTML, is long, as `kind` says.
      const browserGiving = (kind: "html" | "root") =>
        makeFakeBrowser((command) =>
          command.method === "DOM.getDocument"
            ? { result: { root: { nodeId: 1, ...(kind === "root" ? { nodeValue: long } : {}) } } }
            : command.method === "DOM.getOuterHTML"
            ? { result: { outerHTML: kind === "html" ? long : "<p>Short</p>" } }
            : answers({})(command)
        )
      // Past the read's own bound: too long an HTML.
      const own = yield* pageWithin(yield* browserGiving("html"), 1024 * 1024)
      assert.deepStrictEqual(
        yield* Effect.flip(Page.contentWithin(own, Page.BodyBytes.make(64 * 1024))),
        new Page.HtmlTooLarge({ maxBytes: 64 * 1024 })
      )
      // Past the connection's own bound, lower than the read's: the connection's failure, not the HTML's.
      const lower = yield* pageWithin(yield* browserGiving("html"), 64 * 1024)
      assert.deepInclude(yield* Effect.flip(Page.contentWithin(lower, Page.BodyBytes.make(1024 * 1024))), {
        _tag: "CdpMessageTooLarge",
        method: "DOM.getOuterHTML",
        maxBytes: 64 * 1024
      })
      // A document's root past the connection's bound is that command's failure too.
      const root = yield* pageWithin(yield* browserGiving("root"), 64 * 1024)
      assert.deepInclude(yield* Effect.flip(Page.contentWithin(root, Page.BodyBytes.make(64 * 1024))), {
        _tag: "CdpMessageTooLarge",
        method: "DOM.getDocument",
        maxBytes: 64 * 1024
      })
    }).pipe(Effect.scoped))

  it.effect("reads the HTML again when a navigation replaced the document meanwhile", () =>
    Effect.gen(function*() {
      const { page } = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" }, staleReads: 1 })
      assert.strictEqual(yield* Page.content(page), "<!DOCTYPE html><html><body>Hello</body></html>")
    }))

  it.effect("reads the HTML again as often as the page replaces its document between the read's two commands", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" }, staleReads: 5 })
      // How many reads began from the document's node, and how many refusals were asked about, so far.
      const counted = { reads: 0, asked: 0 }
      const count = Effect.map(browser.sentCommands, (sent) => {
        counted.reads += sent.filter(({ method }) => method === "DOM.getDocument").length
        counted.asked += sent.filter(({ method }) => method === "DOM.describeNode").length
        return { ...counted }
      })
      const reading = yield* Effect.forkChild(Page.content(page))
      // The first read again at once, then one each 50 ms, until the page lets one end.
      const settled = () => Effect.andThen(Effect.replicateEffect(Effect.yieldNow, 50), count)
      assert.deepStrictEqual(yield* settled(), { reads: 2, asked: 2 })
      for (const reads of [3, 4, 5]) {
        yield* TestClock.adjust("49 millis")
        assert.strictEqual((yield* settled()).reads, reads - 1)
        yield* TestClock.adjust("1 millis")
        assert.deepStrictEqual(yield* settled(), { reads, asked: reads })
      }
      yield* TestClock.adjust("50 millis")
      assert.strictEqual(yield* Fiber.join(reading), "<!DOCTYPE html><html><body>Hello</body></html>")
      assert.deepStrictEqual(yield* count, { reads: 6, asked: 5 })
    }))

  it.effect("fails at once with a refusal whose node is still there, as a command's own", () =>
    Effect.gen(function*() {
      const refusedReads = { count: 3, message: "Not a page this command reads" }
      const { browser, page } = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" }, refusedReads })
      assert.deepInclude(yield* Effect.flip(Page.content(page)), {
        _tag: "CdpProtocolError",
        method: "DOM.getOuterHTML",
        message: refusedReads.message
      })
      const sent = (yield* browser.sentCommands).map(({ method }) => method)
      assert.deepStrictEqual(sent.filter((method) => method.startsWith("DOM.")), [
        "DOM.getDocument",
        "DOM.getOuterHTML",
        "DOM.describeNode"
      ])
    }))

  it.effect("fails with the check's own failure when the browser holds the check of a refusal past its limit", () =>
    Effect.gen(function*() {
      const { page } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        staleReads: 1,
        unanswered: ["DOM.describeNode"]
      })
      const reading = yield* Effect.forkChild(Effect.flip(Page.content(page)))
      yield* TestClock.adjust("31 seconds")
      // A held check, which a caller that makes a held read again makes again, not the refusal it was asked about.
      assert.deepInclude(yield* Fiber.join(reading), { _tag: "CdpTimeout", method: "DOM.describeNode" })
    }))

  it.effect("lets go of the nodes a read's answers named once it is done, and of none when they named none", () =>
    Effect.gen(function*() {
      const matched = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" }, matches: [5, 6] })
      yield* domCommands(matched.browser)
      yield* Page.onCurrentDocument(matched.page, queryParagraphs)
      assert.deepStrictEqual(yield* domCommands(matched.browser), [
        "DOM.getDocument",
        "DOM.querySelectorAll",
        "DOM.disable"
      ])
      const unmatched = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" } })
      yield* domCommands(unmatched.browser)
      yield* Page.onCurrentDocument(unmatched.page, queryParagraphs)
      assert.deepStrictEqual(yield* domCommands(unmatched.browser), ["DOM.getDocument", "DOM.querySelectorAll"])
      // A try that bound nodes and met a node the page took away: asked about first, then let go of, then read again.
      const taken = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" }, matches: [5] })
      yield* domCommands(taken.browser)
      let first = true
      yield* Page.onCurrentDocument(taken.page, (channel) =>
        Effect.gen(function*() {
          yield* queryParagraphs(channel)
          if (!first) return
          first = false
          yield* channel.send("DOM.getOuterHTML", { nodeId: 1_000 })
        }))
      assert.deepStrictEqual(yield* domCommands(taken.browser), [
        "DOM.getDocument",
        "DOM.querySelectorAll",
        "DOM.getOuterHTML",
        "DOM.describeNode",
        "DOM.disable",
        "DOM.getDocument",
        "DOM.querySelectorAll",
        "DOM.disable"
      ])
    }))

  it.effect("lets go of the nodes a read bound when it is interrupted while it checks a refusal", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        matches: [5],
        unanswered: ["DOM.describeNode"]
      })
      const reading = yield* Effect.forkChild(Page.onCurrentDocument(page, (channel) =>
        Effect.gen(function*() {
          yield* queryParagraphs(channel)
          // An element the page has taken out, whose refusal is then checked, the check held.
          return yield* channel.send("DOM.getOuterHTML", { nodeId: 1_000 })
        })))
      yield* browser.waitFor("DOM.describeNode")
      yield* Fiber.interrupt(reading)
      assert.deepStrictEqual(yield* domCommands(browser), ["DOM.disable"])
    }))

  it.effect("returns a read once its DOM.disable is sent, not once the browser answers it", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({
        navigate: { frameId: "F1", loaderId: "L1" },
        matches: [5, 6],
        unanswered: ["DOM.disable"]
      })
      yield* domCommands(browser)
      // The browser holds the answer, as a renderer does while the page runs a long task; the test clock stands.
      const reading = yield* Effect.forkChild(Page.onCurrentDocument(page, queryParagraphs))
      yield* Effect.replicateEffect(Effect.yieldNow, 50)
      assert.isDefined(reading.pollUnsafe())
      assert.deepStrictEqual((yield* Fiber.join(reading)).nodeIds, [5, 6])
      assert.deepStrictEqual(yield* domCommands(browser), ["DOM.getDocument", "DOM.querySelectorAll", "DOM.disable"])
    }))

  it.effect("tells what the page took away each time a read on its current document is made again", () =>
    Effect.gen(function*() {
      const { page } = yield* openPage({ navigate: { frameId: "F1", loaderId: "L1" }, staleReads: 1 })
      const told: Array<Page.TakenAway> = []
      // An element of the first read's document, which the page has taken out by the second read.
      let element = true
      const reading = yield* Effect.forkChild(Page.onCurrentDocument(
        page,
        (channel) =>
          Effect.gen(function*() {
            const { root } = yield* channel.send("DOM.getDocument", { depth: 0 })
            if (element) {
              element = false
              return yield* channel.send("DOM.getOuterHTML", { nodeId: 1_000 })
            }
            return yield* channel.send("DOM.getOuterHTML", { nodeId: root.nodeId })
          }),
        (taken) => Effect.sync(() => told.push(taken))
      ))
      // The second read again, after the first, waits its step.
      yield* TestClock.adjust("50 millis")
      const html = yield* Fiber.join(reading)
      assert.strictEqual(html.outerHTML, "<!DOCTYPE html><html><body>Hello</body></html>")
      // Each timed as its refusal came, before its check: both before any step, the first read again being at once.
      assert.deepStrictEqual(told.map(({ what }) => what), ["element", "document"])
      assert.deepStrictEqual(told.map(({ atMs }) => atMs - (told[0]?.atMs ?? 0)), [0, 0])
    }))

  // Live, as a snapshot gives the browser's report of a new document's response a moment to arrive.
  it.live("reads a document again when the page went on from one whose HTML was too long while it was read", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/first" }
      const { browser, page, committed, responded } = yield* openPage({ document, unanswered: ["DOM.getOuterHTML"] })
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      const read = yield* Effect.forkChild(
        Page.readDocument(page, snapshot, { maxHtmlBytes: Page.BodyBytes.make(64 * 1024) })
      )
      // The second document commits while the first one's HTML, too long, is read.
      const first = yield* browser.waitFor("DOM.getOuterHTML")
      yield* committed("https://a.test/second", "L2")
      yield* responded("https://a.test/second", 200, "L2")
      Object.assign(document, { loaderId: "L2", url: "https://a.test/second" })
      yield* browser.reply({ id: first.id, result: { outerHTML: `<p>${"a".repeat(70 * 1024)}</p>` }, sessionId: "S1" })
      const second = yield* browser.waitFor("DOM.getOuterHTML")
      yield* browser.reply({ id: second.id, result: { outerHTML: "<p>Second</p>" }, sessionId: "S1" })
      const { html, navigation } = yield* Fiber.join(read)
      assert.deepStrictEqual([navigation.loaderId, html], ["L2", "<p>Second</p>"])
    }))

  it.effect("counts each commit its event tells, with no command, a document come back to and a crash included", () =>
    Effect.gen(function*() {
      const { committed, crashed, page } = yield* openPage({
        document: { loaderId: "L1", url: "https://a.test/first" }
      })
      const snapshot = yield* Page.observeDocument(page)
      const before = snapshot.revision()
      yield* committed("https://a.test/second", "L2")
      yield* settle(() => snapshot.revision() === before + 1)
      // The first document, back as from the back-forward cache: another commit, though its loader is the first's.
      yield* committed("https://a.test/first", "L1")
      yield* settle(() => snapshot.revision() === before + 2)
      assert.strictEqual(snapshot.revision(), before + 2)
      yield* crashed
      yield* Effect.yieldNow
      assert.strictEqual(snapshot.revision(), before + 2)
    }))

  it.live("fails with HtmlTooLarge for a document whose HTML is too long while the page stays on it", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/first" }
      const { browser, page, responded } = yield* openPage({ document, unanswered: ["DOM.getOuterHTML"] })
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      const read = yield* Effect.forkChild(
        Effect.flip(Page.readDocument(page, snapshot, { maxHtmlBytes: Page.BodyBytes.make(64 * 1024) }))
      )
      const first = yield* browser.waitFor("DOM.getOuterHTML")
      yield* browser.reply({ id: first.id, result: { outerHTML: `<p>${"a".repeat(70 * 1024)}</p>` }, sessionId: "S1" })
      assert.deepStrictEqual(yield* Fiber.join(read), new Page.HtmlTooLarge({ maxBytes: 64 * 1024 }))
    }))

  // Live, as a snapshot gives the browser's report of a new document's response a moment to arrive.
  it.live("reads a document again when the page leaves it and comes back while it is read, as from its cache", () =>
    Effect.gen(function*() {
      // The second document's HTML given, short or past the bound, while the page leaves the first and comes back.
      for (const given of ["<p>Second</p>", `<p>${"a".repeat(70 * 1024)}</p>`]) {
        const document = { loaderId: "L1", url: "https://a.test/first" }
        const { browser, page, committed, responded } = yield* openPage({ document, unanswered: ["DOM.getOuterHTML"] })
        const snapshot = yield* Page.observeDocument(page)
        yield* responded(document.url, 200, "L1")
        const read = yield* Effect.forkChild(
          Page.readDocument(page, snapshot, { maxHtmlBytes: Page.BodyBytes.make(64 * 1024) })
        )
        // The second document commits, and the first comes back, while the first one's HTML is read: the HTML given
        // may be the second's, though the page is on the first again.
        const first = yield* browser.waitFor("DOM.getOuterHTML")
        yield* committed("https://a.test/second", "L2")
        yield* committed("https://a.test/first", "L1")
        yield* browser.reply({ id: first.id, result: { outerHTML: given }, sessionId: "S1" })
        const second = yield* browser.waitFor("DOM.getOuterHTML")
        yield* browser.reply({ id: second.id, result: { outerHTML: "<p>First</p>" }, sessionId: "S1" })
        const { html, navigation } = yield* Fiber.join(read)
        assert.deepStrictEqual([navigation.loaderId, html], ["L1", "<p>First</p>"], given.slice(0, 12))
      }
    }))

  it.live("reads a document again when the page goes on to another while it is read, with that one's own status", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/first" }
      const { browser, page, committed, responded } = yield* openPage({ document, unanswered: ["DOM.getOuterHTML"] })
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      const read = yield* Effect.forkChild(Page.readDocument(page, snapshot, { drawnSelector: "iframe" }))
      // The second document commits while the first one's HTML is read.
      const first = yield* browser.waitFor("DOM.getOuterHTML")
      yield* committed("https://a.test/second", "L2")
      yield* responded("https://a.test/second", 203, "L2")
      Object.assign(document, { loaderId: "L2", url: "https://a.test/second" })
      yield* browser.reply({ id: first.id, result: { outerHTML: "<p>First</p>" }, sessionId: "S1" })
      const second = yield* browser.waitFor("DOM.getOuterHTML")
      yield* browser.reply({ id: second.id, result: { outerHTML: "<p>Second</p>" }, sessionId: "S1" })
      const { drawnSizes, html, navigation } = yield* Fiber.join(read)
      assert.deepStrictEqual([navigation.url, navigation.response?.status, navigation.loaderId, html, drawnSizes], [
        "https://a.test/second",
        203,
        "L2",
        "<p>Second</p>",
        []
      ])
      // The second document's sizes are read after its HTML, as the first's
      // were, before the read ends.
      yield* page.send("Browser.getVersion")
      const sent = yield* sentUntil(browser, "Browser.getVersion")
      assert.deepStrictEqual(sent.filter((method) => method.startsWith("DOM.")), [
        "DOM.getDocument",
        "DOM.querySelectorAll"
      ])
    }))

  it.live("ends a read the browser holds with PageCrashed once the page's renderer crashes, or at once after", () =>
    Effect.gen(function*() {
      const unanswered: Array<string> = []
      const { browser, page, crashed } = yield* openPage({
        document: { loaderId: "L1", url: "https://a.test/" },
        unanswered
      })
      const snapshot = yield* Page.observeDocument(page)
      // The frame tree the observer itself asked for, answered.
      yield* browser.waitFor("Page.getFrameTree")
      // A crashed renderer answers nothing the browser passes it.
      unanswered.push("Page.getFrameTree")
      const read = yield* Effect.forkChild(Effect.flip(snapshot()))
      yield* browser.waitFor("Page.getFrameTree")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(read))._tag, "PageCrashed")
      assert.strictEqual((yield* Effect.flip(snapshot()))._tag, "PageCrashed")
    }))

  it.live("ends the observer's first read with PageCrashed once the renderer crashes before the browser answers it", () =>
    Effect.gen(function*() {
      const { browser, page, crashed } = yield* openPage({
        document: { loaderId: "L1", url: "https://a.test/" },
        unanswered: ["Page.getFrameTree"]
      })
      const observing = yield* Effect.forkChild(Effect.flip(Page.observeDocument(page)))
      yield* browser.waitFor("Page.getFrameTree")
      // A crashed renderer answers the read never.
      yield* crashed
      const error = yield* Fiber.join(observing)
      // The page had reported no document of its own: it is at its blank one.
      assert.deepStrictEqual([error._tag, error._tag === "PageCrashed" ? error.url : ""], [
        "PageCrashed",
        "about:blank"
      ])
    }))

  it.live("ends a read of the sizes a page draws with PageCrashed once the page's renderer crashes", () =>
    Effect.gen(function*() {
      const { browser, page, crashed } = yield* openPage({
        document: { loaderId: "L1", url: "https://a.test/" },
        unanswered: ["DOM.querySelectorAll"]
      })
      const snapshot = yield* Page.observeDocument(page)
      const read = yield* Effect.forkChild(Effect.flip(Page.readDocument(page, snapshot, { drawnSelector: "iframe" })))
      yield* browser.waitFor("DOM.querySelectorAll")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(read))._tag, "PageCrashed")
    }))

  it.live("ends a read of a page's HTML with PageCrashed once the page's renderer crashes", () =>
    Effect.gen(function*() {
      const { browser, page, crashed } = yield* openPage({
        document: { loaderId: "L1", url: "https://a.test/" },
        unanswered: ["DOM.getOuterHTML"]
      })
      const snapshot = yield* Page.observeDocument(page)
      const read = yield* Effect.forkChild(Effect.flip(Page.readDocument(page, snapshot)))
      yield* browser.waitFor("DOM.getOuterHTML")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(read))._tag, "PageCrashed")
    }))

  it.effect("fails as UnreadableEvent on an event from before its first read it cannot take, and observes no more", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({ unanswered: ["Page.getFrameTree"] })
      // The events that reach the snapshot's observer.
      let delivered = 0
      const counted: Page.Page = {
        ...page,
        observe: (events, handle) =>
          page.observe(events, (event) => {
            delivered++
            handle(event)
          })
      }
      const observing = yield* Effect.forkChild(Effect.flip(Page.observeDocument(counted)))
      const read = yield* browser.waitFor("Page.getFrameTree")
      // A commit with no frame, before the frame's answer.
      yield* browser.emit("Page.frameNavigated", {}, "S1")
      yield* browser.reply({
        id: read.id,
        result: { frameTree: { frame: { id: "F1", loaderId: "L1", url: "https://a.test/" } } },
        sessionId: "S1"
      })
      const error = yield* Fiber.join(observing)
      assert.deepStrictEqual([error._tag, error._tag === "UnreadableEvent" ? error.method : ""], [
        "UnreadableEvent",
        "Page.frameNavigated"
      ])
      // Its observer is gone, though the calling scope is open: another such event never reaches it.
      yield* browser.emit("Page.frameNavigated", {}, "S1")
      yield* page.send("Page.enable")
      assert.strictEqual(delivered, 1)
    }).pipe(Effect.scoped))

  it.effect("leaves nothing in the calling scope when setting up fails or is interrupted", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openPage({ unanswered: ["Page.getFrameTree"] })
      const calling = yield* Scope.make()
      // A setup that fails, on an event from before its first read it cannot take.
      const failing = yield* Effect.forkChild(Effect.flip(Page.observeDocument(page).pipe(Scope.provide(calling))))
      const read = yield* browser.waitFor("Page.getFrameTree")
      yield* browser.emit("Page.frameNavigated", {}, "S1")
      yield* browser.reply({
        id: read.id,
        result: { frameTree: { frame: { id: "F1", loaderId: "L1", url: "https://a.test/" } } },
        sessionId: "S1"
      })
      assert.strictEqual((yield* Fiber.join(failing))._tag, "UnreadableEvent")
      // Setups interrupted at every point of a range, with a yield after every operation, so that one comes
      // between the child scope's making and the step that closes it.
      for (let yields = 0; yields < 30; yields++) {
        const setting = yield* Effect.forkChild(
          Page.observeDocument(page).pipe(
            Scope.provide(calling),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
          )
        )
        for (let yielded = 0; yielded < yields; yielded++) yield* Effect.yieldNow
        yield* Fiber.interrupt(setting)
      }
      assert.strictEqual(calling.state._tag, "Empty")
      yield* Scope.close(calling, Exit.void)
    }).pipe(Effect.scoped))

  it.effect("leaves no observer past the calling scope when interrupted at any point after the frame's answer", () =>
    Effect.gen(function*() {
      // A setup interrupted at each point after its read of the frame is answered, with a yield after every
      // operation, up to the first point at which it has already ended by itself: every later point is the same.
      // One interrupted before its snapshot was made leaves nothing; one interrupted after leaves the snapshot to
      // the calling scope that owns it, as any resource acquired in a scope is. Either way, once that scope
      // closes, no observer is left: a malformed event then reaches none, and the connection reads on.
      let ended = false
      for (let yields = 0;; yields++) {
        yield* Effect.gen(function*() {
          const { browser, page } = yield* openPage({ unanswered: ["Page.getFrameTree"] })
          const calling = yield* Scope.make()
          const setting = yield* Effect.forkChild(
            Page.observeDocument(page).pipe(
              Scope.provide(calling),
              Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
            )
          )
          const read = yield* browser.waitFor("Page.getFrameTree")
          yield* browser.reply({
            id: read.id,
            result: { frameTree: { frame: { id: "F1", loaderId: "L1", url: "about:blank" } } },
            sessionId: "S1"
          })
          for (let yielded = 0; yielded < yields; yielded++) yield* Effect.yieldNow
          ended = setting.pollUnsafe() !== undefined
          yield* Fiber.interrupt(setting)
          yield* Scope.close(calling, Exit.void)
          assert.strictEqual(calling.state._tag, "Closed", `${yields} yields`)
          yield* browser.emit("Page.frameNavigated", {}, "S1")
          yield* page.send("Page.enable")
        }).pipe(Effect.scoped)
        if (ended) break
      }
    }))

  // Live, as the snapshot waits a real moment for a document's response.
  it.live("takes a navigation's request from before its first read and the stop after it, in that order", () =>
    Effect.gen(function*() {
      // Where setting up pauses is the scheduler's: with a yield after every operation, the stop is sent after each
      // number of yields, so that one of them comes while the early events are still to be taken, up to the first
      // at which setting up has already ended before the stop: every later one is the same.
      const unordered: Array<number> = []
      let ended = false
      for (let yields = 0;; yields++) {
        yield* Effect.gen(function*() {
          const { browser, page } = yield* openPage({ unanswered: ["Page.getFrameTree"] })
          const observing = yield* Effect.forkChild(
            Page.observeDocument(page).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
          )
          const read = yield* browser.waitFor("Page.getFrameTree")
          // The page asks for another document before the frame's answer, and it stops after.
          yield* browser.emit("Page.frameRequestedNavigation", {
            frameId: "F1",
            reason: "anchorClick",
            url: "https://a.test/data.csv",
            disposition: "currentTab"
          }, "S1")
          // A frame with no web document, whose read waits for no response.
          const frame = { frameTree: { frame: { id: "F1", loaderId: "L1", url: "about:blank" } } }
          yield* browser.reply({ id: read.id, result: frame, sessionId: "S1" })
          for (let yielded = 0; yielded < yields; yielded++) yield* Effect.yieldNow
          ended = observing.pollUnsafe() !== undefined
          yield* browser.emit("Page.frameStoppedLoading", { frameId: "F1" }, "S1")
          const snapshot = yield* Fiber.join(observing)
          const reading = yield* Effect.forkChild(snapshot())
          const next = yield* browser.waitFor("Page.getFrameTree")
          yield* browser.reply({ id: next.id, result: frame, sessionId: "S1" })
          if ((yield* Fiber.join(reading)).navigating) unordered.push(yields)
        }).pipe(Effect.scoped)
        if (ended) break
      }
      assert.deepStrictEqual(unordered, [])
    }))

  // Live, as a snapshot gives the browser's report of a new document's response a moment to arrive.
  it.live("tells that a navigation stopped when the browser said so before answering the read, behind many events", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/" }
      const { browser, page, responded } = yield* openPage({ document })
      const emit = (method: string, params: object) => browser.emit(method, params, "S1")
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      // As a link to a file to download does: the page asks for another document, which stops without one. The
      // stop, and the events of the page's other frames before it, reach the connection before the read's answer.
      for (let round = 0; round < 5; round++) {
        yield* emit("Page.frameRequestedNavigation", {
          frameId: "F1",
          reason: "anchorClick",
          url: "https://a.test/data.csv",
          disposition: "currentTab"
        })
        const asked = yield* snapshot()
        assert.deepStrictEqual([asked.loaderId, asked.navigating], ["L1", true], `round ${round}, asked`)
        for (let event = 0; event < 2_000; event++) {
          yield* emit("Page.lifecycleEvent", { frameId: "F2", loaderId: "L2", name: "networkAlmostIdle", timestamp: 1 })
        }
        yield* emit("Page.frameStoppedLoading", { frameId: "F1" })
        const after = yield* snapshot()
        assert.deepStrictEqual([after.loaderId, after.navigating], ["L1", false], `round ${round}`)
      }
    }))

  it.effect(
    "tells a document's network quiet once its count was idle for half a second after its load, and still so once its scripts ask for more",
    () =>
      Effect.gen(function*() {
        const { emit, idle, lifecycle, quiet, sent } = yield* countingPage
        yield* sent("R1")
        assert.isFalse(yield* quiet)
        // Idle before the load is not quiet: the page has not loaded.
        yield* emit("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 0 })
        yield* TestClock.adjust("1 second")
        assert.isFalse(yield* quiet)
        yield* lifecycle("load")
        // Idle already, though for a whole half second after the load only half a second later.
        assert.isFalse(yield* quiet)
        yield* TestClock.adjust("500 millis")
        assert.isTrue(yield* quiet)
        // A request its script sends once it is quiet leaves it quiet, though no longer idle.
        yield* sent("R2")
        assert.isTrue(yield* quiet)
        assert.isFalse(yield* idle)
      })
  )

  it.effect("tells a document's network idle half a second after its counted requests ended, though Chrome never says so", () =>
    Effect.gen(function*() {
      const { dataIdle, emit, idle, lifecycle, sent } = yield* countingPage
      // Its own document's request, then a GET of its script's; a frame's request, of a document of its own, and a
      // data URL count for nothing.
      yield* sent("L1", "GET", "L1", "Document")
      yield* lifecycle("load")
      assert.isFalse(yield* idle)
      yield* emit("Network.loadingFinished", { requestId: "L1", timestamp: 1, encodedDataLength: 0 })
      yield* sent("R1")
      yield* sent("R2")
      yield* sent("R3", "GET", "L9", "Fetch", "F2")
      yield* sent("R4", "GET", "L1", "Fetch", "F1", "data:text/plain,a")
      assert.isFalse(yield* idle)
      yield* emit("Network.loadingFinished", { requestId: "R1", timestamp: 1, encodedDataLength: 0 })
      assert.isFalse(yield* idle)
      yield* emit("Network.loadingFailed", {
        requestId: "R2",
        timestamp: 1,
        type: "Fetch",
        errorText: "net::ERR_FAILED",
        canceled: false
      })
      // None is in flight, but the last ended just now.
      assert.isFalse(yield* idle)
      yield* TestClock.adjust("499 millis")
      assert.isFalse(yield* idle)
      yield* TestClock.adjust("1 millis")
      assert.isTrue(yield* idle)
      // The page asks for more after, as an app a check puts in its place in the same document does.
      yield* sent("R5")
      assert.isFalse(yield* idle)
      yield* emit("Network.loadingFinished", { requestId: "R5", timestamp: 1, encodedDataLength: 0 })
      yield* TestClock.adjust("500 millis")
      assert.isTrue(yield* idle)
      assert.isTrue(yield* dataIdle)
      // A navigation the page asks for may still bring it its data, by the document it goes to.
      yield* emit("Page.frameRequestedNavigation", {
        frameId: "F1",
        reason: "scriptInitiated",
        url: "https://a.test/next",
        disposition: "currentTab"
      })
      assert.isFalse(yield* dataIdle)
    }))

  it.effect("tells a document idle that holds a body gone silent, or a beacon open two seconds, but not a POST of a script's", () =>
    Effect.gen(function*() {
      const { emit, dataIdle, idle, lifecycle, sent } = yield* countingPage
      yield* lifecycle("load")
      // A fetch() whose response and first data came, and then nothing; and a beacon the site never answers.
      yield* sent("R1")
      yield* emit("Network.responseReceived", {
        requestId: "R1",
        loaderId: "L1",
        timestamp: 1,
        type: "Fetch",
        response: { url: "https://a.test/data/R1", status: 200 },
        hasExtraInfo: false,
        frameId: "F1"
      })
      yield* TestClock.adjust("400 millis")
      yield* emit("Network.dataReceived", { requestId: "R1", timestamp: 1, dataLength: 10, encodedDataLength: 10 })
      yield* sent("R2", "POST", "L1", "Ping")
      assert.isFalse(yield* dataIdle)
      // The body has been silent a second: only the beacon counts, until it has been open two seconds.
      yield* TestClock.adjust("1 second")
      assert.isFalse(yield* dataIdle)
      yield* TestClock.adjust("500 millis")
      assert.isTrue(yield* dataIdle)
      assert.isFalse(yield* idle)
      // The beacon, sent at 400 ms, stops counting at 2.4 s, and the network is idle half a second later.
      yield* TestClock.adjust("999 millis")
      assert.isFalse(yield* idle)
      yield* TestClock.adjust("1 millis")
      assert.isTrue(yield* idle)
      // A POST of the page's script counts until it is answered, as a site's API can answer it with the page's data.
      yield* sent("R3", "POST")
      yield* TestClock.adjust("10 seconds")
      assert.isFalse(yield* idle)
      assert.isFalse(yield* dataIdle)
    }))

  it.effect("tells a document idle once a POST to another Site has had no response for two seconds, but not while one to its own Site waits", () =>
    Effect.gen(function*() {
      const { dataIdle, idle, lifecycle, sent } = yield* countingPage
      yield* lifecycle("load")
      // A report to an analytics service of another Site, never answered.
      yield* sent("R1", "POST", "L1", "Fetch", "F1", "https://collect.b.test/events")
      // Until its two seconds end, it may yet bring the page data; it stops counting then, and the network is idle
      // half a second later.
      yield* TestClock.adjust("2499 millis")
      assert.isFalse(yield* idle)
      assert.isFalse(yield* dataIdle)
      yield* TestClock.adjust("1 millis")
      assert.isTrue(yield* idle)
      assert.isTrue(yield* dataIdle)
      // A POST to another host of the document's own Site counts until it is answered.
      yield* sent("R2", "POST", "L1", "Fetch", "F1", "https://api.a.test/graphql")
      yield* TestClock.adjust("10 seconds")
      assert.isFalse(yield* idle)
      assert.isFalse(yield* dataIdle)
    }))

  // Live, as the snapshot waits a real moment for a document's response.
  it.live("reads the frame again when a document commits while the response of the one it read is waited for", () =>
    Effect.gen(function*() {
      const { snapshot, answer, committed } = yield* snapshotWaiting
      const reading = yield* Effect.forkChild(snapshot())
      yield* answer("L1", "https://a.test/first")
      // L2 commits while L1's response is waited for, and a read after it is answered with L2, by a fiber of
      // its own, so that a snapshot that reads no more fails the assertion rather than the wait.
      yield* committed("https://a.test/second", "L2")
      yield* Effect.forkChild(answer("L2", "https://a.test/second"))
      const after = yield* Fiber.join(reading)
      assert.deepStrictEqual([after.loaderId, after.navigating], ["L2", false])
    }).pipe(Effect.scoped))

  it.live("gives a page that commits during each of its three reads of the frame as still on its way", () =>
    Effect.gen(function*() {
      const { snapshot, answer, committed } = yield* snapshotWaiting
      const reading = yield* Effect.forkChild(snapshot())
      for (const next of [2, 3, 4]) {
        yield* answer(`L${next - 1}`, `https://a.test/${next - 1}`)
        yield* committed(`https://a.test/${next}`, `L${next}`)
      }
      const after = yield* Fiber.join(reading)
      assert.deepStrictEqual([after.loaderId, after.navigating], ["L3", true])
    }).pipe(Effect.scoped))

  it.live("fails with PageCrashed, not a read's timeout, when the renderer crashes as a document commits during the wait", () =>
    Effect.gen(function*() {
      const { snapshot, answer, committed, crashed } = yield* snapshotWaiting
      const reading = yield* Effect.forkChild(Effect.flip(snapshot()))
      yield* answer("L1", "https://a.test/first")
      yield* committed("https://a.test/second", "L2")
      yield* crashed
      // No later read is answered, as a crashed renderer answers none.
      assert.strictEqual((yield* Fiber.join(reading))._tag, "PageCrashed")
    }).pipe(Effect.scoped))

  it.live("fails with PageCrashed, sending no read, when the renderer's crash has been taken before the snapshot", () =>
    Effect.gen(function*() {
      const { browser, page, snapshot, crashed } = yield* snapshotWaiting
      yield* crashed
      // Answered after the crash, so the observer has taken it by then.
      yield* page.send("Browser.getVersion")
      assert.strictEqual((yield* Effect.flip(snapshot()))._tag, "PageCrashed")
      yield* page.send("Page.enable")
      assert.notInclude(yield* sentUntil(browser, "Page.enable"), "Page.getFrameTree")
    }).pipe(Effect.scoped))

  // On the test clock, so that the wait for a response never ends by itself.
  it.effect("fails with PageCrashed when the renderer crashes while the response of the document read is waited for", () =>
    Effect.gen(function*() {
      const { snapshot, answer, crashed } = yield* snapshotWaiting
      const reading = yield* Effect.forkChild(Effect.flip(snapshot()))
      yield* answer("L1", "https://a.test/first")
      yield* crashed
      assert.strictEqual((yield* Fiber.join(reading))._tag, "PageCrashed")
    }).pipe(Effect.scoped))

  it.live("fails with PageCrashed when the renderer crashes while the frame is read again, though no read is answered", () =>
    Effect.gen(function*() {
      const { snapshot, answer, committed, crashed, waitForRead } = yield* snapshotWaiting
      const reading = yield* Effect.forkChild(Effect.flip(snapshot()))
      yield* answer("L1", "https://a.test/first")
      yield* committed("https://a.test/second", "L2")
      // The second read reaches the browser, and the renderer crashes before it is answered.
      yield* waitForRead
      yield* crashed
      assert.strictEqual((yield* Fiber.join(reading))._tag, "PageCrashed")
    }).pipe(Effect.scoped))

  it.live("never gives the document it read as settled when another commits before it gives it", () =>
    Effect.gen(function*() {
      // With a yield after every operation, an event comes after each number of yields following the answer
      // naming L1, up to the first at which the snapshot has already ended. At each number, a run whose event is
      // a navigation's request tells whether the event came before the snapshot was given, as its `navigating`
      // is read then; where it did, the run whose event is L2's commit must not give L1 as settled.
      const settledOld: Array<number> = []
      for (let yields = 0;; yields++) {
        const asked = yield* eventAfterRead(yields, "request")
        const { after, ended } = yield* eventAfterRead(yields, "commit")
        if (asked.after.navigating && after.loaderId === "L1" && !after.navigating) settledOld.push(yields)
        if (ended && asked.ended) break
      }
      assert.deepStrictEqual(settledOld, [])
    }))

  it.live("reads no HTML, and no drawn sizes, of Chrome's PDF viewer, whose page holds none of the PDF's text", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/report.pdf" }
      const { browser, page } = yield* openPage({ document })
      const snapshot = yield* Page.observeDocument(page)
      yield* browser.emit("Network.responseReceived", {
        requestId: "L1",
        loaderId: "L1",
        timestamp: 1,
        type: "Document",
        response: { url: document.url, status: 200, mimeType: "application/pdf" },
        hasExtraInfo: false,
        frameId: "F1"
      }, "S1")
      const { drawnSizes, html, navigation } = yield* Page.readDocument(page, snapshot, { drawnSelector: "iframe" })
      assert.deepStrictEqual([navigation.response?.mimeType, html, drawnSizes], ["application/pdf", "", []])
      yield* page.send("Browser.getVersion")
      const sent = yield* sentUntil(browser, "Browser.getVersion")
      assert.notInclude(sent, "DOM.getOuterHTML")
      assert.notInclude(sent, "DOM.querySelectorAll")
    }))

  it.live("reads again, at the pace of a read made again, as often as the page goes on to another document as it is read", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/1" }
      const { browser, page, committed, responded } = yield* openPage({ document, unanswered: ["DOM.getOuterHTML"] })
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      const told: Array<Page.TakenAway> = []
      const read = yield* Effect.forkChild(
        Page.readDocument(page, snapshot, { readAgain: (taken) => Effect.sync(() => told.push(taken)) })
      )
      // Past the three reads that once ended it: the page goes on as each of four reads is answered, then stays.
      for (const next of [2, 3, 4, 5]) {
        const command = yield* browser.waitFor("DOM.getOuterHTML")
        const url = `https://a.test/${next}`
        yield* committed(url, `L${next}`)
        yield* responded(url, 200, `L${next}`)
        Object.assign(document, { loaderId: `L${next}`, url })
        yield* browser.reply({ id: command.id, result: { outerHTML: `<p>${next - 1}</p>` }, sessionId: "S1" })
      }
      const last = yield* browser.waitFor("DOM.getOuterHTML")
      yield* browser.reply({ id: last.id, result: { outerHTML: "<p>5</p>" }, sessionId: "S1" })
      const { html, navigation } = yield* Fiber.join(read)
      assert.deepStrictEqual([html, navigation.url], ["<p>5</p>", "https://a.test/5"])
      assert.deepStrictEqual(told.map(({ what }) => what), ["document", "document", "document", "document"])
      // The first read again at once, each after it its step later at least.
      assert.isAtLeast((told[2]?.atMs ?? 0) - (told[1]?.atMs ?? 0), 50)
    }))

  it.live("times a document that changed as it was read as the second look at it is asked, not as it is answered", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/1" }
      const unanswered = ["DOM.getOuterHTML"]
      const { browser, page, committed, responded } = yield* openPage({ document, unanswered })
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      const told: Array<Page.TakenAway> = []
      const read = yield* Effect.forkChild(
        Page.readDocument(page, snapshot, { readAgain: (taken) => Effect.sync(() => told.push(taken)) })
      )
      // The page goes on to another document as its HTML is read; the browser then holds the look at the frame
      // after it, as while the page runs a long task.
      const html = yield* browser.waitFor("DOM.getOuterHTML")
      yield* committed("https://a.test/2", "L2")
      yield* responded("https://a.test/2", 200, "L2")
      Object.assign(document, { loaderId: "L2", url: "https://a.test/2" })
      unanswered.push("Page.getFrameTree")
      yield* browser.reply({ id: html.id, result: { outerHTML: "<p>1</p>" }, sessionId: "S1" })
      const look = yield* browser.waitFor("Page.getFrameTree")
      const askedMs = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n)
      yield* Effect.sleep("300 millis")
      unanswered.pop()
      yield* browser.reply({
        id: look.id,
        result: { frameTree: { frame: { id: "F1", ...document } } },
        sessionId: "S1"
      })
      const again = yield* browser.waitFor("DOM.getOuterHTML")
      yield* browser.reply({ id: again.id, result: { outerHTML: "<p>2</p>" }, sessionId: "S1" })
      assert.strictEqual((yield* Fiber.join(read)).html, "<p>2</p>")
      assert.deepStrictEqual(told.map(({ what }) => what), ["document"])
      assert.isAtMost(told[0]?.atMs ?? Infinity, askedMs)
    }))

  it.live("times a document left once, whose read was refused for it, at that refusal, though its next read is slow", () =>
    Effect.gen(function*() {
      const document = { loaderId: "L1", url: "https://a.test/1" }
      const { browser, page, committed, responded } = yield* openPage({
        document,
        unanswered: ["DOM.getOuterHTML", "DOM.describeNode"]
      })
      const snapshot = yield* Page.observeDocument(page)
      yield* responded(document.url, 200, "L1")
      const told: Array<Page.TakenAway> = []
      const read = yield* Effect.forkChild(
        Page.readDocument(page, snapshot, { readAgain: (taken) => Effect.sync(() => told.push(taken)) })
      )
      // The page goes on to another document once, as its HTML is read: the read is refused for the document it
      // named, which names no node by then.
      const first = yield* browser.waitFor("DOM.getOuterHTML")
      yield* committed("https://a.test/2", "L2")
      yield* responded("https://a.test/2", 200, "L2")
      Object.assign(document, { loaderId: "L2", url: "https://a.test/2" })
      const gone = { code: -32000, message: "Could not find node with given id" }
      yield* browser.reply({ id: first.id, error: gone, sessionId: "S1" })
      const check = yield* browser.waitFor("DOM.describeNode")
      yield* browser.reply({ id: check.id, error: gone, sessionId: "S1" })
      // The read made again reads the new document, slowly, as while the page runs a long task.
      const again = yield* browser.waitFor("DOM.getOuterHTML")
      yield* Effect.sleep("300 millis")
      yield* browser.reply({ id: again.id, result: { outerHTML: "<p>2</p>" }, sessionId: "S1" })
      const last = yield* browser.waitFor("DOM.getOuterHTML")
      yield* browser.reply({ id: last.id, result: { outerHTML: "<p>2</p>" }, sessionId: "S1" })
      assert.strictEqual((yield* Fiber.join(read)).html, "<p>2</p>")
      // The refusal, then the change the second look found, which is the same one: both timed at the refusal.
      assert.deepStrictEqual(told.map(({ what }) => what), ["document", "document"])
      assert.strictEqual(told[1]?.atMs, told[0]?.atMs)
    }))

  it.effect("closes the page, and disposes of the BrowserContext, with their scopes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      yield* Effect.gen(function*() {
        yield* Page.open(yield* BrowserContext.make(connection))
      }).pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      const closing = [
        yield* browser.waitFor("Target.closeTarget"),
        yield* browser.waitFor("Target.disposeBrowserContext")
      ]
      assert.deepStrictEqual(closing.map((command) => command.params), [{ targetId: "F1" }, { browserContextId: "C1" }])
    }))

  it.effect("runs what it is given to run before the page closes, through the page, and then closes it", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      yield* Page.open(yield* BrowserContext.make(connection), {
        beforeClose: (page) => Effect.ignore(page.send("Page.setWebLifecycleState", { state: "frozen" }))
      }).pipe(Scope.provide(scope))
      yield* browser.waitFor("Inspector.enable")
      yield* Effect.forkChild(Scope.close(scope, Exit.void))
      const frozen = yield* browser.nextSent
      const closed = yield* browser.nextSent
      assert.deepStrictEqual(
        [frozen, closed].map((command) => [command.sessionId, command.method, command.params]),
        [["S1", "Page.setWebLifecycleState", { state: "frozen" }], [undefined, "Target.closeTarget", {
          targetId: "F1"
        }]]
      )
    }))

  it.effect("closes the page at once when opening it fails", () =>
    Effect.gen(function*() {
      const answer = answers({})
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Inspector.enable" ? { error: { code: -32000, message: "Target crashed" } } : answer(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const error = yield* Effect.flip(Page.open(yield* BrowserContext.make(connection)))
      assert.strictEqual(error._tag, "CdpProtocolError")
      // Sent while this test's own scope is still open.
      const closed = yield* browser.waitFor("Target.closeTarget")
      assert.deepStrictEqual(closed.params, { targetId: "F1" })
    }))
})

describe("Page.navigate and Page.open, when the browser does not answer their cleanup", () => {
  it.effect("gives a navigation up by its time though the browser does not answer the stop of its loading", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate", "Page.stopLoading"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const navigating = yield* Effect.forkChild(Page.navigate(page, "https://a.test/", { maxWait: "100 millis" }))
      yield* browser.waitFor("Page.navigate")
      yield* TestClock.adjust("150 millis")
      yield* browser.waitFor("Page.stopLoading")
      yield* settle(() => navigating.pollUnsafe() !== undefined)
      const ended = navigating.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended) && !ended.value.loaded)
    }).pipe(Effect.scoped))

  it.effect("closes a BrowserContext's scope though the browser does not answer its disposal", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Target.disposeBrowserContext"] }))
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      yield* BrowserContext.make(connection).pipe(Scope.provide(scope))
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* browser.waitFor("Target.disposeBrowserContext")
      yield* settle(() => closing.pollUnsafe() !== undefined)
      assert.isDefined(closing.pollUnsafe())
    }).pipe(Effect.scoped))

  it.effect("closes a page's scope though the browser does not answer the close of its target", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Target.closeTarget"] }))
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection)
      const scope = yield* Scope.make()
      yield* Page.open(context).pipe(Scope.provide(scope))
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* browser.waitFor("Target.closeTarget")
      yield* settle(() => closing.pollUnsafe() !== undefined)
      assert.isDefined(closing.pollUnsafe())
    }).pipe(Effect.scoped))
})

/**
 * Makes what `make` makes, given up after 100 ms, and gives the browser's
 * answer to `method` only `lateBy` after that.
 */
const givenUp = <A>(
  method: string,
  make: (connection: Connection.Connection) => Effect.Effect<A, unknown, Scope.Scope>,
  late: object,
  lateBy: Duration.Input = 0
) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser(answers({ unanswered: [method] }))
    const connection = yield* Connection.make(browser.transport)
    const making = yield* Effect.forkChild(make(connection).pipe(Effect.timeoutOption("100 millis"), Effect.scoped))
    const asked = yield* browser.waitFor(method)
    yield* TestClock.adjust("150 millis")
    yield* settle(() => making.pollUnsafe() !== undefined)
    assert.deepStrictEqual(making.pollUnsafe(), Exit.succeed(Option.none()))
    yield* TestClock.adjust(lateBy)
    yield* browser.reply({ id: asked.id, result: late })
    return browser
  })

describe("BrowserContext.make and Page.open, when the browser answers their making late", () => {
  it.effect("stops waiting for a BrowserContext the browser has not made, and disposes of it once it has", () =>
    Effect.gen(function*() {
      const browser = yield* givenUp("Target.createBrowserContext", BrowserContext.make, { browserContextId: "C9" })
      const disposed = yield* browser.waitFor("Target.disposeBrowserContext")
      assert.deepStrictEqual(disposed.params, { browserContextId: "C9" })
    }).pipe(Effect.scoped))

  it.effect("stops waiting for a page the browser has not opened, and closes it once it has", () =>
    Effect.gen(function*() {
      const browser = yield* givenUp(
        "Target.createTarget",
        (connection) => Effect.flatMap(BrowserContext.make(connection), Page.open),
        { targetId: "F9" }
      )
      const closed = yield* browser.waitFor("Target.closeTarget")
      assert.deepStrictEqual(closed.params, { targetId: "F9" })
    }).pipe(Effect.scoped))

  it.effect("disposes of a BrowserContext, a Session's included, and closes a page, the browser makes past a command's timeout", () =>
    Effect.gen(function*() {
      const context = yield* givenUp(
        "Target.createBrowserContext",
        BrowserContext.make,
        { browserContextId: "C9" },
        "1 minute"
      )
      assert.deepStrictEqual((yield* context.waitFor("Target.disposeBrowserContext")).params, {
        browserContextId: "C9"
      })
      const page = yield* givenUp(
        "Target.createTarget",
        (connection) => Effect.flatMap(BrowserContext.make(connection), Page.open),
        { targetId: "F9" },
        "1 minute"
      )
      assert.deepStrictEqual((yield* page.waitFor("Target.closeTarget")).params, { targetId: "F9" })
      // A Session's BrowserContext, which Xrio Browser makes with its Persona.
      const session = yield* givenUp(
        "Xrio.createSessionContext",
        (connection) => BrowserContext.make(connection, { session: { persona } }),
        { browserContextId: "C9" },
        "1 minute"
      )
      assert.deepStrictEqual((yield* session.waitFor("Target.disposeBrowserContext")).params, {
        browserContextId: "C9"
      })
    }).pipe(Effect.scoped))

  it.effect("fails a caller that waits for a BrowserContext, a Session's included, or a page past a command's timeout, as any command", () =>
    Effect.gen(function*() {
      const makers: ReadonlyArray<
        readonly [string, (connection: Connection.Connection) => Effect.Effect<unknown, unknown, Scope.Scope>]
      > = [
        ["Target.createBrowserContext", BrowserContext.make],
        ["Xrio.createSessionContext", (connection) => BrowserContext.make(connection, { session: { persona } })],
        ["Target.createTarget", (connection) => Effect.flatMap(BrowserContext.make(connection), Page.open)]
      ]
      for (const [method, make] of makers) {
        const browser = yield* makeFakeBrowser(answers({ unanswered: [method] }))
        const connection = yield* Connection.make(browser.transport)
        const making = yield* Effect.forkChild(Effect.scoped(make(connection)))
        yield* browser.waitFor(method)
        yield* TestClock.adjust(Connection.defaultTimeout)
        yield* settle(() => making.pollUnsafe() !== undefined)
        const ended = making.pollUnsafe()
        assert.deepStrictEqual(
          ended !== undefined && Exit.isFailure(ended) ? Cause.squash(ended.cause) : ended,
          new CdpTimeout({ method, timeoutMs: 30_000 })
        )
      }
    }).pipe(Effect.scoped))
})

describe("BrowserContext", () => {
  it.effect("sends all of a proxied BrowserContext's traffic through the proxy, loopback included", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      yield* BrowserContext.make(connection, { proxyServer: "http://127.0.0.1:8080" })
      const created = yield* browser.waitFor("Target.createBrowserContext")
      assert.deepStrictEqual(created.params, { proxyServer: "http://127.0.0.1:8080", proxyBypassList: "<-loopback>" })
    }))
})

/**
 * A page whose browser answers a held document's body as `body`, as much
 * of it at a time as is asked for, refuses to take it back when told to, or
 * only the second time,
 * refuses to give the body as a stream when told to, and refuses to fail
 * the request when told to.
 */
const pageHolding = (
  body: string,
  refuseHandBack: boolean | "second",
  refuseStream = false,
  refuseFail = false
) =>
  Effect.gen(function*() {
    const page = answers({ navigate: { frameId: "F1", loaderId: "L1" } })
    const bytes = Buffer.from(body)
    let read = 0
    let handedBack = 0
    const browser = yield* makeFakeBrowser((command) => {
      switch (command.method) {
        case "Fetch.takeResponseBodyAsStream":
          return refuseStream
            ? {
              error: {
                code: -32000,
                message: "Can only get response body on HeadersReceived pattern matched requests."
              }
            }
            : { result: { stream: "H1" } }
        case "IO.read": {
          // As much as was asked for, as the browser gives it.
          const asked = command.params
          const size = typeof asked === "object" && asked !== null && "size" in asked && typeof asked.size === "number"
            ? asked.size
            : bytes.length
          const piece = bytes.subarray(read, read + size)
          read += piece.length
          return { result: { data: piece.toString("base64"), base64Encoded: true, eof: read >= bytes.length } }
        }
        case "Fetch.fulfillRequest":
          handedBack++
          return refuseHandBack === true || (refuseHandBack === "second" && handedBack === 2)
            ? { error: { code: -32000, message: "Invalid InterceptionId." } }
            : { result: {} }
        case "Fetch.failRequest":
          return refuseFail ? { error: { code: -32000, message: "Invalid InterceptionId." } } : { result: {} }
        default:
          return page(command)
      }
    })
    const connection = yield* Connection.make(browser.transport)
    return { browser, page: yield* Page.open(yield* BrowserContext.make(connection)) }
  })

/** The browser pausing a response to the page's document, `L1` unless `networkId` says another loader's. */
const paused = (browser: FakeBrowser, networkId = "L1") =>
  browser.emit("Fetch.requestPaused", {
    requestId: `R${networkId.slice(1)}`,
    request: { url: "https://a.test/", method: "GET", headers: {} },
    frameId: "F1",
    resourceType: "Document",
    responseStatusCode: 200,
    responseHeaders: [{ name: "content-type", value: "application/pdf" }],
    networkId
  }, "S1")

/** The browser pausing the held navigation's response, `R1`, as a PDF of `length` bytes by its headers. */
const pausedHeld = (browser: FakeBrowser, length?: number) =>
  browser.emit("Fetch.requestPaused", {
    requestId: "R1",
    request: { url: "https://a.test/", method: "GET", headers: {} },
    frameId: "F1",
    resourceType: "Document",
    responseStatusCode: 200,
    responseHeaders: [
      { name: "content-type", value: "application/pdf" },
      ...(length === undefined ? [] : [{ name: "content-length", value: String(length) }])
    ],
    networkId: "L1"
  }, "S1")

/** Lets the fibers the browser's messages woke run, until `done` or a while has gone by. */
const settle = (done: () => boolean) =>
  Effect.gen(function*() {
    for (let turn = 0; turn < 200 && !done(); turn++) yield* Effect.yieldNow
  })

/** The browser pausing a response to the page's document `networkId`, a PDF by its headers, with `status`. */
const pausedDocument = (browser: FakeBrowser, requestId: string, networkId: string, status = 200) =>
  browser.emit("Fetch.requestPaused", {
    requestId,
    request: { url: "https://a.test/", method: "GET", headers: {} },
    frameId: "F1",
    resourceType: "Document",
    responseStatusCode: status,
    responseHeaders: [{ name: "content-type", value: "application/pdf" }],
    networkId
  }, "S1")

/** The browser pausing a redirect, `status`, of the frame `frameId`'s document at `url`, to `location`. */
const pausedRedirect = (
  browser: FakeBrowser,
  requestId: string,
  url: string,
  location: string,
  options: {
    readonly frameId?: string
    readonly status?: number
    readonly redirectedRequestId?: string
    readonly networkId?: string
    /** Whether it carries the reason the browser gives a redirect it makes for a page sent through. */
    readonly answered?: boolean
    /** The method of the request it answers, `GET` unless given. */
    readonly method?: string
  } = {}
) =>
  browser.emit("Fetch.requestPaused", {
    requestId,
    request: { url, method: options.method ?? "GET", headers: {} },
    frameId: options.frameId ?? "F1",
    resourceType: "Document",
    responseStatusCode: options.status ?? 302,
    responseHeaders: [
      { name: "location", value: location },
      ...(options.answered === true ? [{ name: "Non-Authoritative-Reason", value: "Answered" }] : [])
    ],
    networkId: options.networkId ?? "L1",
    ...(options.redirectedRequestId === undefined ? {} : { redirectedRequestId: options.redirectedRequestId })
  }, "S1")

/** The browser committing the document `loaderId` in the frame `frameId`, the main frame unless `parentId` is given. */
const commits = (browser: FakeBrowser, loaderId: string, frameId = "F1", parentId?: string) =>
  browser.emit("Page.frameNavigated", {
    frame: { id: frameId, loaderId, url: "https://a.test/", ...(parentId === undefined ? {} : { parentId }) },
    type: "Navigation"
  }, "S1")

/** A command's refusal, as the browser writes one. */
interface Refusal {
  readonly code: number
  readonly message: string
}

// The browser's refusal to fail a request it no longer has, and of a command on a page it no longer has.
const invalidInterception: Refusal = { code: -32000, message: "Invalid InterceptionId." }
const sessionGone: Refusal = { code: -32001, message: "Session with given id not found" }

/**
 * A page whose browser holds the navigation's response with a zip's body of
 * 4 KiB, given 16 bytes at a time, leaves `unanswered` unanswered, and
 * refuses to fail the request, or to give the body's stream, with the errors
 * `refusals` gives.
 */
const zipHolding = (
  unanswered: ReadonlyArray<string>,
  refusals: { readonly failing?: Refusal; readonly stream?: Refusal } = {}
) =>
  Effect.gen(function*() {
    const body = Buffer.from("PK\u0003\u0004".padEnd(4096, "a"), "latin1")
    let read = 0
    const browser = yield* makeFakeBrowser((command) => {
      if (command.method === "Fetch.takeResponseBodyAsStream") {
        return refusals.stream === undefined ? { result: { stream: "H1" } } : { error: refusals.stream }
      }
      if (command.method === "IO.read") {
        const piece = body.subarray(read, read + 16)
        read += piece.length
        return { result: { data: piece.toString("base64"), base64Encoded: true, eof: read >= body.length } }
      }
      if (command.method === "Fetch.failRequest" && refusals.failing !== undefined) return { error: refusals.failing }
      return answers({ unanswered })(command)
    })
    const connection = yield* Connection.make(browser.transport)
    return { browser, page: yield* Page.open(yield* BrowserContext.make(connection)) }
  })

describe("Page.navigateHeld, reading its body", () => {
  it.effect("reads no more than a body's first bytes when keepRest keeps none of the rest, and all of it otherwise", () =>
    Effect.gen(function*() {
      for (const kept of [false, true]) {
        const body = Buffer.from("PK\u0003\u0004".padEnd(4096, "a"), "latin1")
        const asked: Array<number> = []
        let read = 0
        const browser = yield* makeFakeBrowser((command) => {
          if (command.method === "Fetch.takeResponseBodyAsStream") return { result: { stream: "H1" } }
          if (command.method === "IO.read") {
            const params = command.params
            const size =
              typeof params === "object" && params !== null && "size" in params && typeof params.size === "number"
                ? params.size
                : body.length
            asked.push(size)
            const piece = body.subarray(read, read + size)
            read += piece.length
            return { result: { data: piece.toString("base64"), base64Encoded: true, eof: read >= body.length } }
          }
          return answers({ unanswered: ["Page.navigate"] })(command)
        })
        const connection = yield* Connection.make(browser.transport)
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const starts: Array<string> = []
        const holding = yield* Effect.forkChild(
          Page.navigateHeld(page, "https://a.test/", {
            maxWait: "30 seconds",
            maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
            keepRest: {
              startBytes: () => 16,
              keep: (response, start) => {
                starts.push(`${response.url} ${Buffer.from(start).toString("latin1").slice(0, 4)} ${start.length}`)
                return kept
              }
            }
          })
        )
        yield* browser.waitFor("Page.navigate")
        yield* pausedHeld(browser)
        yield* browser.waitFor("Fetch.failRequest")
        // The navigation the failed request ends is never answered here: the hold waits a command's time for it.
        yield* TestClock.adjust("30 seconds")
        const held = yield* Fiber.join(holding)
        assert.deepStrictEqual(starts, [`https://a.test/ PK\u0003\u0004 16`], String(kept))
        assert.strictEqual(Option.getOrUndefined(held)?.body.length, kept ? body.length : 16, String(kept))
        assert.strictEqual(asked[0], 16, String(kept))
        if (!kept) assert.lengthOf(asked, 1)
      }
    }).pipe(Effect.scoped))

  it.effect("gives the response held, its first bytes read, however late the browser answers what follows", () =>
    Effect.gen(function*() {
      const navigationFailed = { error: { code: -32000, message: "Cannot navigate" } }
      const aborted = { result: { frameId: "F1", loaderId: "L1", errorText: "net::ERR_ABORTED" } }
      const cases: ReadonlyArray<{
        readonly name: string
        readonly unanswered: ReadonlyArray<string>
        readonly refuses?: Refusal
        // The browser answers `Fetch.enable` 8 seconds into the hold's 10, which its time counts.
        readonly slowEnable?: boolean
        // What the browser does once the request's failing is sent: answers the navigation, or crashes.
        readonly after?: typeof aborted | typeof navigationFailed | "crash"
      }> = [
        // The browser ends the navigation for the failed request before it answers the failing.
        { name: "navigation ended first", unanswered: ["Page.navigate", "Fetch.failRequest"], after: aborted },
        // The request is no longer the browser's to fail.
        { name: "failing refused", unanswered: ["Page.navigate"], refuses: invalidInterception },
        // The page is gone by the time the failing comes, which ends the hold as a crash does.
        { name: "page gone at the failing", unanswered: ["Page.navigate"], refuses: sessionGone },
        // Neither the failing nor the navigation answered by the hold's time.
        { name: "nothing answered", unanswered: ["Page.navigate", "Fetch.failRequest"] },
        // The failing answered, and the navigation it ends never.
        { name: "navigation unanswered", unanswered: ["Page.navigate"] },
        // The navigation's command fails, before the failing is answered and after.
        {
          name: "navigation failed first",
          unanswered: ["Page.navigate", "Fetch.failRequest"],
          after: navigationFailed
        },
        { name: "navigation failed after", unanswered: ["Page.navigate"], after: navigationFailed },
        // The renderer crashes, before the failing is answered and after: the page ended, not one command.
        { name: "crash first", unanswered: ["Page.navigate", "Fetch.failRequest"], after: "crash" },
        { name: "crash after", unanswered: ["Page.navigate"], after: "crash" },
        // Interception enabled late, the failing answered, and the navigation it ends never.
        { name: "enabled late", unanswered: ["Fetch.enable", "Page.navigate"], slowEnable: true }
      ]
      for (const held of cases) {
        const { browser, page } = yield* zipHolding(
          held.unanswered,
          held.refuses === undefined ? {} : { failing: held.refuses }
        )
        const holding = yield* Effect.forkChild(
          Page.navigateHeld(page, "https://a.test/", {
            maxWait: "10 seconds",
            maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
            keepRest: { startBytes: () => 16, keep: () => false }
          })
        )
        if (held.slowEnable === true) {
          const enable = yield* browser.waitFor("Fetch.enable")
          yield* TestClock.adjust("8 seconds")
          yield* browser.reply({ id: enable.id, result: {}, sessionId: "S1" })
        }
        const navigating = yield* browser.waitFor("Page.navigate")
        yield* pausedHeld(browser)
        yield* browser.waitFor("Fetch.failRequest")
        if (held.after === "crash") yield* browser.emit("Inspector.targetCrashed", {}, "S1")
        else if (held.after !== undefined) yield* browser.reply({ id: navigating.id, ...held.after, sessionId: "S1" })
        // At most the hold's time, its 10 seconds: ended by then, not by the test's own time.
        yield* TestClock.adjust(held.slowEnable === true ? "2 seconds" : "10 seconds")
        yield* settle(() => holding.pollUnsafe() !== undefined)
        assert.isDefined(holding.pollUnsafe(), held.name)
        const ended = yield* Effect.result(Fiber.join(holding))
        assert.deepStrictEqual(
          Result.isSuccess(ended) ? Option.getOrUndefined(ended.success)?.body.length : ended.failure._tag,
          held.after === "crash" ? "PageCrashed" : held.refuses === sessionGone ? "CdpTargetGone" : 16,
          held.name
        )
      }
    }).pipe(Effect.scoped))

  it.effect("fails with the read's own failure when failing the request fails too, unless the page is gone", () =>
    Effect.gen(function*() {
      const cases = [
        { failing: invalidInterception, ends: "CdpProtocolError Fetch.takeResponseBodyAsStream" },
        { failing: sessionGone, ends: "CdpTargetGone Fetch.failRequest" }
      ] as const
      for (const { ends, failing } of cases) {
        const { browser, page } = yield* zipHolding(["Page.navigate"], {
          stream: { code: -32000, message: "Body stream unavailable" },
          failing
        })
        const holding = yield* Effect.forkChild(
          Page.navigateHeld(page, "https://a.test/", {
            maxWait: "10 seconds",
            maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
            keepRest: { startBytes: () => 16, keep: () => false }
          })
        )
        yield* browser.waitFor("Page.navigate")
        yield* pausedHeld(browser)
        yield* browser.waitFor("Fetch.failRequest")
        const error = yield* Effect.flip(Fiber.join(holding))
        assert.strictEqual(`${error._tag} ${"method" in error ? error.method : ""}`, ends, failing.message)
      }
    }).pipe(Effect.scoped))

  it.effect("fails with PageCrashed at once when the renderer crashes while interception is being enabled", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* zipHolding(["Fetch.enable", "Page.navigate"])
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "10 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
          keepRest: { startBytes: () => 16, keep: () => false }
        })
      )
      yield* browser.waitFor("Fetch.enable")
      yield* TestClock.adjust("1 second")
      yield* browser.emit("Inspector.targetCrashed", {}, "S1")
      // Ended by the crash, a second into the hold's 10.
      yield* settle(() => holding.pollUnsafe() !== undefined)
      assert.isDefined(holding.pollUnsafe())
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "PageCrashed")
    }).pipe(Effect.scoped))

  it.effect("gives no response at its time when the browser never answers interception's enabling", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* zipHolding(["Fetch.enable", "Page.navigate"])
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "10 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
          keepRest: { startBytes: () => 16, keep: () => false }
        })
      )
      yield* browser.waitFor("Fetch.enable")
      yield* TestClock.adjust("10 seconds")
      yield* settle(() => holding.pollUnsafe() !== undefined)
      assert.isDefined(holding.pollUnsafe())
      assert.isTrue(Option.isNone(yield* Fiber.join(holding)))
    }).pipe(Effect.scoped))

  it.effect("asks for no body's stream when keepRest keeps none of it from its headers alone", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(
        answers({ unanswered: ["Page.navigate", "Fetch.takeResponseBodyAsStream"] })
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
          keepRest: { startBytes: () => 0, keep: () => false }
        })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser)
      // The first command after the pause fails the request: no stream is asked for.
      assert.strictEqual((yield* browser.nextSent).method, "Fetch.failRequest")
      yield* TestClock.adjust("30 seconds")
      const held = yield* Fiber.join(holding)
      assert.strictEqual(Option.getOrUndefined(held)?.body.length, 0)
    }).pipe(Effect.scoped))

  it.effect("gives up within its time a body the browser does not give", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(
        answers({ unanswered: ["Page.navigate", "Fetch.takeResponseBodyAsStream"] })
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser)
      yield* browser.waitFor("Fetch.takeResponseBodyAsStream")
      yield* TestClock.adjust("200 millis")
      assert.isTrue(Option.isNone(yield* Fiber.join(holding)))
    }).pipe(Effect.scoped))

  it.effect("ends within its time when the browser does not answer the closing of a body's stream", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Fetch.takeResponseBodyAsStream"
          ? { result: { stream: "H1" } }
          : answers({ unanswered: ["Page.navigate", "IO.read", "IO.close"] })(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser)
      yield* browser.waitFor("IO.read")
      yield* TestClock.adjust("200 millis")
      yield* browser.waitFor("IO.close")
      // The close is never answered; the navigation ends without its answer.
      yield* settle(() => holding.pollUnsafe() !== undefined)
      const ended = holding.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended) && Option.isNone(ended.value))
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge though failing its request takes past its time", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate", "Fetch.failRequest"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser, 2048)
      yield* browser.waitFor("Fetch.failRequest")
      yield* TestClock.adjust("200 millis")
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge, not PageCrashed, when the renderer crashes while the refused body's failing waits", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate", "Fetch.failRequest"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "30 seconds", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser, 2048)
      yield* browser.waitFor("Fetch.failRequest")
      // The crash comes while the failing of the body found past the bound waits for the browser's answer.
      yield* browser.emit("Inspector.targetCrashed", {}, "S1")
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge when the connection closes while the refused body's failing waits", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate", "Fetch.failRequest"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const refused: Array<string> = []
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024),
          onRefused: (refusal) => void refused.push(refusal.url)
        })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser, 2048)
      yield* browser.waitFor("Fetch.failRequest")
      // Told before its failing went to the browser.
      assert.deepStrictEqual(refused, ["https://a.test/"])
      yield* browser.close
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge when the connection closes as the stream of a body read past its bound closes", () =>
    Effect.gen(function*() {
      const script = answers({ unanswered: ["Page.navigate", "IO.close", "Fetch.failRequest"] })
      const refused: Array<string> = []
      // How many refusals the caller had been told of as the stream's close reached the browser.
      const toldByClose: Array<number> = []
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "IO.close") toldByClose.push(refused.length)
        return command.method === "Fetch.takeResponseBodyAsStream"
          ? { result: { stream: "H1" } }
          : command.method === "IO.read"
          // A byte past the bound in one read, with no Content-Length to say so first.
          ? { result: { data: Buffer.alloc(1025, "a").toString("base64"), base64Encoded: true, eof: false } }
          : script(command)
      })
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024),
          onRefused: (refusal) => void refused.push(refusal.url)
        })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser)
      yield* browser.waitFor("IO.close")
      // Told as the reader found it, before the stream's close went to the browser, which closes the connection.
      assert.deepStrictEqual([toldByClose, refused], [[1], ["https://a.test/"]])
      yield* browser.close
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge by its time though the browser does not answer the stop of its loading", () =>
    Effect.gen(function*() {
      // The first stop of the page's loading left for the test to answer; those after, answered.
      let stops = 0
      const script = answers({ unanswered: ["Page.navigate"] })
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Page.stopLoading" && stops++ === 0 ? undefined : script(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser, 2048)
      yield* browser.waitFor("Fetch.failRequest")
      yield* TestClock.adjust("200 millis")
      const stop = yield* browser.waitFor("Page.stopLoading")
      // The stop is not answered; the hold ends without it.
      yield* settle(() => holding.pollUnsafe() !== undefined)
      const ended = holding.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isFailure(ended))
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
      // What reads the page's bodies next waits for the release to end before it enables the domain again, as a
      // later hold does.
      const next = yield* Effect.forkChild(
        Page.readDocumentBodies(page, { decide: () => "read", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* settle(() => false)
      yield* browser.reply({ id: stop.id, result: {}, sessionId: "S1" })
      assert.deepStrictEqual(yield* sentUntil(browser, "Fetch.enable"), ["Fetch.disable", "Fetch.enable"])
      yield* Fiber.interrupt(next)
    }).pipe(Effect.scoped))

  it.effect("gives up within its own time, counting its wait for an earlier hold's release", () =>
    Effect.gen(function*() {
      let stops = 0
      const script = answers({ unanswered: ["Page.navigate"] })
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Page.stopLoading" && stops++ === 0 ? undefined : script(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const first = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* TestClock.adjust("200 millis")
      yield* browser.waitFor("Page.stopLoading")
      yield* settle(() => first.pollUnsafe() !== undefined)
      // The first hold's release unanswered: the second waits for it, but no longer than its own 100 ms.
      const second = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* settle(() => false)
      yield* TestClock.adjust("150 millis")
      yield* settle(() => second.pollUnsafe() !== undefined)
      const ended = second.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended) && Option.isNone(ended.value))
    }).pipe(Effect.scoped))

  it.effect("counts its wait for an earlier release on the monotonic clock, though the wall clock steps back", () =>
    Effect.gen(function*() {
      let stops = 0
      const script = answers({ unanswered: ["Page.navigate"] })
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Page.stopLoading" && stops++ === 0 ? undefined : script(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const first = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* TestClock.adjust("200 millis")
      const stop = yield* browser.waitFor("Page.stopLoading")
      yield* settle(() => first.pollUnsafe() !== undefined)
      const { clock, step } = yield* steppableWallClock
      const second = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "100 millis", maxBodyBytes: Page.BodyBytes.make(1024) })
          .pipe(Effect.provideService(Clock.Clock, clock))
      )
      yield* settle(() => false)
      // The release ends 40 ms in, the wall clock having stepped back a second meanwhile.
      yield* TestClock.adjust("40 millis")
      step(-1000)
      yield* browser.reply({ id: stop.id, result: {}, sessionId: "S1" })
      yield* settle(() => false)
      yield* TestClock.adjust("70 millis")
      yield* settle(() => second.pollUnsafe() !== undefined)
      const ended = second.pollUnsafe()
      assert.isTrue(ended !== undefined && Exit.isSuccess(ended) && Option.isNone(ended.value))
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge though the browser refuses to fail its request", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Fetch.failRequest"
          ? { error: { code: -32000, message: "Invalid InterceptionId." } }
          : answers({ unanswered: ["Page.navigate"] })(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "30 seconds", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser, 2048)
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
    }).pipe(Effect.scoped))

  it.effect("fails with BodyTooLarge though the navigation it fails is answered first", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate", "Fetch.failRequest"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", { maxWait: "30 seconds", maxBodyBytes: Page.BodyBytes.make(1024) })
      )
      const navigate = yield* browser.waitFor("Page.navigate")
      yield* pausedHeld(browser, 2048)
      const fail = yield* browser.waitFor("Fetch.failRequest")
      // The navigation the failure ends, answered before the failure is.
      yield* browser.reply({
        id: navigate.id,
        result: { frameId: "F1", loaderId: "L1", errorText: "net::ERR_ABORTED" },
        sessionId: "S1"
      })
      yield* browser.reply({ id: fail.id, result: {}, sessionId: "S1" })
      assert.strictEqual((yield* Effect.flip(Fiber.join(holding)))._tag, "BodyTooLarge")
    }).pipe(Effect.scoped))

  it.effect("asks mayFollow of each redirect, and fails one it refuses before following it, though the navigation ends first", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate", "Fetch.failRequest"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const asked: Array<string> = []
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024),
          mayFollow: ({ status, target, url }) =>
            Effect.sync(() => {
              asked.push(`${status} ${url} ${target}`)
              return !target.startsWith("https://b.test/")
            })
        })
      )
      const navigate = yield* browser.waitFor("Page.navigate")
      yield* pausedRedirect(browser, "R1", "https://a.test/", "/next?step=2")
      const goOn = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R2", "https://a.test/next?step=2", "https://b.test/out", {
        status: 301,
        redirectedRequestId: "R1"
      })
      const fail = yield* browser.waitFor("Fetch.failRequest")
      // The navigation the failure ends, answered before the failure is.
      yield* browser.reply({
        id: navigate.id,
        result: { frameId: "F1", loaderId: "L1", errorText: "net::ERR_ABORTED" },
        sessionId: "S1"
      })
      yield* browser.reply({ id: fail.id, result: {}, sessionId: "S1" })
      const error = yield* Effect.flip(Fiber.join(holding))
      assert.deepStrictEqual([goOn.params, fail.params, asked], [
        { requestId: "R1" },
        { requestId: "R2", errorReason: "Aborted" },
        ["302 https://a.test/ https://a.test/next?step=2", "301 https://a.test/next?step=2 https://b.test/out"]
      ])
      assert.deepInclude(error, {
        _tag: "RedirectRefused",
        url: "https://a.test/next?step=2",
        target: "https://b.test/out"
      })
    }).pipe(Effect.scoped))

  it.effect("holds a redirect past maxRedirects without asking mayFollow of it", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.navigate"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const asked: Array<string> = []
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024),
          maxRedirects: 1,
          mayFollow: ({ target }) => Effect.sync(() => asked.push(target) > 0)
        })
      )
      yield* browser.waitFor("Page.navigate")
      yield* pausedRedirect(browser, "R1", "https://a.test/", "/next")
      yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R2", "https://a.test/next", "/last", { redirectedRequestId: "R1" })
      yield* browser.waitFor("Fetch.failRequest")
      // The navigation the failed request ends is never answered here: the hold waits a command's time for it.
      yield* TestClock.adjust("30 seconds")
      const held = yield* Fiber.join(holding)
      assert.deepStrictEqual([Option.getOrUndefined(held)?.url, Option.getOrUndefined(held)?.status, asked], [
        "https://a.test/next",
        302,
        ["https://a.test/next"]
      ])
    }).pipe(Effect.scoped))

  it.effect("sends on the browser's own redirect from the page a navigation is sent through, neither counted nor asked of", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Xrio.navigateThrough"] }))
      const connection = yield* Connection.make(browser.transport)
      const browserContext = yield* BrowserContext.make(connection)
      const page = yield* Page.open(browserContext)
      const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
      const asked: Array<string> = []
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024),
          maxRedirects: 1,
          referrer: "https://b.test/",
          through: { url: through, browserContext },
          mayFollow: ({ target }) => Effect.sync(() => asked.push(target) > 0)
        })
      )
      yield* browser.waitFor("Xrio.navigateThrough")
      // The browser's answer to the first request for the page sent through.
      yield* pausedRedirect(browser, "R1", through, "https://a.test/", { answered: true })
      const answered = yield* browser.waitFor("Fetch.continueRequest")
      // The site's one redirect followed, back to the page sent through, whose server's own redirect is the next.
      yield* pausedRedirect(browser, "R2", "https://a.test/", through, { redirectedRequestId: "R1" })
      const followed = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R3", through, "/again", { redirectedRequestId: "R2" })
      yield* browser.waitFor("Fetch.failRequest")
      // The navigation the failed request ends is never answered here: the hold waits a command's time for it.
      yield* TestClock.adjust("30 seconds")
      const held = yield* Fiber.join(holding)
      assert.deepStrictEqual(
        [
          answered.params,
          followed.params,
          Option.getOrUndefined(held)?.url,
          Option.getOrUndefined(held)?.status,
          asked
        ],
        [{ requestId: "R1" }, { requestId: "R2" }, through, 302, [through]]
      )
    }).pipe(Effect.scoped))

  it.effect("starts the redirect count again at the browser's own redirect from the page sent through, on a restart", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Xrio.navigateThrough"] }))
      const connection = yield* Connection.make(browser.transport)
      const browserContext = yield* BrowserContext.make(connection)
      const page = yield* Page.open(browserContext)
      const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
      const holding = yield* Effect.forkChild(
        Page.navigateHeld(page, "https://a.test/", {
          maxWait: "30 seconds",
          maxBodyBytes: Page.BodyBytes.make(1024),
          maxRedirects: 1,
          referrer: "https://b.test/",
          through: { url: through, browserContext }
        })
      )
      yield* browser.waitFor("Xrio.navigateThrough")
      // The first chain: the browser's redirect, then the site's one redirect, followed.
      yield* pausedRedirect(browser, "R1", through, "https://a.test/", { answered: true })
      yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R2", "https://a.test/", "/next", { redirectedRequestId: "R1" })
      yield* browser.waitFor("Fetch.continueRequest")
      // A Critical-CH restart's return through the page sent through, answered by the browser again: the
      // restarted chain's one redirect is followed too, and the one after it held.
      yield* pausedRedirect(browser, "R3", through, "https://a.test/", { answered: true })
      yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R4", "https://a.test/", "/next", { redirectedRequestId: "R3" })
      const followed = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R5", "https://a.test/next", "/last", { redirectedRequestId: "R4" })
      yield* browser.waitFor("Fetch.failRequest")
      yield* TestClock.adjust("30 seconds")
      const held = yield* Fiber.join(holding)
      assert.deepStrictEqual([followed.params, Option.getOrUndefined(held)?.url], [
        { requestId: "R4" },
        "https://a.test/next"
      ])
    }).pipe(Effect.scoped))
})

describe("Page.redirectTarget", () => {
  it("resolves the first Location that is not empty against the response's URL, or gives the header as sent", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["/next?step=2"], "https://a.test/next?step=2"],
      [["other"], "https://a.test/dir/other"],
      [["//b.test/x"], "https://b.test/x"],
      [["", "HTTPS://B.TEST:443/./y"], "https://b.test/y"],
      [["mailto:rivers@example.com"], "mailto:rivers@example.com"],
      [["http://[broken"], "http://[broken"]
    ]
    for (const [locations, target] of cases) {
      const headers = [
        { name: "content-type", value: "text/html" },
        ...locations.map((value) => ({ name: "Location", value }))
      ]
      assert.strictEqual(Page.redirectTarget("https://a.test/dir/page", headers), target, locations.join(" "))
    }
  })
})

describe("Page.readDocumentBodies", () => {
  it.effect("names each response it reads by the times its document's request was sent before it", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const read: Array<readonly [string, number, number]> = []
      yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        onRead: ({ loaderId, sentBefore, status }) => Effect.sync(() => void read.push([loaderId, sentBefore, status])),
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      // A 302, then a 503 sent as a PDF; then another document's 200, and a
      // frame's request, which is no document of the page's.
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/hop" })
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" }, { redirectedFrom: 302 })
      yield* pausedDocument(browser, "R1", "L1", 503)
      yield* requestSent(browser, { id: "L2", loaderId: "L2", url: "https://a.test/next" })
      yield* requestSent(browser, { id: "L2", loaderId: "L2", url: "https://a.test/next" }, {
        frameId: "F2",
        redirectedFrom: 302
      })
      yield* pausedDocument(browser, "R2", "L2")
      yield* settle(() => read.length === 2)
      assert.deepStrictEqual(read, [["L1", 1, 503], ["L2", 0, 200]])
    }).pipe(Effect.scoped))

  it.effect("gives a body read past its bound as too large before its stream's close reaches the browser", () =>
    Effect.gen(function*() {
      const script = answers({ unanswered: ["Page.navigate", "IO.close", "Fetch.failRequest"] })
      // Whether the reader gave the refusal as the stream's close reached the browser.
      const givenByClose: Array<boolean> = []
      let read: Page.DocumentBodies | undefined
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "IO.close") givenByClose.push(read !== undefined && Option.isSome(read.tooLarge()))
        return command.method === "Fetch.takeResponseBodyAsStream"
          ? { result: { stream: "H1" } }
          : command.method === "IO.read"
          // A byte past the bound in one read, with no Content-Length to say so first.
          ? { result: { data: Buffer.alloc(1025, "a").toString("base64"), base64Encoded: true, eof: false } }
          : script(command)
      })
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      read = yield* Page.readDocumentBodies(page, { decide: () => "read", maxBodyBytes: Page.BodyBytes.make(1024) })
      yield* paused(browser)
      yield* browser.waitFor("IO.close")
      assert.deepStrictEqual(givenByClose, [true])
    }).pipe(Effect.scoped))

  it.effect("holds a body it read when the browser refuses to take it back, and fails its request", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", true)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* paused(browser)
      yield* browser.waitFor("Fetch.failRequest")
      const held = bodies.held()
      assert.strictEqual(Option.isSome(held) ? Buffer.from(held.value.body).toString() : "", "%PDF-1.4")
      assert.isTrue(Option.isNone(bodies.of("L1")))
      // Not stopped: Chrome refuses a request it no longer has, as when a newer navigation replaced it.
      assert.isTrue(Option.isNone(bodies.stopped()))
      // Held for its own loader alone.
      assert.deepStrictEqual(bodies.heldOf("L1"), held)
      assert.isTrue(Option.isNone(bodies.heldOf("L2")))
    }).pipe(Effect.scoped))

  it.effect("gives a navigation that failed none of another loader's body, whose hand-back and failing were refused", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", true, false, true)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      // The first navigation, L1, failed with no response held; a second loader's then held, as refused.
      yield* paused(browser, "L2")
      yield* browser.waitFor("Fetch.failRequest")
      yield* bodies.settled
      assert.isTrue(Option.isSome(bodies.held()))
      assert.isTrue(Option.isNone(bodies.stopped()))
      assert.isTrue(Option.isNone(bodies.heldOf("L1")))
      assert.deepStrictEqual(bodies.heldOf("L2"), bodies.held())
    }).pipe(Effect.scoped))

  it.effect("keeps the bodies it handed back until the page's main frame commits one, then that one's alone", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      const kept = () => [Option.isSome(bodies.of("L1")), Option.isSome(bodies.of("L2"))]
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* commits(browser, "L1")
      yield* pausedDocument(browser, "R2", "L2")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* settle(() => kept().every(Boolean))
      assert.deepStrictEqual(kept(), [true, true])
      // A frame's document is not the page's.
      yield* commits(browser, "L2", "F2", "F1")
      yield* settle(() => !kept()[0])
      assert.deepStrictEqual(kept(), [true, true])
      yield* commits(browser, "L2")
      yield* settle(() => !kept()[0])
      assert.deepStrictEqual(kept(), [false, true])
    }).pipe(Effect.scoped))

  it.effect("keeps the page's body, and nothing of the responses the page does not load, however many", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* commits(browser, "L1")
      // Three taken back that the page stays on its document through, as 204s.
      for (const [requestId, networkId] of [["R2", "L2"], ["R3", "L3"], ["R4", "L4"]] as const) {
        yield* pausedDocument(browser, requestId, networkId, 204)
        yield* browser.waitFor("Fetch.fulfillRequest")
      }
      const kept = () => ["L1", "L2", "L3", "L4"].map((loaderId) => Option.isSome(bodies.of(loaderId)))
      yield* settle(() => kept()[1] === false && kept()[3] === false)
      assert.deepStrictEqual(kept(), [true, false, false, false])
    }).pipe(Effect.scoped))

  it.effect("keeps the page's body when the browser takes back one the page does not load, as a 204", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* commits(browser, "L1")
      // Taken back, and the page stays on its document.
      yield* pausedDocument(browser, "R2", "L2", 204)
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* settle(() => Option.isNone(bodies.of("L1")))
      assert.isTrue(Option.isSome(bodies.of("L1")))
    }).pipe(Effect.scoped))

  it.effect("keeps the body the page has until the browser takes the next one back", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", "second")
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      for (const [requestId, networkId] of [["R1", "L1"], ["R2", "L2"]] as const) {
        yield* browser.emit("Fetch.requestPaused", {
          requestId,
          request: { url: "https://a.test/", method: "GET", headers: {} },
          frameId: "F1",
          resourceType: "Document",
          responseStatusCode: 200,
          responseHeaders: [{ name: "content-type", value: "application/pdf" }],
          networkId
        }, "S1")
        yield* browser.waitFor("Fetch.fulfillRequest")
      }
      yield* browser.waitFor("Fetch.failRequest")
      // The second refused: the first, the page's still, is kept.
      assert.deepStrictEqual([Option.isSome(bodies.of("L1")), Option.isSome(bodies.of("L2"))], [true, false])
    }).pipe(Effect.scoped))

  it.effect("refuses by its Content-Length a body kept from its first bytes, though they are all of it", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "held",
        // Kept from its bytes alone, not from its headers.
        keepHeld: (_, start) => Buffer.from(start).toString("latin1") === "%PDF-",
        maxBodyBytes: Page.BodyBytes.make(16)
      })
      yield* browser.emit("Fetch.requestPaused", {
        requestId: "R1",
        request: { url: "https://a.test/", method: "GET", headers: {} },
        frameId: "F1",
        resourceType: "Document",
        responseStatusCode: 200,
        responseHeaders: [{ name: "content-type", value: "application/octet-stream" }, {
          name: "content-length",
          value: "25"
        }],
        networkId: "L1"
      }, "S1")
      yield* browser.waitFor("Fetch.failRequest")
      assert.isTrue(Option.isSome(bodies.tooLarge()))
      assert.isTrue(Option.isNone(bodies.held()))
    }).pipe(Effect.scoped))

  it.effect("holds a body too long to hand back rather than hand it back", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024),
        maxHandBackBytes: Page.BodyBytes.make(4)
      })
      yield* paused(browser)
      const sent = yield* sentUntil(browser, "Fetch.failRequest")
      assert.notInclude(sent, "Fetch.fulfillRequest")
      assert.isTrue(Option.isSome(bodies.held()))
      // The page did not get it: stopped, wherever the page met it, once its request was failed.
      yield* bodies.whenStopped
      assert.deepStrictEqual(bodies.stopped(), bodies.held())
    }).pipe(Effect.scoped))

  it.effect("holds a response it was told to hold without stopping, as Chrome leaves the page where it was", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "held",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* paused(browser)
      yield* browser.waitFor("Fetch.failRequest")
      assert.isTrue(Option.isSome(bodies.held()))
      assert.isTrue(Option.isNone(bodies.stopped()))
    }).pipe(Effect.scoped))

  it.effect("lets a response through when the browser will not give its body, rather than fail it", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false, true)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* paused(browser)
      const sent = yield* sentUntil(browser, "Fetch.continueRequest")
      assert.notInclude(sent, "Fetch.failRequest")
      assert.isTrue(Option.isNone(bodies.stopped()))
    }).pipe(Effect.scoped))

  it.effect("fails a body that ends past its bound within its first bytes, read or held", () =>
    Effect.gen(function*() {
      for (const reading of ["read", "held"] as const) {
        const { browser, page } = yield* pageHolding("%PDF-1.4", false)
        const bodies = yield* Page.readDocumentBodies(page, {
          decide: () => reading,
          keepHeld: () => false,
          maxBodyBytes: Page.BodyBytes.make(3)
        })
        yield* paused(browser)
        const read = yield* browser.waitFor("IO.read")
        // A held body's first read asks for no more than one byte past the bound, enough to refuse it.
        if (reading === "held") assert.deepInclude(read.params, { size: 4 })
        yield* browser.waitFor("Fetch.failRequest")
        assert.deepInclude(Option.getOrUndefined(bodies.tooLarge()), {
          _tag: "BodyTooLarge",
          maxBodyBytes: Page.BodyBytes.make(3)
        }, reading)
        // Stopped, read or held: a body past the bound ends the page's attempt wherever the page met it.
        assert.deepStrictEqual(bodies.stopped(), bodies.tooLarge(), reading)
        assert.isTrue(Option.isNone(bodies.held()), reading)
      }
    }).pipe(Effect.scoped))

  it.effect("decides a held response from its first bytes before refusing it by its Content-Length", () =>
    Effect.gen(function*() {
      for (const kept of [false, true]) {
        const { browser, page } = yield* pageHolding("%PDF-1.4", false)
        const bodies = yield* Page.readDocumentBodies(page, {
          decide: () => "held",
          keepHeld: () => kept,
          maxBodyBytes: Page.BodyBytes.make(1024)
        })
        yield* browser.emit("Fetch.requestPaused", {
          requestId: "R1",
          request: { url: "https://a.test/", method: "GET", headers: {} },
          frameId: "F1",
          resourceType: "Document",
          responseStatusCode: 200,
          responseHeaders: [{ name: "content-type", value: "application/octet-stream" }, {
            name: "content-length",
            value: "209715200"
          }],
          networkId: "L1"
        }, "S1")
        yield* browser.waitFor("Fetch.failRequest")
        // Not kept: held with its first bytes, as a file to download is, and nothing stopped. Kept: refused by
        // its length, and stopped once the browser has failed it.
        if (kept) yield* bodies.whenStopped
        assert.strictEqual(Option.isSome(bodies.held()), !kept, `kept ${kept}`)
        assert.strictEqual(Option.isSome(bodies.tooLarge()), kept, `kept ${kept}`)
        assert.deepStrictEqual(bodies.stopped(), bodies.tooLarge(), `kept ${kept}`)
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a body its headers alone keep by its Content-Length before reading any of it", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "held",
        // As a PDF's type is kept, whatever its bytes.
        keepHeld: () => true,
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* browser.emit("Fetch.requestPaused", {
        requestId: "R1",
        request: { url: "https://a.test/", method: "GET", headers: {} },
        frameId: "F1",
        resourceType: "Document",
        responseStatusCode: 200,
        responseHeaders: [{ name: "content-type", value: "application/pdf" }, {
          name: "content-length",
          value: "2048"
        }],
        networkId: "L1"
      }, "S1")
      const sent = yield* sentUntil(browser, "Fetch.failRequest")
      assert.notInclude(sent, "Fetch.takeResponseBodyAsStream")
      yield* bodies.whenStopped
      assert.isTrue(Option.isSome(bodies.stopped()))
    }).pipe(Effect.scoped))

  it.effect("gives the response it is failing as stopping until the browser answers, and then as stopped", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Fetch.failRequest"
          ? undefined
          : answers({ navigate: { frameId: "F1", loaderId: "L1" } })(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* browser.emit("Fetch.requestPaused", {
        requestId: "R1",
        request: { url: "https://a.test/", method: "GET", headers: {} },
        frameId: "F1",
        resourceType: "Document",
        responseStatusCode: 200,
        responseHeaders: [{ name: "content-type", value: "application/pdf" }, {
          name: "content-length",
          value: "2048"
        }],
        networkId: "L1"
      }, "S1")
      const failing = yield* browser.waitFor("Fetch.failRequest")
      const settled = yield* Effect.forkChild(bodies.settled)
      yield* settle(() => false)
      assert.deepStrictEqual(
        [
          bodies.stopping().pipe(Option.map((it) => it instanceof Page.BodyTooLarge)),
          Option.isNone(bodies.stopped()),
          settled.pollUnsafe()
        ],
        [Option.some(true), true, undefined]
      )
      yield* browser.reply({ id: failing.id, result: {}, sessionId: "S1" })
      yield* Fiber.join(settled)
      assert.deepStrictEqual(
        [Option.isNone(bodies.stopping()), bodies.stopped().pipe(Option.map((it) => it instanceof Page.BodyTooLarge))],
        [true, Option.some(true)]
      )
    }).pipe(Effect.scoped))

  it.effect("stops a response past its bound whose failing the browser never answers", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Fetch.failRequest"
          ? undefined
          : answers({ navigate: { frameId: "F1", loaderId: "L1" } })(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* browser.emit("Fetch.requestPaused", {
        requestId: "R1",
        request: { url: "https://a.test/", method: "GET", headers: {} },
        frameId: "F1",
        resourceType: "Document",
        responseStatusCode: 200,
        responseHeaders: [{ name: "content-type", value: "application/pdf" }, {
          name: "content-length",
          value: "2048"
        }],
        networkId: "L1"
      }, "S1")
      yield* browser.waitFor("Fetch.failRequest")
      // Past the command's own 30 seconds: no answer is no refusal.
      yield* TestClock.adjust("31 seconds")
      yield* bodies.settled
      assert.isTrue(Option.isSome(bodies.stopped()))
    }).pipe(Effect.scoped))

  it.effect("ends its reading without waiting for the browser to answer the stop of the page's loading", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ unanswered: ["Page.stopLoading"] }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const reading = yield* Scope.make()
      yield* Page.readDocumentBodies(page, { decide: () => "read", maxBodyBytes: Page.BodyBytes.make(1024) }).pipe(
        Scope.provide(reading)
      )
      const closing = yield* Effect.forkChild(Scope.close(reading, Exit.void))
      yield* browser.waitFor("Page.stopLoading")
      yield* settle(() => closing.pollUnsafe() !== undefined)
      assert.isDefined(closing.pollUnsafe())
    }).pipe(Effect.scoped))

  it.effect("keeps a PDF's body whose commit comes after two 204s, or a refused hand-back and a 204, were taken", () =>
    Effect.gen(function*() {
      for (const before of ["two 204s", "a refused hand-back and a 204"] as const) {
        const { browser, page } = yield* pageHolding("%PDF-1.4", before === "two 204s" ? false : "second")
        const bodies = yield* Page.readDocumentBodies(page, {
          decide: () => "read",
          maxBodyBytes: Page.BodyBytes.make(1024)
        })
        yield* pausedDocument(browser, "R1", "L1")
        yield* browser.waitFor("Fetch.fulfillRequest")
        yield* pausedDocument(browser, "R2", "L2", before === "two 204s" ? 204 : 200)
        yield* browser.waitFor("Fetch.fulfillRequest")
        yield* pausedDocument(browser, "R3", "L3", 204)
        yield* browser.waitFor("Fetch.fulfillRequest")
        yield* settle(() => false)
        // The PDF's commit only now.
        yield* commits(browser, "L1")
        yield* settle(() => false)
        assert.isTrue(Option.isSome(bodies.of("L1")), before)
      }
    }).pipe(Effect.scoped))

  it.effect("keeps three bodies at most of documents handed back that the page has not committed", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      const loaders = ["L1", "L2", "L3", "L4", "L5"]
      for (const [index, loaderId] of loaders.entries()) {
        yield* pausedDocument(browser, `R${index + 1}`, loaderId)
        yield* browser.waitFor("Fetch.fulfillRequest")
      }
      yield* settle(() => false)
      const kept = loaders.filter((loaderId) => Option.isSome(bodies.of(loaderId)))
      assert.isAtMost(kept.length, 3)
      assert.include(kept, "L5")
    }).pipe(Effect.scoped))

  it.effect("keeps a PDF's body whose commit is reported after a 204 handed back behind it was taken", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* pausedDocument(browser, "R2", "L2", 204)
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* settle(() => false)
      // The PDF's commit only now; the 204 never commits.
      yield* commits(browser, "L1")
      yield* settle(() => false)
      assert.isTrue(Option.isSome(bodies.of("L1")))
    }).pipe(Effect.scoped))

  it.effect("keeps the body of a document that committed though its hand-back's answer never came", () =>
    Effect.gen(function*() {
      const page0 = answers({ navigate: { frameId: "F1", loaderId: "L1" } })
      const browser = yield* makeFakeBrowser((command) => {
        switch (command.method) {
          case "Fetch.takeResponseBodyAsStream":
            return { result: { stream: "H1" } }
          case "IO.read":
            return { result: { data: Buffer.from("%PDF-1.4").toString("base64"), base64Encoded: true, eof: true } }
          case "Fetch.fulfillRequest":
            return undefined
          default:
            return page0(command)
        }
      })
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* commits(browser, "L1")
      yield* settle(() => false)
      // Past the command's own 30 seconds.
      yield* TestClock.adjust("31 seconds")
      yield* settle(() => false)
      assert.isTrue(Option.isSome(bodies.of("L1")))
      assert.isTrue(Option.isNone(bodies.held()))
    }).pipe(Effect.scoped))

  it.effect("keeps a body handed back though the commit of the document before it is reported after", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* pausedDocument(browser, "R2", "L2")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* settle(() => false)
      // Both taken back, and only then the first document's commit reported.
      yield* commits(browser, "L1")
      yield* settle(() => false)
      assert.isTrue(Option.isSome(bodies.of("L2")))
      yield* commits(browser, "L2")
      yield* settle(() => Option.isNone(bodies.of("L1")))
      assert.deepStrictEqual([Option.isSome(bodies.of("L1")), Option.isSome(bodies.of("L2"))], [false, true])
    }).pipe(Effect.scoped))

  it.effect("keeps a body it is handing back though the page commits another document meanwhile", () =>
    Effect.gen(function*() {
      let fulfilled = 0
      const page0 = answers({ navigate: { frameId: "F1", loaderId: "L1" } })
      const browser = yield* makeFakeBrowser((command) => {
        switch (command.method) {
          case "Fetch.takeResponseBodyAsStream":
            return { result: { stream: "H1" } }
          case "IO.read":
            return { result: { data: Buffer.from("%PDF-1.4").toString("base64"), base64Encoded: true, eof: true } }
          case "Fetch.fulfillRequest":
            // The second left for the test to answer.
            return fulfilled++ === 1 ? undefined : { result: {} }
          default:
            return page0(command)
        }
      })
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(1024)
      })
      yield* pausedDocument(browser, "R1", "L1")
      yield* browser.waitFor("Fetch.fulfillRequest")
      yield* pausedDocument(browser, "R2", "L2")
      const second = yield* browser.waitFor("Fetch.fulfillRequest")
      // The first document's commit reported while the second is being handed back.
      yield* commits(browser, "L1")
      yield* settle(() => false)
      yield* browser.reply({ id: second.id, result: {}, sessionId: "S1" })
      yield* commits(browser, "L2")
      yield* settle(() => Option.isNone(bodies.of("L1")))
      assert.deepStrictEqual([Option.isSome(bodies.of("L1")), Option.isSome(bodies.of("L2"))], [false, true])
    }).pipe(Effect.scoped))

  it.effect("stops nothing for a response the browser will not fail, as one a newer navigation replaced", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* pageHolding("%PDF-1.4", false, false, true)
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "read",
        maxBodyBytes: Page.BodyBytes.make(3)
      })
      yield* paused(browser)
      yield* browser.waitFor("Fetch.failRequest")
      yield* Effect.yieldNow
      assert.isTrue(Option.isSome(bodies.tooLarge()))
      assert.isTrue(Option.isNone(bodies.stopped()))
    }).pipe(Effect.scoped))

  it.effect("asks mayFollow of the page's own redirects alone, and stops on one it refuses, failed before it is followed", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({ navigate: { frameId: "F1", loaderId: "L1" } }))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const asked: Array<string> = []
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "unread",
        maxBodyBytes: Page.BodyBytes.make(1024),
        mayFollow: ({ target }) =>
          Effect.sync(() => {
            asked.push(target)
            return !target.startsWith("https://b.test/")
          })
      })
      yield* pausedRedirect(browser, "R1", "https://a.test/", "/next")
      const goOn = yield* browser.waitFor("Fetch.continueRequest")
      // A frame's redirect goes on unasked, as a frame's document is not the page's.
      yield* pausedRedirect(browser, "R2", "https://a.test/frame", "https://b.test/frame", { frameId: "F2" })
      const frameGoesOn = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R3", "https://a.test/next", "https://b.test/out", { redirectedRequestId: "R1" })
      const fail = yield* browser.waitFor("Fetch.failRequest")
      const stopped = yield* bodies.whenStopped
      assert.deepStrictEqual([goOn.params, frameGoesOn.params, fail.params, asked], [
        { requestId: "R1" },
        { requestId: "R2" },
        { requestId: "R3", errorReason: "Aborted" },
        ["https://a.test/next", "https://b.test/out"]
      ])
      assert.deepInclude(stopped, { _tag: "RedirectRefused", url: "https://a.test/next", target: "https://b.test/out" })
    }).pipe(Effect.scoped))

  it.effect("sends on the browser's own redirect from the page a navigation is sent through unasked, and asks of a site's", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
      const asked: Array<string> = []
      yield* Page.readDocumentBodies(page, {
        decide: () => "unread",
        maxBodyBytes: Page.BodyBytes.make(1024),
        through: { from: through, to: "https://a.test/" },
        mayFollow: ({ target }) => Effect.sync(() => asked.push(target) > 0)
      })
      // The browser's answer to the first request for the page sent through.
      yield* pausedRedirect(browser, "R1", through, "https://a.test/", { answered: true })
      const answered = yield* browser.waitFor("Fetch.continueRequest")
      // The site's redirect back there, and that page's own, which the server sent.
      yield* pausedRedirect(browser, "R2", "https://a.test/", through, { redirectedRequestId: "R1" })
      const back = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R3", through, "https://a.test/again", { redirectedRequestId: "R2" })
      const again = yield* browser.waitFor("Fetch.continueRequest")
      assert.deepStrictEqual([answered.params, back.params, again.params, asked], [
        { requestId: "R1" },
        { requestId: "R2" },
        { requestId: "R3" },
        [through, "https://a.test/again"]
      ])
    }).pipe(Effect.scoped))

  it.effect("leaves the redirect from the page sent through to the browser on its navigation's loader alone, and asks of another's", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
      const asked: Array<string> = []
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "unread",
        maxBodyBytes: Page.BodyBytes.make(1024),
        through: { from: through, to: "https://a.test/" },
        mayFollow: ({ target }) => Effect.sync(() => asked.push(target) < 0)
      })
      // The navigation sent through the page, on its loader: the browser's redirect, and a Critical-CH restart's
      // return to it, both sent on; then the page answers with no content, as a 204, which commits nothing.
      yield* pausedRedirect(browser, "R1", through, "https://a.test/", { networkId: "L1", answered: true })
      const answered = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedRedirect(browser, "R2", through, "https://a.test/", { networkId: "L1", answered: true })
      const restarted = yield* browser.waitFor("Fetch.continueRequest")
      yield* pausedDocument(browser, "R3", "L1", 204)
      yield* browser.waitFor("Fetch.continueRequest")
      // A later visit of the page's own to that page, another navigation, whose server redirects: the site's,
      // asked and refused.
      yield* pausedRedirect(browser, "R4", through, "https://c.test/", { networkId: "L2" })
      const fail = yield* browser.waitFor("Fetch.failRequest")
      const stopped = yield* bodies.whenStopped
      assert.deepStrictEqual([answered.params, restarted.params, fail.params, asked], [
        { requestId: "R1" },
        { requestId: "R2" },
        { requestId: "R4", errorReason: "Aborted" },
        ["https://c.test/"]
      ])
      assert.deepInclude(stopped, { _tag: "RedirectRefused", url: through, target: "https://c.test/" })
    }).pipe(Effect.scoped))

  it.effect("asks of a redirect from the page sent through without the browser's reason, as after a refused navigation", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
      const asked: Array<string> = []
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "unread",
        maxBodyBytes: Page.BodyBytes.make(1024),
        through: { from: through, to: "https://a.test/" },
        mayFollow: ({ target }) => Effect.sync(() => asked.push(target) < 0)
      })
      // The navigation sent through the page made no redirect of its own, as when the browser refused it: the
      // first 302 from that page is its server's, on the page's own visit there.
      yield* pausedRedirect(browser, "R1", through, "https://c.test/", { networkId: "L1" })
      const fail = yield* browser.waitFor("Fetch.failRequest")
      const stopped = yield* bodies.whenStopped
      assert.deepStrictEqual([fail.params, asked], [{ requestId: "R1", errorReason: "Aborted" }, ["https://c.test/"]])
      assert.deepInclude(stopped, { _tag: "RedirectRefused", url: through, target: "https://c.test/" })
    }).pipe(Effect.scoped))

  it.effect("asks of a redirect from the page sent through that carries the browser's reason but leads elsewhere", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answers({}))
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
      const asked: Array<string> = []
      const bodies = yield* Page.readDocumentBodies(page, {
        decide: () => "unread",
        maxBodyBytes: Page.BodyBytes.make(1024),
        through: { from: through, to: "https://a.test/#top" },
        mayFollow: ({ target }) => Effect.sync(() => asked.push(target) < 0)
      })
      // After a refused navigation, that page's server copies the browser's reason on a redirect of its own,
      // to a page the navigation did not ask for: the site's, asked and refused.
      yield* pausedRedirect(browser, "R1", through, "https://c.test/", { networkId: "L1", answered: true })
      const fail = yield* browser.waitFor("Fetch.failRequest")
      const stopped = yield* bodies.whenStopped
      // The browser's own redirect, to the navigation's URL as written, fragment included, on another loader: sent on.
      yield* pausedRedirect(browser, "R2", through, "https://a.test/#top", { networkId: "L2", answered: true })
      const answered = yield* browser.waitFor("Fetch.continueRequest")
      assert.deepStrictEqual([fail.params, answered.params, asked], [
        { requestId: "R1", errorReason: "Aborted" },
        { requestId: "R2" },
        ["https://c.test/"]
      ])
      assert.deepInclude(stopped, { _tag: "RedirectRefused", url: through, target: "https://c.test/" })
    }).pipe(Effect.scoped))

  it.effect(
    "asks of a redirect from the page sent through, with the browser's reason, to the navigation's URL, that the browser's never is",
    () =>
      Effect.gen(function*() {
        const browser = yield* makeFakeBrowser(answers({}))
        const connection = yield* Connection.make(browser.transport)
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const through = "https://b.test/goto?url=https%3A%2F%2Fa.test%2F"
        const asked: Array<string> = []
        yield* Page.readDocumentBodies(page, {
          decide: () => "unread",
          maxBodyBytes: Page.BodyBytes.make(1024),
          through: { from: through, to: "https://a.test/#top" },
          mayFollow: ({ requestId }) => Effect.sync(() => asked.push(requestId) < 0)
        })
        // That page's server copies the reason, each time on another loader, on what the browser's own redirect
        // never is: a 307, which would send a form's POST on with its body; a 302 answering a POST; and a 302 to
        // the navigation's URL with another fragment, or with none. Each is the site's, asked and refused.
        yield* pausedRedirect(browser, "R1", through, "https://a.test/#top", {
          networkId: "L1",
          answered: true,
          status: 307
        })
        const temporary = yield* browser.waitFor("Fetch.failRequest")
        yield* pausedRedirect(browser, "R2", through, "https://a.test/#top", {
          networkId: "L2",
          answered: true,
          method: "POST"
        })
        const posted = yield* browser.waitFor("Fetch.failRequest")
        yield* pausedRedirect(browser, "R3", through, "https://a.test/#other", { networkId: "L3", answered: true })
        const fragment = yield* browser.waitFor("Fetch.failRequest")
        yield* pausedRedirect(browser, "R4", through, "https://a.test/", { networkId: "L4", answered: true })
        const dropped = yield* browser.waitFor("Fetch.failRequest")
        // The browser's own, to the navigation's URL as written, fragment included: sent on.
        yield* pausedRedirect(browser, "R5", through, "https://a.test/#top", { networkId: "L5", answered: true })
        const answered = yield* browser.waitFor("Fetch.continueRequest")
        assert.deepStrictEqual([
          temporary.params,
          posted.params,
          fragment.params,
          dropped.params,
          answered.params,
          asked
        ], [
          { requestId: "R1", errorReason: "Aborted" },
          { requestId: "R2", errorReason: "Aborted" },
          { requestId: "R3", errorReason: "Aborted" },
          { requestId: "R4", errorReason: "Aborted" },
          { requestId: "R5" },
          ["R1", "R2", "R3", "R4"]
        ])
      }).pipe(Effect.scoped)
  )
})

describe("Page.BodyBytes", () => {
  it.effect("decodes a whole number of bytes from 1, and refuses any other, as Infinity is", () =>
    Effect.gen(function*() {
      for (const bytes of [1, 1024, Number.MAX_SAFE_INTEGER]) {
        assert.strictEqual(yield* Schema.decodeUnknownEffect(Page.BodyBytes)(bytes), bytes)
      }
      for (const bytes of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1, 1.5]) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(Page.BodyBytes)(bytes))),
          String(bytes)
        )
      }
    }))
})

describe("Page.declaredLength", () => {
  it.prop(
    "reads a Content-Length, sent once or repeated alike, under any case of its name",
    {
      length: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      name: Schema.Literals(["Content-Length", "content-length", "CONTENT-LENGTH"]),
      times: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))
    },
    ({ length, name, times }) => {
      const headers = Array.from({ length: times }, () => ({ name, value: String(length) }))
      assert.strictEqual(Page.declaredLength(headers), length)
      assert.strictEqual(
        Page.declaredLength([{ name, value: Array.from({ length: times }, () => length).join(", ") }]),
        length
      )
    }
  )

  it("gives none for a body without a length, or with lengths that disagree or do not parse", () => {
    for (
      const headers of [
        [],
        [{ name: "content-type", value: "text/html" }],
        [{ name: "content-length", value: "10" }, { name: "content-length", value: "11" }],
        [{ name: "content-length", value: "10, 11" }],
        [{ name: "content-length", value: "-1" }],
        [{ name: "content-length", value: "1e3" }],
        [{ name: "content-length", value: "" }]
      ]
    ) {
      assert.isUndefined(Page.declaredLength(headers), JSON.stringify(headers))
    }
  })
})

/** A PNG's base64, `width` by `height` by its header, and `length` characters long, the rest filler. */
const pngOf = (width: number, height: number, length: number) => {
  const header = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header)
  header.writeUInt32BE(13, 8)
  header.write("IHDR", 12, "latin1")
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return header.toString("base64").padEnd(length, "A")
}

describe("Page.screenshot, of a whole page, held to maxBytes", () => {
  // Twice the least a command's bound can be.
  const maxBytes = Connection.MessageBytes.make(2 * 64 * 1024)
  /**
   * A page 2,000 CSS pixels square, in a viewport 909 CSS pixels wide drawn at
   * 1,000 device pixels, a ratio a little off 1.1, whose browser answers its
   * captures with `images` in turn: the viewport's first.
   */
  const capturing = (images: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      let shot = 0
      const browser = yield* makeFakeBrowser((command) => {
        if (command.method === "Page.getLayoutMetrics") {
          return {
            result: {
              cssContentSize: { x: 0, y: 0, width: 2000, height: 2000 },
              cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 909, clientHeight: 600 },
              layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 660 }
            }
          }
        }
        if (command.method === "Page.captureScreenshot") {
          const data = images[shot] ?? ""
          shot += 1
          return { result: { data } }
        }
        return answers({})(command)
      })
      const connection = yield* Connection.make(browser.transport)
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      return yield* Effect.result(
        Page.screenshot(page, { format: "png", wholePage: { maxWidth: 1000, maxHeight: 1000 }, maxBytes })
      )
    })
  // The viewport's image, past the bound, which sizes the page and is not kept.
  const viewport = pngOf(1000, 660, maxBytes + 60_000)
  // The first clip, a column and three rows past the cut, and three times the bound, as a page that draws more
  // between its captures can make it: its size, from its answer's first bytes, has it captured again.
  const first = pngOf(1001, 1003, 3 * maxBytes)

  it.effect("keeps the image cut again within the bound, the viewport's and the first past it", () =>
    Effect.gen(function*() {
      const kept = pngOf(1000, 1000, maxBytes - 1_000)
      const taken = yield* capturing([viewport, first, kept])
      assert.strictEqual(Result.isSuccess(taken) ? taken.success : taken.failure._tag, kept)
    }).pipe(Effect.scoped))

  it.effect("fails with CdpMessageTooLarge when the image cut again is past the bound", () =>
    Effect.gen(function*() {
      const taken = yield* capturing([viewport, first, pngOf(1000, 1000, maxBytes + 10)])
      assert.strictEqual(Result.isFailure(taken) ? taken.failure._tag : "succeeded", "CdpMessageTooLarge")
    }).pipe(Effect.scoped))

  it.effect("fails with CdpMessageTooLarge, captured once, when the first image past the bound keeps the cut", () =>
    Effect.gen(function*() {
      // Were it captured again, the next answer would be this one, within the bound.
      const taken = yield* capturing([viewport, pngOf(1000, 1000, maxBytes + 10), pngOf(1000, 1000, 1_000)])
      assert.strictEqual(Result.isFailure(taken) ? taken.failure._tag : "succeeded", "CdpMessageTooLarge")
    }).pipe(Effect.scoped))
})

// The garbage collector, which `--expose-gc` gives a context made after it is set.
setFlagsFromString("--expose-gc")
const gc: unknown = runInNewContext("gc")

const collect = () => {
  if (typeof gc === "function") Reflect.apply(gc, undefined, [])
}

/** The longest body the streaming cases keep. */
const maxBodyBytes = Page.BodyBytes.make(64)

/** Base64 of `text`'s UTF-8, as the browser sends a body's bytes. */
const base64Of = (text: string) => Buffer.from(text, "utf8").toString("base64")

/**
 * Opens a page on a fake browser that answers a stream's ask and a body's
 * read as `bodies` says, each told how many of that command came before it,
 * and every other command as the page's opening needs, recording each
 * command sent.
 */
const openStreamingPage = (bodies: {
  /** None leaves the ask unanswered. */
  readonly stream?: (before: number) => Answer | undefined
  /** None leaves the read unanswered. */
  readonly body?: (before: number) => Answer | undefined
  /** How `Network.enable` is answered after the page's opening; none leaves it unanswered. */
  readonly enable?: () => Answer | undefined
}) =>
  Effect.gen(function*() {
    const sent: Array<SentCommand> = []
    const others = answers({})
    const browser = yield* makeFakeBrowser((command) => {
      const before = sent.filter(({ method }) => method === command.method).length
      sent.push(command)
      if (command.method === "Network.streamResourceContent") {
        return bodies.stream === undefined ? { result: { bufferedData: "" } } : bodies.stream(before)
      }
      if (command.method === "Network.enable" && before > 0 && bodies.enable !== undefined) return bodies.enable()
      if (command.method === "Network.getResponseBody") {
        return bodies.body === undefined ? { result: { body: "", base64Encoded: false } } : bodies.body(before)
      }
      return others(command)
    })
    const connection = yield* Connection.make(browser.transport)
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    const emit = (method: string, params: object) => browser.emit(method, params, "S1")
    return {
      browser,
      connection,
      page,
      sent,
      /** How many of the command `method` were sent. */
      count: (method: string) => sent.filter((command) => command.method === method).length,
      respond: (requestId: string, url: string, status = 200) =>
        emit("Network.responseReceived", {
          requestId,
          loaderId: requestId,
          timestamp: 1,
          type: "Document",
          response: { url, status, headers: { "content-type": "text/html" } },
          hasExtraInfo: false,
          frameId: "F1"
        }),
      /** Reports a chunk received, carrying `data` if given, of `dataLength` bytes, `data`'s length by default. */
      receive: (requestId: string, data?: string, dataLength = data === undefined ? 10 : Buffer.byteLength(data)) =>
        emit("Network.dataReceived", {
          requestId,
          timestamp: 1,
          dataLength,
          encodedDataLength: 10,
          ...(data === undefined ? {} : { data: base64Of(data) })
        }),
      finish: (requestId: string) =>
        emit("Network.loadingFinished", { requestId, timestamp: 1, encodedDataLength: 10 }),
      fail: (requestId: string, errorText: string) =>
        emit("Network.loadingFailed", { requestId, timestamp: 1, type: "Document", errorText })
    }
  })

/** A streamed document as a tuple that reads in an assertion, its body as text. */
const streamedOf = (document: Page.StreamedDocument) =>
  document._tag === "Loaded"
    ? [
      "Loaded",
      document.url,
      document.response.status,
      document.body._tag,
      document.body._tag === "Served" ? Buffer.from(document.body.bytes).toString("utf8") : document.body.text
    ]
    : document._tag === "Unread"
    ? [
      "Unread",
      document.url,
      document.error._tag,
      document.error._tag === "CdpProtocolError" && document.error.message
    ]
    : ["Failed", document.url, document.response?.status, document.reason]

describe("Page.streamDocument", () => {
  it.effect(
    "reads the main frame's document as it arrives, what the browser held before the stream first, after its redirects, with the Network buffers set",
    () =>
      Effect.gen(function*() {
        const { browser, count, finish, page, receive, respond, sent } = yield* openStreamingPage({
          stream: () => ({ result: { bufferedData: base64Of("<p>First, ") } })
        })
        const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
        const first = yield* Effect.forkChild(streamed)
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/hop" })
        yield* browser.waitFor("Network.streamResourceContent")
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/page" }, { redirectedFrom: 302 })
        yield* respond("L1", "https://a.test/page")
        // A chunk that came before the stream was on carries nothing: its bytes are in what the browser held.
        yield* receive("L1")
        yield* receive("L1", "second, ")
        yield* receive("L1", "third.</p>")
        yield* finish("L1")
        assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), [
          "Loaded",
          "https://a.test/page",
          200,
          "Served",
          "<p>First, second, third.</p>"
        ])
        assert.strictEqual(count("Network.getResponseBody"), 0)
        // Asked once, for the request as it was first sent.
        assert.strictEqual(count("Network.streamResourceContent"), 1)
        assert.deepStrictEqual(
          sent.filter(({ method }) => method === "Network.enable").map(({ params }) => params),
          [
            { maxTotalBufferSize: 0, maxResourceBufferSize: 0 },
            { maxTotalBufferSize: 100_000_000, maxResourceBufferSize: 20_000_000 }
          ]
        )
      })
  )

  it.effect(
    "reads the body at its load's end when the stream carried none of it, asking again while the browser does not know the request",
    () =>
      Effect.gen(function*() {
        const { browser, count, finish, page, receive, respond } = yield* openStreamingPage({
          stream: () => ({ error: { code: -32602, message: "Request with the provided ID does not exists" } }),
          body: (before) =>
            before < 2
              ? { error: { code: -32000, message: "No resource with given identifier found" } }
              : { result: { body: "<p>Caf\u00e9</p>", base64Encoded: false } }
        })
        const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
        yield* respond("L1", "https://a.test/")
        yield* receive("L1")
        yield* finish("L1")
        for (let tries = 0; tries < 4; tries++) {
          yield* drain
          yield* TestClock.adjust("25 millis")
        }
        // The text the browser decoded the body to, as it gives a body it could decode.
        assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), [
          "Loaded",
          "https://a.test/",
          200,
          "Decoded",
          "<p>Caf\u00e9</p>"
        ])
        assert.strictEqual(count("Network.getResponseBody"), 3)
      })
  )

  it.effect("times a load's end as the browser reported it, while the stream's ask was still unanswered", () =>
    Effect.gen(function*() {
      const { browser, finish, page, respond } = yield* openStreamingPage({ stream: () => undefined })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      const ask = yield* browser.waitFor("Network.streamResourceContent")
      yield* TestClock.adjust("1 second")
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      yield* drain
      // Answered 2 s after the load ended, with all of the body, which the browser held.
      yield* TestClock.adjust("2 seconds")
      yield* browser.reply({ id: ask.id, result: { bufferedData: base64Of("<p>All</p>") }, sessionId: "S1" })
      const document = yield* Fiber.join(first)
      assert.deepStrictEqual([...streamedOf(document), document.endedAt], [
        "Loaded",
        "https://a.test/",
        200,
        "Served",
        "<p>All</p>",
        1_000
      ])
    }))

  it.effect(
    "gives the document's request id, its loader's, and when its load ended, before the body read at the end",
    () =>
      Effect.gen(function*() {
        const { browser, finish, page, receive, respond } = yield* openStreamingPage({
          stream: () => ({ error: { code: -32602, message: "Request with the provided ID does not exists" } }),
          body: (before) =>
            before < 2
              ? { error: { code: -32000, message: "No resource with given identifier found" } }
              : { result: { body: "<p>Read</p>", base64Encoded: false } }
        })
        const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
        yield* TestClock.adjust("1 second")
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
        yield* respond("L1", "https://a.test/")
        yield* receive("L1")
        yield* finish("L1")
        for (let tries = 0; tries < 4; tries++) {
          yield* drain
          yield* TestClock.adjust("25 millis")
        }
        const document = yield* Fiber.join(first)
        assert.deepStrictEqual([document._tag, document.requestId, document.endedAt], ["Loaded", "L1", 1_000])
      })
  )

  it.effect("gives the bytes the browser read at the load's end as served when it sends them as base64", () =>
    Effect.gen(function*() {
      const bytes = Buffer.from([0x3c, 0x70, 0x3e, 0xe9, 0xff, 0x3c, 0x2f, 0x70, 0x3e])
      const { browser, finish, page, respond } = yield* openStreamingPage({
        body: () => ({ result: { body: bytes.toString("base64"), base64Encoded: true } })
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      const document = yield* Fiber.join(first)
      assert.strictEqual(document._tag, "Loaded")
      if (document._tag === "Loaded") {
        assert.strictEqual(document.body._tag, "Served")
        if (document.body._tag === "Served") assert.deepStrictEqual(Buffer.from(document.body.bytes), bytes)
      }
    }))

  it.effect("gives a document whose body the browser no longer holds as unread, with its refusal", () =>
    Effect.gen(function*() {
      const { browser, finish, page, respond } = yield* openStreamingPage({
        body: () => ({ error: { code: -32000, message: "Request content was evicted from inspector cache" } })
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), [
        "Unread",
        "https://a.test/",
        "CdpProtocolError",
        "Request content was evicted from inspector cache"
      ])
    }))

  it.effect("stops asking for a body the browser does not know after 3 seconds, and gives it as unread", () =>
    Effect.gen(function*() {
      const { browser, count, finish, page, respond } = yield* openStreamingPage({
        body: () => ({ error: { code: -32000, message: "No resource with given identifier found" } })
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      yield* drain
      // Stepped past its bound in steps of its spacing, so that each ask is made and answered.
      for (let step = 0; step < 130; step++) {
        yield* TestClock.adjust("25 millis")
        yield* drain
      }
      // The ask that would come past the 3 s is not sent.
      assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), ["Unread", "https://a.test/", "CdpTimeout", false])
      const asked = count("Network.getResponseBody")
      assert.isAtLeast(asked, 100)
      assert.isAtMost(asked, 125)
    }))

  it.effect("gives a failed load with the browser's network error, and takes no frame's or subresource's document", () =>
    Effect.gen(function*() {
      const { browser, count, fail, finish, page, receive } = yield* openStreamingPage({})
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* requestSent(browser, { id: "L9", loaderId: "L9", url: "https://ads.test/frame" }, { frameId: "F2" })
      yield* requestSent(browser, { id: "S1", loaderId: "L1", url: "https://a.test/app.js" }, { type: "Script" })
      // The frame's document and the script end first, and are not the page's document.
      yield* receive("L9", "<p>Ad</p>")
      yield* finish("L9")
      yield* finish("S1")
      yield* fail("L1", "net::ERR_CONNECTION_REFUSED")
      assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), [
        "Failed",
        "https://a.test/",
        undefined,
        "net::ERR_CONNECTION_REFUSED"
      ])
      // Only the page's own document was asked for.
      assert.strictEqual(count("Network.streamResourceContent"), 1)
    }))

  it.effect("fails with CdpTargetGone once the page has gone before any document's load ended", () =>
    Effect.gen(function*() {
      const { browser, connection, page } = yield* openStreamingPage({})
      const first = yield* Effect.forkChild(Effect.flip(yield* Page.streamDocument(page, { maxBodyBytes })))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
      yield* connection.send("Browser.getVersion")
      assert.deepStrictEqual(yield* Fiber.join(first), new CdpTargetGone({ method: "Page.streamDocument" }))
    }))
  it.effect("reads the body at the load's end when the ask failed, though chunks came with bytes after it", () =>
    Effect.gen(function*() {
      // As when the ask's answer, which held the body's start, was lost: the chunks after it are not the whole body.
      const { browser, count, finish, page, receive, respond } = yield* openStreamingPage({
        stream: () => ({ error: { code: -32000, message: "The answer was lost" } }),
        body: () => ({ result: { body: "<p>The whole body</p>", base64Encoded: false } })
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* receive("L1", " body</p>")
      yield* finish("L1")
      assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), [
        "Loaded",
        "https://a.test/",
        200,
        "Decoded",
        "<p>The whole body</p>"
      ])
      assert.strictEqual(count("Network.getResponseBody"), 1)
    }))

  it.effect("holds an ask again after the browser's first refusal to its 3 s, though the browser does not answer it", () =>
    Effect.gen(function*() {
      const { browser, finish, page, respond } = yield* openStreamingPage({
        body: (before) =>
          before === 0 ? { error: { code: -32000, message: "No resource with given identifier found" } } : undefined
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      yield* drain
      yield* TestClock.adjust("25 millis")
      yield* browser.waitFor("Network.getResponseBody")
      yield* drain
      // Before, the second ask waited out a command's 30 s.
      yield* TestClock.adjust("3 seconds")
      yield* drain
      assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), ["Unread", "https://a.test/", "CdpTimeout", false])
    }))

  it.effect("lets a body go once it runs past the bound, whether it streamed or was read at the load's end", () =>
    Effect.gen(function*() {
      const long = "x".repeat(maxBodyBytes + 1)
      for (const streams of [true, false]) {
        const { browser, count, finish, page, receive, respond } = yield* openStreamingPage(
          streams
            ? {}
            : {
              stream: () => ({ error: { code: -32602, message: "Request with the provided ID does not exists" } }),
              body: () => ({ result: { body: long, base64Encoded: false } })
            }
        )
        const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
        yield* respond("L1", "https://a.test/")
        if (streams) {
          yield* receive("L1", long.slice(0, 40))
          yield* receive("L1", long.slice(40))
        } else {
          yield* receive("L1", undefined, long.length)
        }
        yield* finish("L1")
        const document = yield* Fiber.join(first)
        assert.deepStrictEqual(
          document._tag === "Unread" ? document.error : document._tag,
          new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes }),
          `streamed: ${streams}`
        )
        // A body past the bound is not read at the end.
        assert.strictEqual(count("Network.getResponseBody"), 0)
      }
    }))

  it.effect("fails with PageCrashed once the page's renderer crashes before any document's load ended", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openStreamingPage({})
      const first = yield* Effect.forkChild(Effect.flip(yield* Page.streamDocument(page, { maxBodyBytes })))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* browser.emit("Inspector.targetCrashed", {}, "S1")
      assert.deepStrictEqual(yield* Fiber.join(first), new Page.PageCrashed({ url: "https://a.test/" }))
    }))

  it.effect("sets the Network buffers back to none once its scope closes", () =>
    Effect.gen(function*() {
      const { page, sent } = yield* openStreamingPage({})
      yield* Effect.scoped(Effect.asVoid(Page.streamDocument(page, { maxBodyBytes })))
      yield* drain
      assert.deepStrictEqual(
        sent.filter(({ method }) => method === "Network.enable").map(({ params }) => params),
        [
          { maxTotalBufferSize: 0, maxResourceBufferSize: 0 },
          { maxTotalBufferSize: 100_000_000, maxResourceBufferSize: 20_000_000 },
          { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }
        ]
      )
    }))
  it.effect("bounds a body by the bytes the browser received, whichever way it is read, though its text is longer in UTF-8", () =>
    Effect.gen(function*() {
      // 40 bytes in a one-byte encoding, whose text takes 80 in UTF-8, past the bound of 64.
      const text = "\u00e9".repeat(40)
      const { browser, finish, page, receive, respond } = yield* openStreamingPage({
        stream: () => ({ error: { code: -32602, message: "Request with the provided ID does not exists" } }),
        body: () => ({ result: { body: text, base64Encoded: false } })
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* receive("L1", undefined, 40)
      yield* finish("L1")
      assert.deepStrictEqual(streamedOf(yield* Fiber.join(first)), ["Loaded", "https://a.test/", 200, "Decoded", text])
    }))

  it.effect("gives a body whose held start is past the bound as too large", () =>
    Effect.gen(function*() {
      const { browser, count, finish, page, respond } = yield* openStreamingPage({
        stream: () => ({ result: { bufferedData: base64Of("x".repeat(maxBodyBytes + 1)) } })
      })
      const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      const document = yield* Fiber.join(first)
      assert.deepStrictEqual(
        document._tag === "Unread" ? document.error : document._tag,
        new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes })
      )
      assert.strictEqual(count("Network.getResponseBody"), 0)
    }))

  it.effect("fails with PageCrashed once the renderer crashes while the browser has not answered the ask to stream", () =>
    Effect.gen(function*() {
      const { browser, page } = yield* openStreamingPage({ stream: () => undefined })
      const first = yield* Effect.forkChild(Effect.flip(yield* Page.streamDocument(page, { maxBodyBytes })))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* browser.waitFor("Network.streamResourceContent")
      yield* browser.emit("Inspector.targetCrashed", {}, "S1")
      assert.deepStrictEqual(yield* Fiber.join(first), new Page.PageCrashed({ url: "https://a.test/" }))
    }))

  it.effect("sets the Network buffers back to none when its caller stops waiting for the browser to set them", () =>
    Effect.gen(function*() {
      const { count, page, sent } = yield* openStreamingPage({ enable: () => undefined })
      const starting = yield* Effect.forkChild(
        Effect.scoped(Effect.asVoid(Page.streamDocument(page, { maxBodyBytes })))
      )
      while (count("Network.enable") < 2) yield* drain
      yield* Fiber.interrupt(starting)
      yield* drain
      assert.deepStrictEqual(
        sent.filter(({ method }) => method === "Network.enable").map(({ params }) => params),
        [
          { maxTotalBufferSize: 0, maxResourceBufferSize: 0 },
          { maxTotalBufferSize: 100_000_000, maxResourceBufferSize: 20_000_000 },
          { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }
        ]
      )
    }))
  it.effect("fails with PageCrashed at once when the renderer crashes while the browser has not answered setting the buffers", () =>
    Effect.gen(function*() {
      const { browser, count, page } = yield* openStreamingPage({ enable: () => undefined })
      const waiting = yield* Effect.forkChild(
        Effect.flip(Effect.flatten(Page.streamDocument(page, { maxBodyBytes })))
      )
      while (count("Network.enable") < 2) yield* drain
      yield* browser.emit("Inspector.targetCrashed", {}, "S1")
      yield* drain
      // Before, the setup waited out the command's 30 s.
      const ended = waiting.pollUnsafe()
      assert.deepStrictEqual(
        ended !== undefined && Exit.isSuccess(ended) ? ended.value : ended,
        new Page.PageCrashed({ url: "about:blank" })
      )
    }))

  it.effect("stops reading once the renderer crashes, asking nothing more of a body it was reading", () =>
    Effect.gen(function*() {
      const { browser, count, finish, page, respond } = yield* openStreamingPage({
        body: () => ({ error: { code: -32000, message: "No resource with given identifier found" } })
      })
      const first = yield* Effect.forkChild(Effect.flip(yield* Page.streamDocument(page, { maxBodyBytes })))
      yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
      yield* respond("L1", "https://a.test/")
      yield* finish("L1")
      yield* drain
      yield* TestClock.adjust("25 millis")
      yield* drain
      yield* browser.emit("Inspector.targetCrashed", {}, "S1")
      assert.deepStrictEqual(yield* Fiber.join(first), new Page.PageCrashed({ url: "https://a.test/" }))
      yield* drain
      const asked = count("Network.getResponseBody")
      // Before, the reader went on asking for the body for its 3 s.
      for (let step = 0; step < 10; step++) {
        yield* TestClock.adjust("25 millis")
        yield* drain
      }
      assert.strictEqual(count("Network.getResponseBody"), asked)
    }))

  it.effect("gives a body read at the load's end past the bound as too large, though the browser reported no chunk of it", () =>
    Effect.gen(function*() {
      const over = "x".repeat(maxBodyBytes + 1)
      for (
        const answer of [
          { body: Buffer.from(over).toString("base64"), base64Encoded: true },
          { body: over, base64Encoded: false }
        ]
      ) {
        const { browser, finish, page, respond } = yield* openStreamingPage({ body: () => ({ result: answer }) })
        const first = yield* Effect.forkChild(yield* Page.streamDocument(page, { maxBodyBytes }))
        yield* requestSent(browser, { id: "L1", loaderId: "L1", url: "https://a.test/" })
        yield* respond("L1", "https://a.test/")
        yield* finish("L1")
        const document = yield* Fiber.join(first)
        assert.deepStrictEqual(
          document._tag === "Unread" ? document.error : document._tag,
          new Page.BodyTooLarge({ url: "https://a.test/", maxBodyBytes }),
          `base64: ${answer.base64Encoded}`
        )
      }
    }))

  it.effect("keeps nothing of the document it gave once its caller lets go of it, while the scope stays open", () =>
    Effect.gen(function*() {
      const { browser, finish, page, respond } = yield* openStreamingPage({
        body: () => ({ result: { body: Buffer.from("<p>Given</p>").toString("base64"), base64Encoded: true } })
      })
      // In a function of its own, so that nothing of this test holds the document but the reference.
      const given = (requestId: string) =>
        Effect.gen(function*() {
          const wait = yield* Page.streamDocument(page, { maxBodyBytes })
          yield* requestSent(browser, { id: requestId, loaderId: requestId, url: "https://a.test/" })
          yield* respond(requestId, "https://a.test/")
          yield* finish(requestId)
          const document = yield* wait
          return document._tag === "Loaded" && document.body._tag === "Served"
            ? new WeakRef(document.body.bytes)
            : undefined
        })
      const references = [yield* given("L1"), yield* given("L2")]
      assert.isTrue(references.every((reference) => reference !== undefined))
      yield* drain
      // A weak reference is cleared only after the job that made it, so the collection comes after a turn.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))
      collect()
      // Before, each reader stayed subscribed, and the scope's finalizer kept the call's span, which holds the wait
      // it gave; either held the document until the scope closed.
      assert.deepStrictEqual(references.map((reference) => reference?.deref()), [undefined, undefined])
    }))
  it.effect("stops observing the page when setting the buffers fails or its caller stops waiting for it", () =>
    Effect.gen(function*() {
      for (const way of ["refused", "interrupted"] as const) {
        const { count, page } = yield* openStreamingPage({
          enable: () => way === "refused" ? { error: { code: -32000, message: "Refused" } } : undefined
        })
        // Whether each observation it made of the page has ended.
        const ended: Array<boolean> = []
        const watched: Page.Page = {
          ...page,
          observe: (events, handle) =>
            Effect.gen(function*() {
              yield* page.observe(events, handle)
              const index = ended.push(false) - 1
              yield* Effect.addFinalizer(() => Effect.sync(() => (ended[index] = true)))
            })
        }
        const starting = yield* Effect.forkChild(Effect.exit(Page.streamDocument(watched, { maxBodyBytes })))
        while (count("Network.enable") < 2) yield* drain
        if (way === "interrupted") yield* Fiber.interrupt(starting)
        else assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)))
        yield* drain
        // Before, the observation went on until the calling scope closed.
        assert.deepStrictEqual(ended, [true], way)
      }
    }))
})
