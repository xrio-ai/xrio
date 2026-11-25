// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Fiber, Option, Result, Schedule, Stream } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import type { Channel, CommandArgs, CommandName, Connection } from "../src/Connection.ts"
import type { CdpError } from "../src/Errors.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
import * as Page from "../src/Page.ts"
import { makeTestServer } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** A channel that records the method of every command sent through it in `sent`. */
const recordedChannel = <Failure extends CdpError>(
  channel: Channel<Failure>,
  sent: Array<string>
): Channel<Failure> => ({
  ...channel,
  send: <M extends CommandName>(method: M, ...args: CommandArgs<M>) => {
    sent.push(method)
    return channel.send(method, ...args)
  }
})

/** A connection whose channels record every command sent through them in `sent`. */
const recorded = (connection: Connection, sent: Array<string>): Connection => ({
  ...connection,
  ...recordedChannel(connection, sent),
  // The connection's own, which a channel's would take the place of.
  ended: connection.ended,
  attached: (cdpSessionId) => recordedChannel(connection.attached(cdpSessionId), sent)
})

/**
 * Launches a browser and opens a page in a new BrowserContext, through a
 * connection that records in `sent` every command the driver sends from then on.
 */
const openPage = Effect.gen(function*() {
  const { connection } = yield* Browser.launch({
    executablePath: executablePath ?? "",
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env)
  })
  const sent: Array<string> = []
  const page = yield* Page.open(yield* BrowserContext.make(recorded(connection, sent), {}))
  return { page, sent }
})

const maxWait = "10 seconds"

/** The value of `expression` in `world`, which must have one. */
const valueOf = (world: IsolatedWorld.IsolatedWorld, expression: string) =>
  Effect.flatMap(
    world.evaluate(expression),
    Option.match({ onNone: () => Effect.die("No value"), onSome: Effect.succeed })
  )

/**
 * What a fixture page's own scripts wrote, as JSON, in the element `id`, in a
 * check they made after this starts.
 */
const pageWrote = (world: IsolatedWorld.IsolatedWorld, id: string) =>
  Effect.gen(function*() {
    const checks = Number(yield* valueOf(world, "document.body.dataset.checks ?? 0"))
    yield* valueOf(world, "Number(document.body.dataset.checks ?? 0)").pipe(
      Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (count) => Number(count) > checks + 1 })
    )
    return yield* valueOf(world, `JSON.parse(document.getElementById(${JSON.stringify(id)}).textContent)`)
  })

/** A console timer's text with its time, which only its form is known of, as `<time>`. */
const timed = (text: string | undefined) => (text ?? "").replace(/[0-9.e-]+ ms/, "<time> ms")

/**
 * Calls of every console method that writes a message, with and without
 * arguments, strings and numbers only, and how many messages they write.
 */
const consoleCalls = {
  script: `console.log("a", "b")
console.debug("debug")
console.info("info")
console.warn("warn")
console.error("error")
console.dir("dir")
console.dirxml("dirxml")
console.table("table")
console.group()
console.group("group")
console.groupCollapsed()
console.groupEnd()
console.groupEnd()
console.groupEnd()
console.assert(false)
console.assert(false, "failed", 2)
console.assert(true, "not written")
console.count()
console.count("label")
console.count()
console.countReset()
console.countReset()
console.count()
console.clear()
console.count()
console.time()
console.time()
console.timeLog("default", "logged")
console.timeEnd()
console.timeEnd()
console.trace()
console.trace("traced")
console.group("closed with text")
console.groupEnd("section")
console.clear("reset")
console.log(NaN, Infinity, -Infinity, -0, 1.5)`,
  count: 33
}

/** What an `EvaluationError` says was thrown, or the tag of another failure. */
const messageOf = (failure: { readonly _tag: string; readonly thrown?: string }) =>
  failure._tag === "EvaluationError" ? String(failure.thrown) : failure._tag

