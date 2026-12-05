// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Fiber, Option, Schedule, Schema, Stream } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as ConfinedClient from "../src/ConfinedClient.ts"
import type { Connection } from "../src/Connection.ts"
import * as Targets from "../src/Targets.ts"
import {
  attachedOf,
  decodeTargets,
  type DevToolsClient,
  makeDevToolsClient,
  refusalOf,
  resultOf
} from "./DevToolsClient.ts"
import { makeTestServer } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const launch = Browser.launch({
  executablePath: executablePath ?? "",
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

// A timezone no test machine is expected to be in, and its offset on 1 January.
const timezone = "Asia/Tokyo"
const shown = "Asia/Tokyo -540"

// A promise that settles once the page has loaded, whenever it is asked.
const loaded = "new Promise((done) => document.readyState === 'complete' ? done() : addEventListener('load', done))"

const decodeValue = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Struct({ value: Schema.Unknown }) }))
// The loader `Page.navigate` began, and the document `Page.frameNavigated` committed.
const decodeLoader = Schema.decodeUnknownSync(Schema.Struct({ loaderId: Schema.String }))
const decodeNavigated = Schema.decodeUnknownSync(
  Schema.Struct({ frame: Schema.Struct({ loaderId: Schema.String, url: Schema.String }) })
)

/**
 * Sends `page`, a page of `confined`'s, to `url`, and waits for the document it goes to: the navigation's own
 * `Page.frameNavigated`, by the loader `Page.navigate` answered, and then that document's load. A page that
 * `Target.createTarget` opens at a URL loads meanwhile, and until its document commits, a read reaches the empty page
 * it starts at, where `loaded` answers at once and whatever a case writes is lost with it: so a case that reads its
 * page opens it at `about:blank` and sends it to its URL here. The client's `until` reads every message from the
 * first, so a commit told before `Page.navigate` answers is not missed, and another loader's, such as the empty
 * page's, does not match.
 */
const navigated = (confined: DevToolsClient, page: string, url: string) =>
  Effect.gen(function*() {
    yield* confined.call("Page.enable", {}, page)
    const { loaderId } = decodeLoader(resultOf(yield* confined.call("Page.navigate", { url }, page)))
    yield* confined.until((message) =>
      message.method === "Page.frameNavigated" && message.sessionId === page
      && decodeNavigated(message.params).frame.loaderId === loaderId
    )
    yield* confined.call("Runtime.evaluate", { expression: loaded, awaitPromise: true }, page)
  })
// A frame tree's first two levels, as `Page.getFrameTree` gives them.
const decodeTree = Schema.decodeUnknownSync(Schema.Struct({
  frameTree: Schema.Struct({
    frame: Schema.Struct({ id: Schema.String }),
    childFrames: Schema.optionalKey(Schema.Array(Schema.Struct({ frame: Schema.Struct({ id: Schema.String }) })))
  })
}))

/**
 * A browser with two BrowserContexts whose targets the driver follows, as the
 * Engine follows its Sessions', and a client confined to the first, given no
 * page of it as it starts; `before` runs first, once both are followed, as
 * to open a page there before the client connects, and what it gives is
 * given as `opened`.
 */
const servedAfter = <A, E>(
  before: (connection: Connection, own: BrowserContext.BrowserContext) => Effect.Effect<A, E>
) =>
  Effect.gen(function*() {
    const { connection } = yield* launch
    const targets = yield* Targets.make(connection)
    const own = yield* BrowserContext.make(connection)
    const other = yield* BrowserContext.make(connection)
    yield* targets.follow(own)
    yield* targets.follow(other)
    const opened = yield* before(connection, own)
    const client = yield* makeDevToolsClient
    const serving = yield* Effect.forkScoped(
      ConfinedClient.serve(own, (follower) => targets.follow(own, follower), client.client)
    )
    return { connection, targets, own, other, client, serving, opened }
  })

const served = servedAfter(() => Effect.void)