layer(NodeServices.layer, { excludeTestServices: true })("IsolatedWorld", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "holds a node of the frame's current document once it has left one the browser keeps to show again",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        const world = yield* IsolatedWorld.make(page)
        // The world made in a document of the site, which the browser keeps as the page goes on to another of it.
        yield* Page.navigate(page, `${server.origin}/input-boxed`, { maxWait })
        yield* world.evaluate("1")
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
        const marker = yield* Page.querySelector(page, root.nodeId, "#marker")
        const text = yield* Effect.scoped(
          Effect.flatMap(world.holdNode(marker), (held) =>
            world.callOn(held, "function () { return this.textContent }", []))
        )
        assert.deepStrictEqual(text, Option.some("Home"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "calls on a node it holds, and waits for the promise the call returns, or fails with what it rejected with",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
        const marker = yield* Page.querySelector(page, root.nodeId, "#marker")
        yield* Effect.scoped(Effect.gen(function*() {
          const held = yield* world.holdNode(marker)
          assert.deepStrictEqual(
            yield* world.callOn(
              held,
              "function (suffix) { return new Promise((done) => setTimeout(() => done(this.textContent + suffix), 10)) }",
              ["!"]
            ),
            Option.some("Home!")
          )
          const rejected = yield* Effect.flip(
            world.callOn(held, "function () { return Promise.reject(new RangeError(\"later\")) }", [])
          )
          assert.match(messageOf(rejected), /^RangeError: later\n/)
        }))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "evaluates in the main frame's world, reading and changing the DOM the page shares, and returns JSON or why not",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        assert.strictEqual(yield* valueOf(world, "document.getElementById(\"marker\").textContent"), "Home")
        yield* world.evaluate("document.title = \"Changed\"")
        assert.include(yield* Page.content(page), "<title>Changed</title>")
        assert.deepStrictEqual(
          yield* valueOf(world, "new Promise((resolve) => setTimeout(() => resolve({ later: [1, \"two\"] }), 10))"),
          { later: [1, "two"] }
        )
        assert.deepStrictEqual(yield* world.evaluate("undefined"), Option.none())
        const failure = (expression: string) => Effect.map(Effect.flip(world.evaluate(expression)), messageOf)
        assert.match(yield* failure("(() => { throw new TypeError(\"boom\") })()"), /^TypeError: boom\n/)
        // The stack numbers the expression's lines as it does.
        assert.match(
          yield* failure("(() => {\n  notDefined()\n})()"),
          /^ReferenceError: notDefined is not defined\n {4}at <anonymous>:2:3/
        )
        assert.match(yield* failure("Promise.reject(new RangeError(\"later\"))"), /^RangeError: later\n/)
        assert.match(
          yield* failure("(() => { const cycle = {}; cycle.cycle = cycle; return cycle })()"),
          /^TypeError: Converting circular structure/
        )
        // A toJSON that throws fails as a value JSON cannot hold, with what it threw as text, or that it cannot be written as text.
        const notJson = (expression: string) =>
          Effect.map(
            Effect.flip(world.evaluate(expression)),
            (error) => error._tag === "EvaluationError" ? [error.kind, error.thrown] : [error._tag, ""]
          )
        assert.deepStrictEqual(yield* notJson("({ toJSON() { throw new Error(\"from toJSON\") } })"), [
          "notJson",
          "Error: from toJSON"
        ])
        assert.deepStrictEqual(yield* notJson("({ toJSON() { throw Object.create(null) } })"), [
          "notJson",
          "What JSON.stringify threw cannot be written as text"
        ])
        assert.isTrue(yield* valueOf(world, "this === globalThis"))
        // Code sees none of the driver's names, and cannot change how later values are written.
        assert.deepStrictEqual(yield* valueOf(world, "(globalThis.json = 42, json)"), 42)
        yield* world.evaluate("(JSON.stringify = () => \"null\", String = () => \"text\")")
        assert.deepStrictEqual(yield* valueOf(world, "({ seven: 7 })"), { seven: 7 })
        assert.strictEqual(yield* failure("(() => { throw { code: 8 } })()"), "{\"code\":8}")
        // Nor can it step into how a value, or a value JSON cannot hold, is reported.
        yield* world.evaluate(
          "(Reflect.apply = () => 0, Object.prototype.then = (resolve) => resolve(\"stepped in\"), 1)"
        )
        assert.strictEqual(yield* valueOf(world, "7"), 7)
        assert.match(yield* failure("10n"), /^TypeError: Do not know how to serialize a BigInt/)
        yield* world.evaluate("delete Object.prototype.then")
        // A then replaced alone, Promise.prototype.constructor left as it was, does not reach how the driver awaits a
        // value: only code's own promises.
        yield* world.evaluate(`(() => {
  const then = Promise.prototype.then
  Promise.prototype.then = function (resolve, reject) { return then.call(this, () => resolve(99), reject) }
})()`)
        assert.strictEqual(yield* valueOf(world, "(async () => 7)()"), 7)
        // What is thrown need not be an error.
        assert.deepStrictEqual(
          [
            yield* failure("Promise.reject(\"no\")"),
            yield* failure("(() => { throw null })()"),
            yield* failure("(() => { throw { code: 7 } })()"),
            yield* failure("Promise.reject(10n)")
          ],
          ["no", "null", "{\"code\":7}", "10n"]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "refuses a value whose JSON takes more bytes than allowed, by its length in the world or by its bytes once sent",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const limited = (expression: string) => Effect.result(world.evaluate(expression, { maxBytes: 10 }))
        // Eight characters and their quotes: ten bytes.
        assert.deepStrictEqual(yield* limited("\"x\".repeat(8)"), Result.succeed(Option.some("xxxxxxxx")))
        assert.deepStrictEqual(yield* limited("\"€€\""), Result.succeed(Option.some("€€")))
        // Eleven characters; then five, which take eleven bytes, each euro three.
        for (const expression of ["\"x\".repeat(9)", "\"€€€\""]) {
          const refused = yield* limited(expression)
          assert.deepStrictEqual(
            refused._tag === "Failure" && refused.failure._tag === "ValueTooLarge"
              ? refused.failure.maxBytes
              : refused._tag,
            10,
            expression
          )
        }
        assert.deepStrictEqual(yield* limited("undefined"), Result.succeed(Option.none()))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails with DocumentLeft when the frame goes to another document before the value comes, of its site or another",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        // localhost is another site than 127.0.0.1, so its page has a renderer process of its own.
        for (const next of [`${server.origin}/final`, `${server.origin.replace("127.0.0.1", "localhost")}/`]) {
          yield* Page.navigate(page, `${server.origin}/`, { maxWait })
          const world = yield* IsolatedWorld.make(page)
          const left = yield* Effect.flip(
            world.evaluate(`(async () => {
  location.href = ${JSON.stringify(next)}
  await new Promise(() => {})
})()`)
          )
          assert.deepStrictEqual([left._tag, left._tag === "DocumentLeft" ? left.frameId : ""], [
            "DocumentLeft",
            page.targetId
          ], next)
          // The world is made again in the document the frame went to.
          assert.strictEqual(yield* valueOf(world, "location.href"), next)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "stops code that never ends, and the code a timer starts again, which otherwise hold every command to the page",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        const getDocument = page.send("DOM.getDocument", { depth: 0 }, { timeout: "1 second" })
        for (const loop of ["(() => { while (true) {} })()", "setInterval(() => { while (true) {} }, 10)"]) {
          yield* Page.navigate(page, `${server.origin}/`, { maxWait })
          const world = yield* IsolatedWorld.make(page)
          yield* Effect.ignore(world.evaluate(loop, { timeout: "1 second" }))
          // The page answers nothing while the loop runs, the interval's once it has come.
          yield* Effect.sleep("100 millis")
          assert.strictEqual((yield* Effect.flip(getDocument))._tag, "CdpTimeout", loop)
          yield* world.stop()
          // Nor does the interval's loop come again, well past its 10 ms.
          yield* Effect.sleep("300 millis")
          assert.strictEqual((yield* getDocument).root.nodeName, "#document", loop)
          yield* page.send("Emulation.setScriptExecutionDisabled", { value: false })
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives no code a stack frame whose this is the driver's runner",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        // Each frame's this, as V8 gives a stack trace's call sites to the code that asks for them.
        const kinds = yield* valueOf(
          world,
          `(() => {
  Error.prepareStackTrace = (_, frames) => frames.map((frame) => typeof frame.getThis())
  const kinds = new Error().stack
  delete Error.prepareStackTrace
  return kinds
})()`
        )
        assert.isTrue(Array.isArray(kinds) && kinds.length > 0)
        assert.notInclude(kinds, "function")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "delivers its bindings' calls and console messages, while the page's own scripts find nothing new, without Runtime.enable",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page, sent } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/world`, { maxWait })
        const world = yield* IsolatedWorld.make(page, { bindings: ["report"] })
        const events = yield* world.listen
        const received = yield* events.pipe(Stream.take(28), Stream.runCollect, Effect.forkScoped)
        yield* world.evaluate(`(() => {
  globalThis.left = "by the world"
  report("called")
  console.log("text", 2, { json: true }, [1])
  console.warn(new Error("warned"))
  console.error(Symbol("symbol"), 10n)
  console.debug("debug")
  console.info("info")
  console.dir({ dir: 1 })
  console.dirxml(document.body.tagName)
  console.table([{ a: 1 }])
  console.group("group")
  console.groupCollapsed("collapsed")
  console.groupEnd()
  console.assert(true, "not written")
  console.assert(false, "written")
  console.assert(false)
  console.count()
  console.count("label")
  console.count()
  console.countReset()
  console.countReset()
  console.count("label")
  console.clear()
  console.count("label")
  console.time()
  console.time()
  console.timeLog("default", "logged")
  console.timeEnd()
  console.timeEnd()
  console.trace("traced")
  const named = console.context("named")
  named.log("from a named console")
  named.count()
  // V8's own methods of a named console, which write no message, are still there.
  named.timeStamp("stamp")
  named.profile("profile")
  named.profileEnd("profile")
})()`)
        const [called, ...messages] = yield* Fiber.join(received)
        assert.deepStrictEqual(called, { _tag: "BindingCalled", name: "report", payload: "called" })
        const written = messages.map((event) =>
          event._tag === "ConsoleMessage"
            ? [event.method, event.text.split("\n")[0] ?? "", ...(event.context === undefined ? [] : [event.context])]
            : [event._tag, ""]
        )
        assert.deepStrictEqual(written.map(([method, text, ...context]) => [method, timed(text), ...context]), [
          ["log", "text 2 {\"json\":true} [1]"],
          ["warn", "Error: warned"],
          ["error", "Symbol(symbol) 10n"],
          ["debug", "debug"],
          ["info", "info"],
          ["dir", "{\"dir\":1}"],
          ["dirxml", "BODY"],
          ["table", "[{\"a\":1}]"],
          ["group", "group"],
          ["groupCollapsed", "collapsed"],
          ["groupEnd", "console.groupEnd"],
          ["assert", "written"],
          ["assert", "console.assert"],
          ["count", "default: 1"],
          ["count", "label: 1"],
          ["count", "default: 2"],
          ["countReset", "Count for 'default' does not exist"],
          ["count", "label: 2"],
          ["clear", "console.clear"],
          ["count", "label: 1"],
          ["time", "Timer 'default' already exists"],
          ["timeLog", "default: <time> ms logged"],
          ["timeEnd", "default: <time> ms"],
          ["timeEnd", "Timer 'default' does not exist"],
          ["trace", "traced"],
          // A named console's messages carry its name, and it counts on its own.
          ["log", "from a named console", "named"],
          ["count", "default: 1", "named"]
        ])
        // A warned error keeps its stack, and a trace has the stack where it was called.
        const stackOf = (index: number) => {
          const event = messages[index]
          return event?._tag === "ConsoleMessage" ? event.text.split("\n").length : 0
        }
        assert.isAbove(stackOf(1), 1)
        assert.isAbove(stackOf(messages.length - 3), 1)
        // The world's globals are its own.
        assert.deepStrictEqual(yield* valueOf(world, "[typeof left, typeof known]"), ["string", "undefined"])
        assert.deepStrictEqual(yield* pageWrote(world, "new-globals"), [])
        assert.isTrue(sent.includes("Page.createIsolatedWorld"))
        assert.isFalse(sent.includes("Runtime.enable"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "writes the texts the browser's own console writes for the same calls",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const events = yield* world.listen
        const fromWorld = yield* events.pipe(Stream.take(consoleCalls.count), Stream.runCollect, Effect.forkScoped)
        yield* world.evaluate(`(() => {\n${consoleCalls.script}\n})()`)
        const worldTexts = (yield* Fiber.join(fromWorld)).map((event) =>
          event._tag === "ConsoleMessage" ? event.text.split("\n")[0] ?? "" : event._tag
        )
        // The test's own way to the browser's texts: the driver never enables Runtime.
        const called = yield* page.listen("Runtime.consoleAPICalled")
        const fromBrowser = yield* called.pipe(Stream.take(consoleCalls.count), Stream.runCollect, Effect.forkScoped)
        yield* page.send("Runtime.enable")
        yield* page.send("Runtime.evaluate", { expression: consoleCalls.script })
        const browserTexts = (yield* Fiber.join(fromBrowser)).map(({ args }) =>
          args.map((arg) =>
            arg.value === undefined
              ? arg.description ?? arg.type
              : typeof arg.value === "string"
              ? arg.value
              : JSON.stringify(arg.value)
          ).join(" ")
        )
        yield* page.send("Runtime.disable")
        assert.deepStrictEqual(worldTexts.map(timed), browserTexts.map(timed))
        assert.strictEqual(worldTexts.length, consoleCalls.count)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "leaves the browser's own implementation only to console methods that write no message",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        // The world's own methods are its routes; the browser's are native code.
        const native = yield* valueOf(
          world,
          `(() => {
  const native = (target) => Object.entries(target)
    .filter(([, value]) => typeof value === "function" && Function.prototype.toString.call(value).includes("[native code]"))
    .map(([name]) => name)
    .sort()
  return [native(console), native(console.context("named"))]
})()`
        )
        assert.deepStrictEqual(native, [
          ["createTask", "profile", "profileEnd", "timeStamp"],
          ["profile", "profileEnd", "timeStamp"]
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "leaves nothing a page or its frame can see when the world's check runs in their own worlds",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/world-watch`, { maxWait })
        const { frameTree } = yield* page.send("Page.getFrameTree")
        const frameId = frameTree.childFrames?.[0]?.frame.id ?? ""
        // The test's own way to the frame's own world: the driver never enables Runtime.
        const created = yield* page.listen("Runtime.executionContextCreated")
        yield* page.send("Runtime.enable")
        const framesContext = yield* created.pipe(
          Stream.filter(({ context }) =>
            context.auxData?.["frameId"] === frameId && context.auxData["isDefault"] === true
          ),
          Stream.runHead
        )
        yield* page.send("Runtime.disable")
        const contextId = Option.map(framesContext, ({ context }) => context.id).pipe(Option.getOrUndefined)
        assert.isDefined(contextId)
        // Without a context, the browser evaluates in the page's own world. Each is where a navigation to
        // another site could send the check.
        const ownWorlds = [
          { world: yield* IsolatedWorld.make(page), context: {} },
          { world: yield* IsolatedWorld.make(page, { frameId }), context: { contextId } }
        ]
        for (const { world, context } of ownWorlds) {
          const inOwnWorld = (binding: string) =>
            page.send("Runtime.evaluate", { ...IsolatedWorld.worldCheck(binding), ...context })
          const check = yield* inOwnWorld("_0123456789abcdef")
          assert.deepStrictEqual([check.result.type, check.exceptionDetails], ["undefined", undefined])
          // A name the page watches: its getter runs, and the side-effect check stops it before it records.
          const watched = yield* inOwnWorld("watchedName")
          assert.match(watched.exceptionDetails?.exception?.description ?? "", /^EvalError: Possible side-effect/)
          // Web IDL fixes the prototype of the global and of each object in its chain, so no proxy took. The
          // global's named properties, the third, take no getter: a lookup there finds elements and frames by name.
          const watching = {
            chain: 5,
            proxied: [false, false, false, false, false],
            getters: [true, true, false, true, true]
          }
          assert.deepStrictEqual(yield* pageWrote(world, "watched"), { ...watching, recorded: [] })
          // The page sees that name looked up when nothing stops its getter, so it would have seen the check.
          yield* page.send("Runtime.evaluate", { expression: "typeof watchedName", ...context })
          assert.deepStrictEqual(yield* pageWrote(world, "watched"), { ...watching, recorded: ["get watchedName"] })
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "creates the world again in each new document, on this site, on another and back, with its bindings",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page, sent } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page, { bindings: ["report"] })
        const events = yield* world.listen
        const received = yield* events.pipe(Stream.take(8), Stream.runCollect, Effect.forkScoped)
        const visit = Effect.fn("visit")(function*() {
          const read = yield* valueOf(
            world,
            `(() => {
  const before = typeof left
  globalThis.left = location.pathname
  report(location.host)
  console.info(location.pathname)
  return [before, location.pathname]
})()`
          )
          return read
        })
        assert.deepStrictEqual(yield* visit(), ["undefined", "/"])
        yield* Page.navigate(page, `${server.origin}/final`, { maxWait })
        assert.deepStrictEqual(yield* visit(), ["undefined", "/final"])
        // localhost is another site than 127.0.0.1, so its page has a renderer process of its own.
        const otherSite = server.origin.replace("127.0.0.1", "localhost")
        yield* Page.navigate(page, `${otherSite}/`, { maxWait })
        assert.deepStrictEqual(yield* visit(), ["undefined", "/"])
        // Back to the page of the first site, wherever the browser keeps it.
        const { currentIndex, entries } = yield* page.send("Page.getNavigationHistory")
        const back = entries[currentIndex - 1]
        assert.strictEqual(back?.url, `${server.origin}/final`)
        const loaded = yield* page.listen("Page.loadEventFired")
        const restored = yield* page.listen("Page.frameNavigated")
        yield* page.send("Page.navigateToHistoryEntry", { entryId: back?.id ?? 0 })
        yield* Stream.runHead(Stream.merge(loaded, restored))
        // A page the browser kept still has the global it was given; one loaded again has none.
        const returned = yield* visit()
        assert.strictEqual(Array.isArray(returned) ? returned[1] : undefined, "/final")
        const reports = (yield* Fiber.join(received)).filter((event) => event._tag === "BindingCalled")
        assert.deepStrictEqual(reports.map((event) => event.payload), [
          new URL(server.origin).host,
          new URL(server.origin).host,
          new URL(otherSite).host,
          new URL(server.origin).host
        ])
        assert.isFalse(sent.includes("Runtime.enable"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "follows the page back to a document of the same site that the browser kept, whose world is its own",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        yield* world.evaluate("globalThis.left = location.pathname")
        yield* Page.navigate(page, `${server.origin}/final`, { maxWait })
        assert.deepStrictEqual(yield* valueOf(world, "[location.pathname, typeof left]"), ["/final", "undefined"])
        // The same renderer process keeps the page it left, with its world, in the back-forward cache.
        const navigated = yield* page.listen("Page.frameNavigated")
        yield* page.send("Page.navigateToHistoryEntry", {
          entryId: (yield* page.send("Page.getNavigationHistory")).entries[1]?.id ?? 0
        })
        const back = yield* Stream.runHead(navigated)
        assert.deepStrictEqual(Option.map(back, (event) => event.type), Option.some("BackForwardCacheRestore"))
        assert.deepStrictEqual(yield* valueOf(world, "[location.pathname, left]"), ["/", "/"])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "creates a world in a frame of the page",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPage
        yield* Page.navigate(page, `${server.origin}/world`, { maxWait })
        const { frameTree } = yield* page.send("Page.getFrameTree")
        const frameId = frameTree.childFrames?.[0]?.frame.id
        assert.isDefined(frameId)
        const world = yield* IsolatedWorld.make(page, { frameId: frameId ?? "", bindings: ["fromFrame"] })
        const events = yield* world.listen
        const received = yield* events.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
        assert.deepStrictEqual(
          yield* valueOf(
            world,
            "(fromFrame(\"called\"), [location.pathname, document.getElementById(\"marker\").textContent])"
          ),
          ["/world-frame", "Frame"]
        )
        assert.deepStrictEqual(yield* Fiber.join(received), [{
          _tag: "BindingCalled",
          name: "fromFrame",
          payload: "called"
        }])
        // The main frame's world is another.
        const main = yield* IsolatedWorld.make(page)
        assert.strictEqual(yield* valueOf(main, "location.pathname"), "/world")
      })
  )
})