layer(NodeServices.layer, { excludeTestServices: true })("ConfinedClient", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "holds a pop-up of the page it opens until the client has set it up, then lets the client drive both",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { client } = yield* served
        yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
        // The page the client opens, told it waits, as the browser's own auto-attach tells it, at the empty page, and
        // sent to the server's once let run (`navigated`).
        const made = yield* client.call("Target.createTarget", { url: "about:blank" })
        const targetId = String(resultOf(made)["targetId"])
        const attached = attachedOf(
          yield* client.until((message) =>
            message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
          )
        )
        assert.isTrue(attached.waitingForDebugger)
        const page = attached.sessionId
        yield* client.call("Runtime.runIfWaitingForDebugger", {}, page)
        yield* navigated(client, page, `${server.origin}/`)
        const title = yield* client.call("Runtime.evaluate", { expression: "document.title" }, page)
        assert.strictEqual(decodeValue(resultOf(title)).result.value, "Test")
        // A pop-up of the page, which the browser holds before it loads. The opener's answer comes only once the
        // pop-up, in the same process, runs, so it is not waited for first.
        const opening = yield* Effect.forkScoped(client.call("Runtime.evaluate", {
          expression: `window.open("${server.origin}/first-script"); 1`,
          userGesture: true
        }, page))
        const popUp = attachedOf(
          yield* client.until((message) =>
            message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId !== targetId
          )
        )
        assert.isTrue(popUp.waitingForDebugger)
        // Held however long the client takes, as a pop-up let run would have loaded by now: still at the empty
        // page, with nothing run.
        yield* Effect.sleep("1 second")
        const held = yield* client.call("Runtime.evaluate", {
          expression: "location.href + ' ' + typeof window.firstSeen"
        }, popUp.sessionId)
        assert.strictEqual(decodeValue(resultOf(held)).result.value, "about:blank undefined")
        // What the client sets up before the pop-up runs, which its first script sees only if it waited.
        yield* client.call("Emulation.setTimezoneOverride", { timezoneId: timezone }, popUp.sessionId)
        // Let run, it still starts at the empty page, where `loaded` answers at once: so it is read once its own page
        // has committed, as `navigated` reads a page the client sends.
        yield* client.call("Page.enable", {}, popUp.sessionId)
        yield* client.call("Runtime.runIfWaitingForDebugger", {}, popUp.sessionId)
        yield* client.until((message) =>
          message.method === "Page.frameNavigated" && message.sessionId === popUp.sessionId
          && decodeNavigated(message.params).frame.url === `${server.origin}/first-script`
        )
        yield* client.call("Runtime.evaluate", { expression: loaded, awaitPromise: true }, popUp.sessionId)
        const seen = yield* client.call("Runtime.evaluate", { expression: "window.firstSeen" }, popUp.sessionId)
        assert.strictEqual(decodeValue(resultOf(seen)).result.value, shown)
        assert.strictEqual(decodeValue(resultOf(yield* Fiber.join(opening))).result.value, 1)
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "reaches neither another browser context's pages, nor one of its own it did not open, open before it connected or after, nor the browser itself",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        // A page of its own browser context open before the client connected, which it was not given.
        const { client, connection, own, other, opened: early } = yield* servedAfter((driver, ownContext) =>
          Effect.map(
            driver.send("Target.createTarget", { url: `${server.origin}/?early`, browserContextId: ownContext.id }),
            ({ targetId }) => targetId
          )
        )
        yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
        // A page of the other browser context, which runs without the client, and which it is never told of.
        const { targetId: foreign } = yield* connection.send("Target.createTarget", {
          url: `${server.origin}/`,
          browserContextId: other.id
        })
        // A page of its own browser context that the client did not open, opened by no page, at a web page's URL.
        const { targetId: unopened } = yield* connection.send("Target.createTarget", {
          url: `${server.origin}/?unopened`,
          browserContextId: own.id
        })
        yield* client.call("Target.setDiscoverTargets", { discover: true })
        const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets")))
        assert.notInclude(listed.targetInfos.map((info) => info.targetId), foreign)
        for (const targetId of [unopened, early]) {
          assert.notInclude(listed.targetInfos.map((info) => info.targetId), targetId)
          assert.include(
            refusalOf(yield* client.call("Target.attachToTarget", { targetId, flatten: true })).message,
            "a target this connection was not given"
          )
        }
        const attaching = yield* client.call("Target.attachToTarget", { targetId: foreign, flatten: true })
        assert.include(refusalOf(attaching).message, "a target this connection was not given")
        const closing = yield* client.call("Browser.close")
        assert.strictEqual(refusalOf(closing).code, -32000)
        const contexts = yield* client.call("Target.getBrowserContexts")
        assert.deepStrictEqual(resultOf(contexts), { browserContextIds: [] })
        // The other page's navigation began, and the browser still answers the driver.
        const { targetInfo } = yield* connection.send("Target.getTargetInfo", { targetId: foreign })
        assert.strictEqual(targetInfo.url, `${server.origin}/`)
        assert.isFalse(
          client.seen().some((message) => JSON.stringify(message).includes(foreign)),
          "the client was told nothing of the other browser context's page"
        )
        // Nor of the pages of its own browser context it did not open, whose navigations began too.
        for (
          const [targetId, url] of [[unopened, `${server.origin}/?unopened`], [
            early,
            `${server.origin}/?early`
          ]] as const
        ) {
          const { targetInfo: info } = yield* connection.send("Target.getTargetInfo", { targetId })
          assert.strictEqual(info.url, url)
          assert.isFalse(
            client.seen().some((message) => JSON.stringify(message).includes(targetId)),
            `the client was told nothing of the page ${url} it did not open`
          )
        }
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "closes the client's browser channel as it disconnects, and the driver's own goes on",
    () =>
      Effect.gen(function*() {
        const { client, connection, serving } = yield* served
        yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
        const made = yield* client.call("Target.createTarget", { url: "about:blank" })
        const targetId = String(resultOf(made)["targetId"])
        yield* client.until((message) => message.method === "Target.attachedToTarget")
        // The browser reports the client's browser channel closed on the driver's own channel, which opened it.
        const detached = yield* connection.listen("Target.detachedFromTarget")
        yield* client.disconnect
        yield* Fiber.join(serving)
        yield* detached.pipe(Stream.take(1), Stream.runDrain, Effect.timeout("10 seconds"))
        // The page goes on, and answers the driver.
        const { targetInfo } = yield* connection.send("Target.getTargetInfo", { targetId })
        assert.strictEqual(targetInfo.url, "about:blank")
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "lets a client read nothing of the clipboard another browser context's page copied into it",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { client, connection, other, own, targets } = yield* served
        // A second client, confined to the other browser context.
        const otherClient = yield* makeDevToolsClient
        yield* Effect.forkScoped(
          ConfinedClient.serve(other, (follower) => targets.follow(other, follower), otherClient.client)
        )
        // A page of the test server's, a secure context on 127.0.0.1, whose body is `html`.
        const pageOf = (confined: typeof client, html: string) =>
          Effect.gen(function*() {
            const made = yield* confined.call("Target.createTarget", { url: "about:blank" })
            const attached = yield* confined.call("Target.attachToTarget", {
              targetId: String(resultOf(made)["targetId"]),
              flatten: true
            })
            const page = String(resultOf(attached)["sessionId"])
            yield* navigated(confined, page, `${server.origin}/`)
            yield* confined.call("Emulation.setFocusEmulationEnabled", { enabled: true }, page)
            yield* confined.call("Runtime.evaluate", {
              expression: `document.body.innerHTML = ${JSON.stringify(html)}`
            }, page)
            return page
          })
        const evaluate = (confined: typeof client, page: string, expression: string) =>
          Effect.map(
            confined.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, page),
            (answer) => decodeValue(resultOf(answer)).result.value
          )
        // The first client copies a text of its page's into the clipboard, which the browser then holds, by the
        // system's own shortcut: Control and C, or on macOS Command and C, whose copy the app's menu makes, which a
        // key event sent over the protocol does not reach, so the key event names the editing command itself.
        const copying = yield* pageOf(client, "<textarea>copied in the first</textarea>")
        yield* evaluate(client, copying, "document.querySelector('textarea').select(), true")
        const onMac = process.platform === "darwin"
        for (const type of ["rawKeyDown", "keyUp"]) {
          yield* client.call("Input.dispatchKeyEvent", {
            type,
            modifiers: onMac ? 4 : 2,
            key: "c",
            code: "KeyC",
            windowsVirtualKeyCode: 67,
            ...(onMac && type === "rawKeyDown" ? { commands: ["copy"] } : {})
          }, copying)
        }
        yield* connection.send("Browser.grantPermissions", {
          permissions: ["clipboardReadWrite"],
          browserContextId: own.id
        })
        assert.strictEqual(yield* evaluate(client, copying, "navigator.clipboard.readText()"), "copied in the first")
        // The second can neither paste it nor be granted the clipboard, and its page reads none of it.
        const pasting = yield* pageOf(otherClient, "<textarea></textarea>")
        yield* evaluate(otherClient, pasting, "document.querySelector('textarea').focus(), true")
        for (
          const [method, params] of [
            ["Input.dispatchKeyEvent", {
              type: "rawKeyDown",
              modifiers: 2,
              key: "v",
              code: "KeyV",
              windowsVirtualKeyCode: 86
            }],
            ["Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5, button: "middle", clickCount: 1 }],
            ["Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 5, button: "middle", clickCount: 1 }]
          ] as const
        ) {
          assert.include(refusalOf(yield* otherClient.call(method, params, pasting)).message, "clipboard", method)
        }
        assert.include(
          refusalOf(yield* otherClient.call("Browser.grantPermissions", { permissions: ["clipboardReadWrite"] }))
            .message,
          "clipboard"
        )
        const read = yield* evaluate(
          otherClient,
          pasting,
          "Promise.race([navigator.clipboard.readText().then(String, (error) => error.name), "
            + "new Promise((done) => setTimeout(() => done('no answer'), 2000))])"
        )
        assert.notStrictEqual(read, "copied in the first")
        assert.strictEqual(yield* evaluate(otherClient, pasting, "document.querySelector('textarea').value"), "")
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "tells the client of no download another browser context's page begins",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection, other, client } = yield* served
        // A browser channel of the driver's own, told of the other BrowserContext's downloads, which shows the
        // browser told of this one.
        const { sessionId } = yield* connection.send("Target.attachToBrowserTarget")
        const watching = connection.attached(sessionId)
        const begun = yield* watching.listen("Browser.downloadWillBegin")
        yield* watching.send("Browser.setDownloadBehavior", {
          behavior: "default",
          browserContextId: other.id,
          eventsEnabled: true
        })
        // The client asks to be told of its own BrowserContext's downloads.
        const asked = yield* client.call("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true })
        assert.notProperty(asked, "error")
        yield* connection.send("Target.createTarget", { url: `${server.origin}/download`, browserContextId: other.id })
        assert.isTrue(Option.isSome(yield* Stream.runHead(begun).pipe(Effect.timeout("10 seconds"))))
        // A round trip after the browser told of it, by which any event of it for the client has come.
        yield* client.call("Browser.getVersion")
        const told = client.seen().filter((message) => message.method?.startsWith("Browser.download") === true)
        assert.deepStrictEqual(told, [])
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "is given no frame of the browser's own that its page opens, as the PDF viewer's, nor the one the viewer holds, but a web page's frame",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection, own, client } = yield* served
        const opened = resultOf(yield* client.call("Target.createTarget", { url: "about:blank" }))["targetId"]
        const attached = yield* client.call("Target.attachToTarget", { targetId: opened, flatten: true })
        const page = String(resultOf(attached)["sessionId"])
        // As Playwright follows a page's frames.
        yield* client.call(
          "Target.setAutoAttach",
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          page
        )
        yield* client.call("Page.navigate", { url: `${server.origin}/small.pdf` }, page)
        // Each frame the client is told waits is let run, as Playwright lets one run once it has set it up.
        const run = new Set<string>()
        const runHeld = Effect.forEach(client.seen(), (message) => {
          if (message.method !== "Target.attachedToTarget" || message.params?.["waitingForDebugger"] !== true) {
            return Effect.void
          }
          const { sessionId } = attachedOf(message)
          if (run.has(sessionId)) return Effect.void
          run.add(sessionId)
          return Effect.asVoid(client.call("Runtime.runIfWaitingForDebugger", {}, sessionId))
        }, { discard: true })
        // A target of the driver's own listing, once one matches, each frame held for the client let run meanwhile.
        const listedFor = (
          matches: (info: {
            readonly url: string
            readonly parentId?: string | undefined
            readonly browserContextId?: string | undefined
          }) => boolean
        ) =>
          runHeld.pipe(
            Effect.andThen(connection.send("Target.getTargets")),
            Effect.map(({ targetInfos }) => targetInfos.find(matches)),
            Effect.flatMap((found) => found === undefined ? Effect.fail("not yet") : Effect.succeed(found)),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
          )
        // The viewer's frame, which the browser opens in the client's BrowserContext, as the driver's own channel sees
        // it.
        const viewer = yield* listedFor((info) =>
          info.browserContextId === own.id && info.url.startsWith("chrome-extension:")
        )
        yield* client.call("Browser.getVersion")
        assert.deepStrictEqual(
          client.seen().filter((message) =>
            JSON.stringify(message).includes(viewer.targetId) || JSON.stringify(message).includes("chrome-extension:")
          ),
          []
        )
        assert.include(
          refusalOf(yield* client.call("Target.attachToTarget", { targetId: viewer.targetId, flatten: true })).message,
          "not given"
        )
        // The frame the viewer's holds at the PDF's own web URL, which the viewer drives, as the driver's own channel
        // sees it: not listed for the client, not told to its discovery, and not attachable.
        const plugin = yield* listedFor((info) => info.parentId === viewer.targetId)
        assert.strictEqual(plugin.url, `${server.origin}/small.pdf`)
        const listed = decodeTargets(resultOf(yield* client.call("Target.getTargets"))).targetInfos
        assert.notInclude(listed.map((info) => info.targetId), plugin.targetId)
        yield* client.call("Target.setDiscoverTargets", { discover: true })
        yield* client.call("Browser.getVersion")
        assert.notInclude(JSON.stringify(client.seen()), plugin.targetId)
        assert.include(
          refusalOf(yield* client.call("Target.attachToTarget", { targetId: plugin.targetId, flatten: true })).message,
          "not given"
        )
        // A frame of another site, in a process of its own, is given once it is named, and runs what the client
        // sends it.
        yield* navigated(client, page, `${server.origin}/`)
        const other = `http://localhost:${new URL(server.origin).port}/`
        yield* client.call("Runtime.evaluate", {
          expression: `document.body.append(Object.assign(document.createElement("iframe"), { src: "${other}" }))`
        }, page)
        const frame = attachedOf(
          yield* client.until((message) =>
            message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.url === other
          )
        )
        const evaluated = yield* client.call("Runtime.evaluate", { expression: "location.origin" }, frame.sessionId)
        assert.strictEqual(decodeValue(resultOf(evaluated)).result.value, other.slice(0, -1))
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives it the page it opens at the empty page, and its pages' pop-ups, opener or none, at the empty page or not",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { client } = yield* served
        yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
        const opened = String(resultOf(yield* client.call("Target.createTarget", { url: "about:blank" }))["targetId"])
        const attachment = (targetId: string) =>
          client.until((message) =>
            message.method === "Target.attachedToTarget" && attachedOf(message).targetInfo.targetId === targetId
          ).pipe(Effect.map((message) => attachedOf(message).sessionId))
        const page = yield* attachment(opened)
        const sum = yield* client.call("Runtime.evaluate", { expression: "1 + 1" }, page)
        assert.strictEqual(decodeValue(resultOf(sum)).result.value, 2)
        // Each first described with no URL and its opener named, a pop-up kept from its opener or not.
        for (const features of ["", "noopener"]) {
          const before = client.events("Target.attachedToTarget").length
          yield* client.call("Runtime.evaluate", {
            expression: `window.open("about:blank", "", ${JSON.stringify(features)}); 1`,
            userGesture: true
          }, page)
          // The attachment the client is told of next, the pop-up's.
          yield* client.until(() => client.events("Target.attachedToTarget").length > before)
          const popUp = attachedOf(client.events("Target.attachedToTarget")[before]).sessionId
          const where = yield* client.call("Runtime.evaluate", { expression: "location.href" }, popUp)
          assert.strictEqual(decodeValue(resultOf(where)).result.value, "about:blank", features)
        }
        // At a web page's URL, by script and by a link that opens a new window, which keeps no opener.
        const site = `${server.origin}/`
        yield* client.call("Runtime.evaluate", {
          expression: `document.body.append(Object.assign(document.createElement("a"), `
            + `{ href: "${site}", target: "_blank", id: "link", textContent: "link" })); 1`
        }, page)
        for (const opening of [`window.open("${site}")`, `document.getElementById("link").click()`]) {
          const before = client.events("Target.attachedToTarget").length
          yield* client.call("Runtime.evaluate", { expression: `${opening}; 1`, userGesture: true }, page)
          yield* client.until(() => client.events("Target.attachedToTarget").length > before)
          const popUp = attachedOf(client.events("Target.attachedToTarget")[before]).sessionId
          yield* client.call("Runtime.evaluate", { expression: "location.href" }, popUp).pipe(
            Effect.flatMap((where) =>
              decodeValue(resultOf(where)).result.value === site ? Effect.void : Effect.fail("not yet")
            ),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
          )
        }
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives a pop-up a frame of its own opens, one in a process of its own or one of its page's own process, with an opener, and none such a frame opens without one",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection, own, client } = yield* served
        yield* client.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
        const opened = String(resultOf(yield* client.call("Target.createTarget", { url: "about:blank" }))["targetId"])
        const told = (matches: (info: { readonly targetId: string; readonly url?: string | undefined }) => boolean) =>
          client.until((message) =>
            message.method === "Target.attachedToTarget" && matches(attachedOf(message).targetInfo)
          )
            .pipe(Effect.map((message) => attachedOf(message)))
        const page = (yield* told((info) => info.targetId === opened)).sessionId
        yield* navigated(client, page, `${server.origin}/`)
        yield* client.call(
          "Target.setAutoAttach",
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          page
        )
        // A frame of another site, in a process of its own, given once named, and two of the page's own site, one
        // at `about:srcdoc` and one loaded from a URL of the site.
        const other = `http://localhost:${new URL(server.origin).port}/`
        yield* client.call("Runtime.evaluate", {
          expression: `document.body.append(Object.assign(document.createElement("iframe"), { src: "${other}" }), `
            + `Object.assign(document.createElement("iframe"), { srcdoc: "<p>same</p>", id: "same" }), `
            + `Object.assign(document.createElement("iframe"), { src: "/?site", id: "site" })); 1`
        }, page)
        const frame = yield* told((info) => info.url === other)
        yield* client.call("Runtime.evaluate", {
          expression: `new Promise((done) => { const site = document.getElementById("site"); `
            + `site.contentDocument?.readyState === "complete" && site.contentWindow.location.search === "?site" `
            + `? done() : site.addEventListener("load", done) })`,
          awaitPromise: true
        }, page)
        const popUps = () =>
          connection.send("Target.getTargets").pipe(
            Effect.map(({ targetInfos }) =>
              targetInfos.filter((info) => info.browserContextId === own.id && info.openerId === opened)
            )
          )
        // The frame of another site opens one: given, as the frame that opened it is the client's.
        yield* client.call(
          "Runtime.evaluate",
          { expression: `window.open("about:blank"); 1`, userGesture: true },
          frame.sessionId
        )
        const fromFrame = yield* popUps().pipe(
          Effect.flatMap((found) => found.length === 1 ? Effect.succeed(found[0]) : Effect.fail("not yet")),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
        )
        assert.strictEqual(fromFrame?.openerFrameId, frame.targetInfo.targetId)
        const given = yield* told((info) => info.targetId === fromFrame?.targetId)
        const where = yield* client.call("Runtime.evaluate", { expression: "location.href" }, given.sessionId)
        assert.strictEqual(decodeValue(resultOf(where)).result.value, "about:blank")
        // Each frame of the page's own process opens one: given as it opens, since the page's frame tree holds that
        // frame, whose document has the storage key the pop-up's took from it. The frame tree's `securityOrigin`
        // would not show it for the frame loaded from a URL, whose own differs from the pop-up's at the empty page.
        const seen = new Set([fromFrame?.targetId])
        for (const id of ["same", "site"]) {
          yield* client.call("Runtime.evaluate", {
            expression: `document.getElementById("${id}").contentWindow.open("about:blank"); 1`,
            userGesture: true
          }, page)
          const popUp = yield* popUps().pipe(
            Effect.map((found) => found.find((info) => !seen.has(info.targetId))),
            Effect.flatMap((found) => found === undefined ? Effect.fail("not yet") : Effect.succeed(found)),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
          )
          seen.add(popUp.targetId)
          const popUpGiven = yield* told((info) => info.targetId === popUp.targetId)
          const popUpWhere = yield* client.call(
            "Runtime.evaluate",
            { expression: "location.href" },
            popUpGiven.sessionId
          )
          assert.strictEqual(decodeValue(resultOf(popUpWhere)).result.value, "about:blank", id)
        }
        // A link with `target="_blank"` in the frame loaded from a URL opens one without an opener, whose first
        // document has an origin of its own, which no storage key serializes: not given, once it runs, as its
        // document's title shows, since a target runs only once every set-up of it, `serve`'s among them, has ended.
        const linked = `${server.origin}/?linked`
        yield* client.call("Runtime.evaluate", {
          expression: `(() => { const site = document.getElementById("site").contentDocument; `
            + `const link = Object.assign(site.createElement("a"), { href: "${linked}", target: "_blank" }); `
            + `site.body.append(link); link.click(); return 1 })()`,
          userGesture: true
        }, page)
        const fromLink = yield* popUps().pipe(
          Effect.map((found) =>
            found.find((info) => !seen.has(info.targetId) && info.url === linked && info.title === "Test")
          ),
          Effect.flatMap((found) => found === undefined ? Effect.fail("not yet") : Effect.succeed(found)),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
        )
        assert.isFalse(fromLink.canAccessOpener)
        yield* client.call("Browser.getVersion")
        assert.notInclude(
          client.events("Target.attachedToTarget").map((event) => attachedOf(event).targetInfo.targetId),
          fromLink.targetId
        )
        assert.include(
          refusalOf(yield* client.call("Target.attachToTarget", { targetId: fromLink.targetId, flatten: true }))
            .message,
          "not given"
        )
        // The page's frame tree, read on its own channel: its own frame and the two frames of its own site, and not
        // the frame of another site, which is a target in a process of its own.
        const tree = decodeTree(resultOf(yield* client.call("Page.getFrameTree", {}, page))).frameTree
        const ids = [tree.frame.id, ...(tree.childFrames ?? []).map((child) => child.frame.id)]
        assert.strictEqual(ids.length, 3)
        assert.include(ids, opened)
        assert.notInclude(ids, frame.targetInfo.targetId)
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "reaches no extension's page by its page's own navigation, as the browser blocks it",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection, own, client } = yield* served
        const opened = String(resultOf(yield* client.call("Target.createTarget", { url: "about:blank" }))["targetId"])
        const page = String(
          resultOf(yield* client.call("Target.attachToTarget", { targetId: opened, flatten: true }))["sessionId"]
        )
        yield* navigated(client, page, `${server.origin}/`)
        // A web-accessible resource of the PDF viewer, reached by the page's own script.
        const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf_embedder.css"
        yield* client.call("Runtime.evaluate", { expression: `location.href = "${viewer}"; 1` }, page)
        // The browser blocks it: it describes the page at another URL, never the viewer's, and the page, gone where
        // the client may not have it, is taken from the client.
        const blocked = yield* connection.send("Target.getTargets").pipe(
          Effect.map(({ targetInfos }) => targetInfos.find((info) => info.targetId === opened)),
          Effect.flatMap((found) =>
            found !== undefined && found.url !== `${server.origin}/` ? Effect.succeed(found) : Effect.fail("not yet")
          ),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
        )
        assert.isFalse(blocked.url.startsWith("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai"), blocked.url)
        assert.strictEqual(blocked.browserContextId, own.id)
        const closed = yield* client.until((message) =>
          message.method === "Target.detachedFromTarget" && message.params?.["sessionId"] === page
        ).pipe(Effect.timeoutOption("10 seconds"))
        assert.isTrue(Option.isSome(closed), "the client is told its channel to the page closed")
      }).pipe(Effect.scoped),
    60_000
  )
})
