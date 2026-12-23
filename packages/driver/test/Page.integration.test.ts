// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, Fiber, Option, Schedule, Stream } from "effect"
import { constants } from "node:buffer"
import { createServer } from "node:net"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import { CdpProtocolError, CdpTargetGone } from "../src/Errors.ts"
import * as Framing from "../src/Framing.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
import * as Page from "../src/Page.ts"
import * as Png from "../src/Png.ts"
import { makeTestServer, streamedParts, unusedPort } from "./TestServer.ts"
import { isXrioBrowser } from "./XrioBrowser.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

// Whether it is Xrio Browser, for the cases of what only it does.
const xrioBrowser = await isXrioBrowser()

/**
 * What this file's browser whose renderer a case crashes on purpose is
 * started with: the file, as the run's ASan results check names it. Under
 * ASan, the capture of that browser's standard error then names the file, and
 * the check accepts the fatal Chromium logs for `Page.crash` from that
 * browser alone, for this file's crash case. Other builds ignore it.
 */
const crashesOnPurpose = { XRIO_ASAN_CRASHES_ON_PURPOSE: "packages/driver/test/Page.integration.test.ts" }

/**
 * Launches a browser, with `environment` beside what it takes from this
 * process, and opens a page in a new BrowserContext, with the connection it is on.
 */
const openPageOn = ({ context = {}, environment = {}, page = {} }: {
  readonly context?: BrowserContext.BrowserContextOptions
  readonly page?: Page.OpenOptions
  readonly environment?: Readonly<Record<string, string>>
} = {}) =>
  Effect.gen(function*() {
    const { connection } = yield* Browser.launch({
      executablePath: executablePath ?? "",
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: { ...Browser.environmentFrom(process.env), ...environment }
    })
    const browserContext = yield* BrowserContext.make(connection, context)
    return { connection, browserContext, page: yield* Page.open(browserContext, page) }
  })

/** Launches a browser and opens a page in a new BrowserContext. */
const openPage = (options: BrowserContext.BrowserContextOptions = {}, pageOptions: Page.OpenOptions = {}) =>
  Effect.map(openPageOn({ context: options, page: pageOptions }), ({ page }) => page)

const maxWait = "10 seconds"

// A bound on a held body that only the pages made to pass it reach.
const maxBodyBytes = Page.BodyBytes.make(1024 * 1024)

/** A response's `Content-Type`, empty without one. */
const typeOf = (headers: ReadonlyArray<{ readonly name: string; readonly value: string }>) =>
  headers.find(({ name }) => name.toLowerCase() === "content-type")?.value ?? ""

/** A response's body as UTF-8 text, empty for none. */
const textOf = (response: Option.Option<Page.HeldResponse>): string =>
  Option.isSome(response) ? Buffer.from(response.value.body).toString("utf8") : ""

/**
 * Opens the page whose only frame fills it, and its reader of the frame,
 * whose page sends each command through `hook` first, told the command and
 * how many of that command came before it since the reader found the
 * frame's owner. The hook passes the command on, or moves the frame alone on
 * to its next document, served with 404, before it or just after it: by
 * navigating the frame, or, `by: "src"`, by giving its owner that address as
 * its `src`, as the page's own script would.
 */
const fillingFrameHooked = (
  hook: (method: string, before: number) => "pass" | "passThenMove" | "moveThenPass",
  by: "navigation" | "src" = "navigation"
) =>
  Effect.gen(function*() {
    const server = yield* makeTestServer
    const page = yield* openPage()
    const snapshot = yield* Page.observeDocument(page)
    yield* Page.navigate(page, `${server.origin}/filling-frame-shell`, { maxWait })
    const { navigation } = yield* Page.readDocument(page, snapshot)
    const moveFrame = Effect.orDie(Effect.gen(function*() {
      if (by === "navigation") {
        const frameId = (yield* page.send("Page.getFrameTree")).frameTree.childFrames?.[0]?.frame.id ?? ""
        yield* page.send("Page.navigate", { url: `${server.origin}/filling-frame-next`, frameId })
      } else {
        const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
        const nodeId = yield* Page.querySelector(page, root.nodeId, "iframe")
        yield* page.send("DOM.setAttributeValue", { nodeId, name: "src", value: "/filling-frame-next" })
      }
      yield* page.send("Page.getFrameTree").pipe(
        Effect.repeat({
          until: ({ frameTree }) => frameTree.childFrames?.[0]?.frame.url === `${server.origin}/filling-frame-next`,
          schedule: Schedule.spaced("20 millis")
        }),
        Effect.timeout("5 seconds")
      )
    }))
    // How many of each command the reader sent since it found the frame's owner, from when it did.
    let counts: Map<string, number> | undefined
    const send: Page.Page["send"] = (method, ...args) =>
      Effect.gen(function*() {
        const before = counts?.get(method) ?? 0
        counts?.set(method, before + 1)
        const action = counts === undefined ? "pass" : hook(method, before)
        if (method === "DOM.getFrameOwner") counts ??= new Map()
        if (action === "moveThenPass") yield* moveFrame
        const answer = yield* page.send(method, ...args)
        if (action === "passThenMove") yield* moveFrame
        return answer
      })
    return yield* Page.readFillingFrame({ ...page, send }, snapshot, navigation, () => Effect.undefined)
  })

layer(NodeServices.layer, { excludeTestServices: true })("Page", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "reads the document of a frame that fills the page, with its own response",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const snapshot = yield* Page.observeDocument(page)
        yield* Page.navigate(page, `${server.origin}/filling-frame-shell`, { maxWait })
        const { navigation } = yield* Page.readDocument(page, snapshot)
        const found = yield* Page.readFillingFrame(page, snapshot, navigation, () => Effect.undefined)
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.strictEqual(found.frame.url, `${server.origin}/filling-frame`)
        assert.strictEqual(found.frame.requested, `${server.origin}/filling-frame`)
        assert.include(found.frame.html, "The frame's own document")
        assert.strictEqual(found.frame.response?.status, 403)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads a filling frame that went on to another document by itself as it was read, its HTML and response of one document",
    () =>
      Effect.gen(function*() {
        // The frame goes on once the reader has found it, before it reads the frame's document.
        const found = yield* fillingFrameHooked((method, before) =>
          method === "DOM.describeNode" && before === 0 ? "moveThenPass" : "pass"
        )
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's next document")
        assert.strictEqual(found.frame.response?.status, 404)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads a filling frame again that went on to another document between its loader and its HTML",
    () =>
      Effect.gen(function*() {
        // The frame goes on after its loader and its document's node are read, before that document's HTML is: the
        // browser then answers for the node of the document it left, or refuses it, and the reader reads again.
        const found = yield* fillingFrameHooked((method, before) =>
          method === "DOM.getOuterHTML" && before === 0 ? "moveThenPass" : "pass"
        )
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's next document")
        assert.strictEqual(found.frame.response?.status, 404)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps the response of the filling frame's document read, though the frame went on to another once it was read",
    () =>
      Effect.gen(function*() {
        // Both reads of its loader name the first document; the frame goes on just after the second.
        const found = yield* fillingFrameHooked((method, before) =>
          method === "Page.getFrameTree" && before === 1 ? "passThenMove" : "pass"
        )
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's own document")
        assert.strictEqual(found.frame.response?.status, 403)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives the address the page asked the filling frame for as its document was read, though the page changed it",
    () =>
      Effect.gen(function*() {
        // The page gives the frame's owner another `src` just after the reader first reads the owner.
        const found = yield* fillingFrameHooked(
          (method, before) => method === "DOM.describeNode" && before === 0 ? "passThenMove" : "pass",
          "src"
        )
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's next document")
        assert.strictEqual(found.frame.requested, found.frame.url)
        assert.match(found.frame.requested ?? "", /\/filling-frame-next$/)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads a page that went on to another document while its filling frame was read as moved on, telling the caller its document was taken away",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const snapshot = yield* Page.observeDocument(page)
        yield* Page.navigate(page, `${server.origin}/filling-frame-elsewhere`, { maxWait })
        const { navigation } = yield* Page.readDocument(page, snapshot)
        // The frame, of another site, is asked for through its target, by when the page has gone on to the article.
        let asked = 0
        const told: Array<Page.TakenAway["what"]> = []
        const found = yield* Page.readFillingFrame(
          page,
          snapshot,
          navigation,
          () =>
            Effect.gen(function*() {
              asked++
              yield* Effect.orDie(Page.navigate(page, `${server.origin}/filling-frame-article`, { maxWait }))
              return undefined
            }),
          {
            readAgain: (taken) =>
              Effect.sync(() => {
                told.push(taken.what)
              })
          }
        )
        // The frame taken away as the page went on, and found again on the article, which holds none; then the page's
        // document, so that a caller that reads the page again for it counts the document the page went on from.
        assert.deepStrictEqual([asked, found._tag, told], [1, "MovedOn", ["element", "document"]])
      })
  )

  it.effect.skipIf(executablePath === undefined)("loads a page and reads its HTML", () =>
    Effect.gen(function*() {
      const server = yield* makeTestServer
      const page = yield* openPage()
      const navigation = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
      assert.deepStrictEqual(
        [navigation.url, navigation.response?.status, navigation.loaded, navigation.networkQuiet],
        [`${server.origin}/`, 200, true, true]
      )
      const html = yield* Page.content(page)
      assert.match(html, /^<!DOCTYPE html><html>/)
      assert.include(html, "<p id=\"marker\">Home</p>")
    }))

  it.effect.skipIf(executablePath === undefined)(
    "returns an HTTP error as a navigation with its status",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const navigation = yield* Page.navigate(yield* openPage(), `${server.origin}/missing`, { maxWait })
        assert.strictEqual(navigation.response?.status, 404)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "returns an HTTP error without a body with its status, the site's URL, and Chrome's page marked",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const url = `${server.origin}/empty-403`
        const page = yield* openPage()
        const navigation = yield* Page.navigate(page, url, { maxWait })
        assert.deepStrictEqual([navigation.response?.status, navigation.url, navigation.errorPage], [403, url, true])
        // The document is Chrome's own, not anything the site sent.
        assert.include(yield* Page.content(page), "HTTP ERROR 403")
        const home = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.isFalse(home.errorPage)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "holds a navigation at its response: the body as sent, each redirect's cookies kept, and nothing rendered",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const held = yield* Page.navigateHeld(page, `${server.origin}/held-hop-1`, { maxWait, maxBodyBytes })
        assert.isTrue(Option.isSome(held))
        const response = Option.getOrThrow(held)
        assert.deepStrictEqual([response.url, response.status], [`${server.origin}/held`, 200])
        assert.include(Buffer.from(response.body).toString("utf8"), "<p id=\"marker\">Held</p>")
        assert.deepInclude(response.headers, { name: "content-type", value: "text/html; charset=utf-8" })
        const { cookies } = yield* page.send("Network.getCookies", { urls: [server.origin] })
        assert.sameMembers(cookies.map(({ name, value }) => `${name}=${value}`), ["first=1", "second=2", "held=3"])
        // A page that rendered would ask for its subresources and its favicon.
        yield* Effect.sleep("1 second")
        assert.deepStrictEqual(server.received, ["/held-hop-1", "/held-hop-2", "/held"])
        const { frameTree } = yield* page.send("Page.getFrameTree")
        assert.strictEqual(frameTree.frame.url, "about:blank")
        // The page loads as before once the navigation is done.
        const loaded = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.strictEqual(loaded.response?.status, 200)
        assert.include(yield* Page.content(page), "<p id=\"marker\">Home</p>")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the body of each document response picked, handing it to the page to load as it would have, or holding it",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const snapshot = yield* Page.observeDocument(page)
        const bodies = yield* Page.readDocumentBodies(page, {
          decide: ({ headers }) =>
            headers.some(({ name }) => name.toLowerCase() === "content-disposition")
              ? "held"
              : typeOf(headers).startsWith("text/plain")
              ? "read"
              : "unread",
          maxBodyBytes
        })
        // Read after a redirect, which goes through unread, and then loaded.
        const picked = yield* Page.navigate(page, `${server.origin}/redirect-to/${encodeURIComponent("/plain-text")}`, {
          maxWait
        })
        assert.deepStrictEqual([picked.url, picked.response?.status], [`${server.origin}/plain-text`, 200])
        const { loaderId: pickedLoader } = yield* snapshot()
        assert.strictEqual(textOf(bodies.of(pickedLoader ?? "")), "Plain words, as sent")
        assert.include(yield* Page.content(page), "Plain words, as sent</pre>")
        assert.isTrue(Option.isNone(bodies.held()))
        // Read and loaded too when it was sent compressed: the page gets the body decoded, and the
        // cookie the response set is kept, as the network layer stored it, though it is not handed back.
        yield* Page.navigate(page, `${server.origin}/gzipped/12`, { maxWait })
        assert.include(yield* Page.content(page), "aaaaaaaaaaaa</pre>")
        const { cookies } = yield* page.send("Network.getCookies", { urls: [server.origin] })
        assert.deepStrictEqual(cookies.filter(({ name }) => name === "gzipped").map(({ httpOnly }) => httpOnly), [true])
        // A page not picked loads with its body unread.
        const home = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.strictEqual(home.response?.status, 200)
        const { loaderId: homeLoader } = yield* snapshot()
        assert.isTrue(Option.isNone(bodies.of(homeLoader ?? "")))
        // Held: read, then failed, so the page keeps its document and nothing is saved.
        const error = yield* Effect.flip(Page.navigate(page, `${server.origin}/plain-attachment`, { maxWait }))
        assert.deepInclude(error, { _tag: "NavigationError", reason: "net::ERR_ABORTED", download: false })
        assert.strictEqual(textOf(bodies.held()), "Words to save")
        assert.include(yield* Page.content(page), "<p id=\"marker\">Home</p>")
        assert.lengthOf(server.received.filter((target) => target === "/plain-attachment"), 1)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "holds a response at once, with its first bytes, when they are none the caller keeps, however slow the rest",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const bodies = yield* Page.readDocumentBodies(page, {
          decide: () => "held",
          keepHeld: (_response, start) => Buffer.from(start).toString("latin1").startsWith("%PDF-"),
          maxBodyBytes
        })
        const started = Date.now()
        const error = yield* Effect.flip(Page.navigate(page, `${server.origin}/slow-bytes`, { maxWait }))
        assert.deepInclude(error, { _tag: "NavigationError", reason: "net::ERR_ABORTED", download: false })
        // Long before the rest of the body comes.
        assert.isBelow(Date.now() - started, 10_000)
        assert.strictEqual(textOf(bodies.held()), "PK\x03\x04\x00")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads a held body up to its bound, counted once the browser has undone its content encoding, and fails a longer one",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        for (const kind of ["sized", "chunked", "gzipped"]) {
          const whole = yield* Page.navigateHeld(page, `${server.origin}/${kind}/${maxBodyBytes}`, {
            maxWait,
            maxBodyBytes
          })
          assert.strictEqual(Option.getOrThrow(whole).body.length, maxBodyBytes, kind)
          const longer = yield* Effect.flip(
            Page.navigateHeld(page, `${server.origin}/${kind}/${maxBodyBytes + 1}`, { maxWait, maxBodyBytes })
          )
          assert.deepInclude(longer, {
            _tag: "BodyTooLarge",
            url: `${server.origin}/${kind}/${maxBodyBytes + 1}`,
            maxBodyBytes
          }, kind)
        }
        // Failed, not let through: the page is still on its first document, and loads the next.
        const { frameTree } = yield* page.send("Page.getFrameTree")
        assert.strictEqual(frameTree.frame.url, "about:blank")
        const home = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.strictEqual(home.response?.status, 200)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "refuses a held body by its Content-Length alone, without waiting for it",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const started = Date.now()
        // The server sends the headers and never the body.
        const held = yield* Effect.flip(
          Page.navigateHeld(page, `${server.origin}/declared-large`, { maxWait, maxBodyBytes })
        )
        assert.strictEqual(held._tag, "BodyTooLarge")
        assert.isBelow(Date.now() - started, 5_000)
        const bodies = yield* Page.readDocumentBodies(page, { decide: () => "read", maxBodyBytes })
        const error = yield* Effect.flip(Page.navigate(page, `${server.origin}/declared-large`, { maxWait }))
        assert.deepInclude(error, { _tag: "NavigationError", reason: "net::ERR_ABORTED" })
        assert.strictEqual(Option.getOrUndefined(bodies.tooLarge())?._tag, "BodyTooLarge")
        assert.isBelow(Date.now() - started, 10_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails a document response, read or held, whose body runs past the bound, keeping nothing of it and leaving the page on its document",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const bodies = yield* Page.readDocumentBodies(page, {
          decide: ({ url }) => url.endsWith("/") ? "unread" : url.includes("chunked") ? "read" : "held",
          maxBodyBytes
        })
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        for (const kind of ["chunked", "gzipped"]) {
          const error = yield* Effect.flip(
            Page.navigate(page, `${server.origin}/${kind}/${maxBodyBytes + 1}`, { maxWait })
          )
          assert.deepInclude(error, { _tag: "NavigationError", reason: "net::ERR_ABORTED" }, kind)
          assert.strictEqual(Option.getOrUndefined(bodies.tooLarge())?._tag, "BodyTooLarge", kind)
          assert.include(yield* Page.content(page), "<p id=\"marker\">Home</p>", kind)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails a command whose answer is past its own limit, and the page goes on",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/sized/${256 * 1024}`, { maxWait })
        const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
        const error = yield* Effect.flip(
          page.send("DOM.getOuterHTML", { nodeId: root.nodeId }, {
            maxBytes: Connection.MessageBytes.make(2 * Framing.checkedFrom)
          })
        )
        assert.deepInclude(error, {
          _tag: "CdpMessageTooLarge",
          method: "DOM.getOuterHTML",
          maxBytes: Connection.MessageBytes.make(2 * Framing.checkedFrom)
        })
        // The same command within its limit, and the page, go on.
        const { outerHTML } = yield* page.send("DOM.getOuterHTML", { nodeId: root.nodeId })
        assert.isAbove(outerHTML.length, 4 * Framing.checkedFrom)
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.include(yield* Page.content(page), "<p id=\"marker\">Home</p>")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails a held navigation the browser cannot load, telling whether a server read a request of it",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const refused = yield* Effect.flip(
          Page.navigateHeld(yield* openPage(), `http://127.0.0.1:${unusedPort}/`, { maxWait, maxBodyBytes })
        )
        assert.deepInclude(refused, { reason: "net::ERR_CONNECTION_REFUSED", requestSent: false })
        const redirected = yield* Effect.flip(
          Page.navigateHeld(
            yield* openPage(),
            `${server.origin}/redirect-to/${encodeURIComponent(`http://127.0.0.1:${unusedPort}/`)}`,
            { maxWait, maxBodyBytes }
          )
        )
        assert.deepInclude(redirected, { reason: "net::ERR_CONNECTION_REFUSED", requestSent: true })
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "holds a 300 as Chrome shows it, its page rather than its Location",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const held = yield* Page.navigateHeld(yield* openPage(), `${server.origin}/held-choices`, {
          maxWait,
          maxBodyBytes
        })
        const response = Option.getOrThrow(held)
        assert.deepStrictEqual([response.url, response.status], [`${server.origin}/held-choices`, 300])
        assert.include(Buffer.from(response.body).toString("utf8"), "Choices")
        yield* Effect.sleep("1 second")
        assert.deepStrictEqual(server.received, ["/held-choices"])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads a held body for as long as maxWait allows, past the connection's usual limit on a command",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const held = yield* Page.navigateHeld(yield* openPage(), `${server.origin}/held-slow-body`, {
          maxWait: "50 seconds",
          maxBodyBytes
        })
        assert.strictEqual(
          Buffer.from(Option.getOrThrow(held).body).toString("utf8"),
          "<p id=\"marker\">Slow body</p>"
        )
      }),
    { timeout: 90_000 }
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives up a held response whose body does not come in time, and leaves the page on its document",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        // Held at its headers, its body still coming when the time runs out.
        const held = yield* Page.navigateHeld(page, `${server.origin}/held-slow-body`, {
          maxWait: "1 second",
          maxBodyBytes
        })
        assert.isTrue(Option.isNone(held))
        yield* Effect.sleep("1 second")
        const { frameTree } = yield* page.send("Page.getFrameTree")
        assert.strictEqual(frameTree.frame.url, "about:blank")
        assert.deepStrictEqual(server.received, ["/held-slow-body"])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives up a held navigation whose response does not come in time, and leaves the page on its document",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const held = yield* Page.navigateHeld(page, `${server.origin}/hang`, { maxWait: "1 second", maxBodyBytes })
        assert.isTrue(Option.isNone(held))
        const { frameTree } = yield* page.send("Page.getFrameTree")
        assert.strictEqual(frameTree.frame.url, "about:blank")
      })
  )

  it.effect.skipIf(executablePath === undefined)("tells a download from a page", () =>
    Effect.gen(function*() {
      const server = yield* makeTestServer
      const error = yield* Effect.flip(Page.navigate(yield* openPage(), `${server.origin}/download`, { maxWait }))
      assert.isTrue(error._tag === "NavigationError" && error.download, String(error))
    }))

  it.effect.skipIf(executablePath === undefined)(
    "fails at once when the page crashes while loading",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page } = yield* openPageOn({ environment: crashesOnPurpose })
        const url = `${server.origin}/never-loads`
        const navigated = yield* page.listen("Page.frameNavigated")
        const navigating = yield* Effect.forkChild(Effect.flip(Page.navigate(page, url, { maxWait })))
        // The browser refuses to crash a page while a navigation is pending,
        // so the crash waits for the document to commit, however long a
        // browser just launched takes to start the request. The page then
        // goes on loading, since its image never arrives. A navigation that
        // ends without committing fails the case at once with its result.
        const committed = navigated.pipe(Stream.filter(({ frame }) => frame.url === url), Stream.runHead)
        yield* Effect.raceFirst(committed, Effect.flatMap(Fiber.join(navigating), (ended) => Effect.fail(ended)))
        // The browser answers only to refuse: the renderer dies before it can
        // answer, and the browser answers for it only once the page is alive
        // again. A refusal fails the case at once.
        const crash = Effect.andThen(page.send("Page.crash"), Effect.never)
        const [elapsed, error] = yield* Effect.timed(Effect.raceFirst(Fiber.join(navigating), crash))
        assert.strictEqual(error._tag, "PageCrashed")
        assert.isBelow(Duration.toMillis(elapsed), 5_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails at once with CdpTargetGone, its load and its quiet network waited for, when the page closes while they wait",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection, page } = yield* openPageOn()
        // The browser reported the page attached before it answered its attaching, so its channel has not ended.
        assert.deepStrictEqual(
          yield* Effect.timeoutOption(Effect.flip(page.ended("Page.open")), "200 millis"),
          Option.none()
        )
        const url = `${server.origin}/never-loads`
        const requested = yield* page.listen("Network.requestWillBeSent")
        const waitForNetwork = yield* Page.observeNetwork(page)
        // Far past what the case allows, so that a wait that runs to it fails the case.
        const navigating = yield* Effect.forkChild(
          Effect.flip(Page.navigate(page, url, { maxWait: "30 seconds", until: "load" }))
        )
        // Closed once the document, committed, has asked for its image, which never comes: only the wait for its
        // load is left, with the image's request in flight, so the network never goes quiet either. A navigation
        // that ends before then fails the case at once with its result.
        const imageAsked = requested.pipe(
          Stream.filter(({ request }) => request.url === `${server.origin}/hang`),
          Stream.runHead
        )
        yield* Effect.raceFirst(imageAsked, Effect.flatMap(Fiber.join(navigating), (ended) => Effect.fail(ended)))
        const waiting = yield* Effect.forkChild(Effect.flip(waitForNetwork("30 seconds")))
        const [elapsed, errors] = yield* Effect.timed(
          Effect.andThen(
            connection.send("Target.closeTarget", { targetId: page.targetId }),
            Effect.all([Fiber.join(navigating), Fiber.join(waiting)], { concurrency: 2 })
          )
        )
        assert.deepStrictEqual(errors, [
          new CdpTargetGone({ method: "Page.navigate" }),
          new CdpTargetGone({ method: "Page.waitForNetworkQuiet" })
        ])
        assert.isBelow(Duration.toMillis(elapsed), 5_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the content of shadow roots, open and closed, but never the browser's own",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/shadow`, { maxWait })
        const html = yield* Page.content(page)
        assert.include(html, "<template shadowrootmode=\"open\"><h2><slot name=\"title\"></slot></h2>")
        assert.include(html, "<template shadowrootmode=\"closed\"><p>Closed text</p></template>")
        // The video's controls and the input's editor are user-agent shadow
        // roots, which would add the browser's internals to every page.
        assert.notInclude(html, "<template shadowrootmode=\"user-agent\"")
        assert.match(html, /<video controls=""><\/video><input value="typed">/)
      })
  )

  it.effect.skipIf(executablePath === undefined)("follows HTTP and scripted redirects", () =>
    Effect.gen(function*() {
      const server = yield* makeTestServer
      const page = yield* openPage()
      const redirected = yield* Page.navigate(page, `${server.origin}/redirect`, { maxWait })
      assert.deepStrictEqual([redirected.url, redirected.response?.status], [`${server.origin}/`, 200])
      const scripted = yield* Page.navigate(page, `${server.origin}/script-redirect`, { maxWait })
      assert.deepStrictEqual([scripted.url, scripted.response?.status], [`${server.origin}/final`, 200])
      assert.include(yield* Page.content(page), "Final")
    }))

  it.effect.skipIf(executablePath === undefined)("fails when nothing answers", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}/`
      const error = yield* Effect.flip(Page.navigate(yield* openPage(), url, { maxWait }))
      assert.deepStrictEqual([error._tag, error._tag === "NavigationError" ? error.reason : ""], [
        "NavigationError",
        "net::ERR_CONNECTION_REFUSED"
      ])
    }))

  it.effect.skipIf(executablePath === undefined)(
    "says whether a failed navigation's request was sent or redirected",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const nowhere = `http://127.0.0.1:${unusedPort}/`
        const page = yield* openPage()
        const failures = [
          yield* Effect.flip(Page.navigate(page, nowhere, { maxWait })),
          yield* Effect.flip(
            Page.navigate(page, `${server.origin}/redirect-to/${encodeURIComponent(nowhere)}`, { maxWait })
          )
        ]
        assert.deepStrictEqual(
          failures.map((error) => error._tag === "NavigationError" ? [error.reason, error.requestSent] : error._tag),
          [["net::ERR_CONNECTION_REFUSED", false], ["net::ERR_CONNECTION_REFUSED", true]]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "says a failed navigation's request was sent when a busy browser reports it after the failure",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        // Commands that keep the browser's main thread busy, as a loaded machine
        // does, so that the failure, which comes at a higher priority, goes
        // before the report of the request the site read.
        for (let busy = 0; busy < 4; busy++) {
          yield* Effect.forkChild(Effect.forever(page.send("Browser.getHistograms")))
        }
        const failures = yield* Effect.forEach(
          [1, 2, 3],
          () => Effect.flip(Page.navigate(page, `${server.origin}/reset`, { maxWait }))
        )
        assert.deepStrictEqual(
          failures.map((error) => error._tag === "NavigationError" ? [error.reason, error.requestSent] : error._tag),
          [1, 2, 3].map(() => ["net::ERR_CONNECTION_RESET", true])
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "sends every request of a proxied BrowserContext through the proxy",
    () =>
      Effect.gen(function*() {
        const proxy = yield* makeTestServer
        const page = yield* openPage({ proxyServer: proxy.origin })
        yield* Page.navigate(page, "http://xrio.test/", { maxWait })
        assert.include(yield* Page.content(page), "Via the proxy: http://xrio.test/")
        // Loopback too, which Chrome would otherwise reach directly.
        const loopback = `http://127.0.0.1:${unusedPort}/`
        yield* Page.navigate(page, loopback, { maxWait })
        assert.include(proxy.proxied, loopback)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "captures the viewport as PNG at the page's device pixel ratio, scroll bar included",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/tall`, { maxWait })
        const { viewport } = viewportOf(yield* Page.content(page))
        const image = Buffer.from(yield* Page.screenshot(page, { format: "png" }), "base64")
        // The image is the viewport's whole device pixels, whose CSS size the
        // page reads rounded: at a ratio of 1.25, 1,172 pixels are 938 CSS pixels.
        const size = Png.size(image)
        assert.deepStrictEqual(
          [size?.width ?? 0, size?.height ?? 0].map((pixels) => Math.round(pixels / viewport.ratio)),
          [viewport.width, viewport.height]
        )
        // Frames enough for the page to have read a change, had there been one.
        yield* Effect.sleep("200 millis")
        assert.deepStrictEqual(viewportOf(yield* Page.content(page)), { viewport, changes: [] })
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "captures the whole page cut to its widest and tallest, each draw in one of the browser's two orders",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const wholePage = { maxWidth: 4_096, maxHeight: 16_384 }
        // A whole page is drawn with its scroll bar hidden, at the viewport's
        // whole width, wider than the page was laid out before where a
        // scroll bar takes room, as on Linux.
        const pages: ReadonlyArray<readonly [string, Sizes]> = [
          ["/tall", fixed(undefined, 3_000)],
          ["/very-tall", fixed(undefined, 40_000)],
          ["/very-wide", fixed(10_000, 40_000)],
          ["/twice-as-tall", twiceAsTall(0)],
          ["/twice-as-tall-and-wide", twiceAsTall(1)]
        ]
        for (const [path, sizes] of pages) {
          yield* Page.navigate(page, `${server.origin}${path}`, { maxWait })
          const { viewport } = viewportOf(yield* Page.content(page))
          // The draws the page saw by now, each in one of its two orders and
          // nothing else, as `drawsOf` says, once it has drawn two more frames.
          const drawsSoFar = Effect.gen(function*() {
            yield* twoFrames(page)
            const draws = drawsOf(viewportOf(yield* Page.content(page)).changes, viewport)
            return draws._tag === "Neither" ? assert.fail(`${path}: ${draws.why}`) : draws.draws
          })
          // Each draw is one whole page the capture asked of the browser, and
          // each whole page asked is kept with the size of its image.
          const asked: Array<Png.Size | undefined> = []
          const counted = countingWholePages(page, asked)
          const data = yield* Page.screenshot(counted, { format: "png", wholePage })
          const size = Png.sizeOfBase64(data)
          // Its height is taken to grow with the viewport's width from how it
          // was laid out, a strip below a page whose height did not grow.
          const { drawn, laidOut } = sizes(viewport)
          const drawnWidth = drawn.width
          const drawnHeight = drawn.height
          const grownHeight = Math.ceil(laidOut.height * viewport.width / viewport.clientWidth)
          const pixels = (css: number, max: number) => Math.min(Math.round(css * viewport.ratio), max)
          // A side is cut where the page is wider or taller than the cut.
          const cutWidth = Math.round(drawnWidth * viewport.ratio) > wholePage.maxWidth
          const cutHeight = Math.round(drawnHeight * viewport.ratio) > wholePage.maxHeight
          // A capture asks one whole page of a page that fits the cut. Of a
          // page that is cut, it asks a second only where the first image
          // missed the cut, and then always.
          const heldToTheCut = (wholePages: ReadonlyArray<Png.Size | undefined>) => {
            const [image] = wholePages
            const missed = image !== undefined &&
              !(keeps(image.width, wholePage.maxWidth, cutWidth) && keeps(image.height, wholePage.maxHeight, cutHeight))
            assert.strictEqual(
              wholePages.length,
              (cutWidth || cutHeight) && missed ? 2 : 1,
              `${path}: ${JSON.stringify(wholePages)}`
            )
          }
          // Each side within its range, or the cut's or a pixel short of it, as `Page.screenshot` promises.
          const expectedWidth = pixels(drawnWidth, wholePage.maxWidth)
          assert.isAtMost(size?.width ?? Infinity, expectedWidth, path)
          assert.isAtLeast(size?.width ?? 0, expectedWidth - 1, path)
          // The driver grows the height in whole device pixels, where the page
          // reads its widths in CSS pixels rounded: two pixels more, at most.
          assert.isAtMost(size?.height ?? Infinity, pixels(grownHeight + 2, wholePage.maxHeight), path)
          assert.isAtLeast(size?.height ?? 0, pixels(drawnHeight, wholePage.maxHeight) - 1, path)
          // The largest image, as one message of the browser's and one string here, is far within a string's limit.
          assert.isBelow(data.length, constants.MAX_STRING_LENGTH / 10, path)
          heldToTheCut(asked)
          assert.strictEqual(yield* drawsSoFar, asked.length, path)
          // A second whole page, for a second draw.
          const before = asked.length
          yield* Page.screenshot(counted, { format: "png", wholePage })
          heldToTheCut(asked.slice(before))
          assert.strictEqual(yield* drawsSoFar, asked.length, path)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "holds a whole page's second order exactly, the browser's two steps made by hand with a frame of the page's between them",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/tall`, { maxWait })
        const { viewport } = viewportOf(yield* Page.content(page))
        const steps = 3
        for (let step = 0; step < steps; step++) {
          yield* atOnePixelThenBack(page)
        }
        assert.deepStrictEqual(drawsOf(viewportOf(yield* Page.content(page)).changes, viewport), {
          _tag: "Drawn",
          draws: steps,
          secondOrder: steps
        })
        // The same draw, by the same two steps, at a page that hears each event.
        const { settled, since } = yield* listening(page, server.origin)
        yield* atOnePixelThenBack(page)
        const drawn = listensDrawOf(yield* since, settled)
        assert.strictEqual(drawn.order, "second", drawn.heard)
      })
  )

  it.effect(
    "tells a whole page's two orders apart by the page's frames, and refuses anything else",
    () =>
      Effect.sync(() => {
        // A viewport of 1,920 by 993 CSS pixels at a ratio of 1, 1,905 wide without its scroll bar.
        const viewport = { width: 1_920, height: 993, clientWidth: 1_905, ratio: 1 }
        const own = "resize 1920 993 1905 1"
        // The first order, a scroll bar hidden or not, with the page reading the whole width on the frames after.
        assert.deepStrictEqual(
          drawsOf(changesOf("4 resize 1920 993 1920 1", "5 1920 993 1920 1", `9 ${own}`), viewport),
          {
            _tag: "Drawn",
            draws: 2,
            secondOrder: 0
          }
        )
        // The second, a scroll bar hidden or not, and both together.
        assert.deepStrictEqual(drawsOf(changesOf("6 resize 1 1 0 1", "7 1 1 0 1", `7 ${own}`), viewport), {
          _tag: "Drawn",
          draws: 1,
          secondOrder: 1
        })
        assert.deepStrictEqual(
          drawsOf(
            changesOf("6 resize 1 1 1 1", "7 1 1 1 1", "7 resize 1920 993 1920 1", "8 1920 993 1920 1"),
            viewport
          ),
          { _tag: "Drawn", draws: 1, secondOrder: 1 }
        )
        assert.deepStrictEqual(
          drawsOf(changesOf(`3 ${own}`, "6 resize 1 1 0 1", "7 1 1 0 1", `7 ${own}`, "8 1920 993 1920 1"), viewport),
          { _tag: "Drawn", draws: 2, secondOrder: 1 }
        )
        // The second with more than one frame at one pixel, each with its read.
        assert.deepStrictEqual(
          drawsOf(changesOf("6 resize 1 1 0 1", "7 1 1 0 1", "8 1 1 0 1", "9 1 1 0 1", `9 ${own}`), viewport),
          { _tag: "Drawn", draws: 1, secondOrder: 1 }
        )
        // A run of reads at one pixel broken by a frame without one or by
        // another size, the read in the frame of the event or two on, the own
        // size's event a frame late, or without a read between.
        for (
          const refused of [
            ["6 resize 1 1 0 1", "7 1 1 0 1", "9 1 1 0 1", `9 ${own}`],
            ["6 resize 1 1 0 1", "7 1 1 0 1", "8 1920 993 1920 1", "9 1 1 0 1", `9 ${own}`],
            ["6 resize 1 1 0 1", "6 1 1 0 1", `6 ${own}`],
            ["6 resize 1 1 0 1", "8 1 1 0 1", `8 ${own}`],
            ["6 resize 1 1 0 1", "7 1 1 0 1", `8 ${own}`],
            ["6 resize 1 1 0 1", `7 ${own}`],
            ["6 resize 1 1 0 1", "7 1 1 0 1"]
          ]
        ) {
          assert.strictEqual(drawsOf(changesOf(...refused), viewport)._tag, "Neither", refused.join(";"))
        }
        // A page of `listens`, 1,920 by 993 at a ratio of 1, its visual viewport 1,905 wide, matching no query.
        const settled = {
          sizes: { width: 1_920, height: 993, ratio: 1, visualWidth: 1_905, visualHeight: 993 },
          matches: [
            "(max-width: 10px) false",
            "(orientation: portrait) false",
            "(prefers-reduced-motion: reduce) false"
          ]
        }
        assert.strictEqual(listensDrawOf(heardOwn(5, 1_920), settled).order, "first")
        assert.strictEqual(listensDrawOf([...heardOnePixel(5), ...heardOwn(6)], settled).order, "second")
        assert.strictEqual(listensDrawOf([...heardOnePixel(5, "1 1"), ...heardOwn(6, 1_920)], settled).order, "second")
        // The second with frames between, which the page logs nothing of.
        assert.strictEqual(listensDrawOf([...heardOnePixel(5), ...heardOwn(8)], settled).order, "second")
        // Events at one pixel twice, its own size first, a draw's events split over frames, a query's result as
        // before at one pixel, a visual viewport wider than that pixel, a window other than one pixel by one, its
        // own size's height or ratio otherwise in either event, an event short, one more, or a second draw.
        for (
          const refused of [
            [...heardOnePixel(5), ...heardOnePixel(6), ...heardOwn(7)],
            [...heardOwn(5), ...heardOnePixel(6)],
            [...heardOwn(5).slice(0, 2), ...heardOwn(6).slice(2)],
            [...heardOnePixel(5, "0 0", "false"), ...heardOwn(6)],
            [...heardOnePixel(5, "2 1"), ...heardOwn(6)],
            [...otherwise(heardOnePixel(5), 0, "resize 1 1 1", "resize 2 1 1"), ...heardOwn(6)],
            [...otherwise(heardOnePixel(5), 1, "resize 1 1 1", "resize 1 1 2"), ...heardOwn(6)],
            otherwise(heardOwn(5), 0, "1920 993 1 ", "1920 992 1 "),
            otherwise(heardOwn(5), 1, "1920 993 1 ", "1920 993 2 "),
            otherwise(heardOwn(5), 1, "1905 993", "1905 992"),
            heardOwn(5).slice(1),
            [...heardOwn(5), "5 change (prefers-reduced-motion: reduce) false"],
            [...heardOwn(5), ...heardOwn(9)]
          ]
        ) {
          assert.strictEqual(listensDrawOf(refused, settled).order, "neither", refused.join(";"))
        }
        // Any other size or ratio, at one pixel or its own, and a read of one pixel with no event before it.
        for (
          const refused of [
            ["6 resize 1 1 2 1", "7 1 1 2 1", `7 ${own}`],
            ["6 resize 1 1 0 2", "7 1 1 0 2", `7 ${own}`],
            ["6 resize 1920 992 1905 1"],
            ["6 resize 1920 993 1900 1"],
            ["6 resize 1920 993 1905 2"],
            ["6 1 1 0 1", `6 ${own}`]
          ]
        ) {
          assert.strictEqual(drawsOf(changesOf(...refused), viewport)._tag, "Neither", refused.join(";"))
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fires at the page, for each whole page drawn, a resize at its window and its visual viewport and a change of the queries a 1 by 1 viewport would change, in one of the browser's two orders, and nothing for a viewport",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const { settled, since } = yield* listening(page, server.origin)
        yield* Page.screenshot(page, { format: "png" })
        yield* twoFrames(page)
        assert.deepStrictEqual(yield* since, [])
        yield* Page.screenshot(page, { format: "png", wholePage: { maxWidth: 4_096, maxHeight: 16_384 } })
        yield* twoFrames(page)
        // The draw's events in one of their two orders, and nothing else, as
        // `listensDrawOf` says.
        const drawn = listensDrawOf(yield* since, settled)
        assert.include(["first", "second"], drawn.order, drawn.heard)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "answers each dialog at once, a frame's of another site too, dismissing a confirm",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const opened = yield* page.listen("Page.javascriptDialogOpening")
        const dialogs = yield* opened.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
        const navigation = yield* Page.navigate(page, `${server.origin}/dialogs`, { maxWait })
        assert.isTrue(navigation.loaded)
        const seen = yield* Fiber.join(dialogs).pipe(Effect.timeout(maxWait))
        assert.deepStrictEqual(seen.map((dialog) => dialog.type), ["confirm", "confirm"])
        // The frame's answer comes by a message, which may come after the page has loaded.
        const answered = yield* Page.content(page).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("20 millis"),
            until: (html) => /<p id="answers">[^<]*frame/.test(html)
          }),
          Effect.timeout(maxWait)
        )
        assert.include(answered, "<p id=\"answers\">page false frame false</p>")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "answers each dialog once it has waited as long as its wait gives",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        // How long the page's alert held it, as the page measured it.
        const held = (page: Page.Page) =>
          Effect.gen(function*() {
            yield* Page.navigate(page, `${server.origin}/timed-alert`, { maxWait })
            const html = yield* Page.content(page)
            return Number(/<p id="held">([^<]*)<\/p>/.exec(html)?.[1])
          })
        const waits: Array<number> = []
        const waited = yield* held(
          yield* openPage({}, { dialogWait: Effect.sync(() => (waits.push(400), 400)) })
        )
        assert.deepStrictEqual(waits, [400])
        assert.isAtLeast(waited, 390)
        // At once without a wait, which the unit test checks on a clock of its own: the page is answered.
        assert.isAtLeast(yield* held(yield* openPage()), 0)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "leaves a page that asks before it is left, as Leave answers",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const opened = yield* page.listen("Page.javascriptDialogOpening")
        const asked = yield* opened.pipe(Stream.runHead, Effect.forkScoped)
        yield* Page.navigate(page, `${server.origin}/leaving`, { maxWait })
        // The browser asks only once the page has had a person's input.
        for (const type of ["mousePressed", "mouseReleased"] as const) {
          yield* page.send("Input.dispatchMouseEvent", { type, x: 5, y: 5, button: "left", clickCount: 1 })
        }
        const navigation = yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        assert.deepStrictEqual([navigation.url, navigation.loaded], [`${server.origin}/`, true])
        assert.strictEqual(
          Option.getOrUndefined(yield* Fiber.join(asked).pipe(Effect.timeout(maxWait)))?.type,
          "beforeunload"
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds a selector's first element, and tells whether it is visible, through the DOM domain",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/visibility`, { maxWait })
        const visible = ["#shown", "#away", "#transparent", "#covered", "#visible-again", "div"]
        const hidden = ["#none", "#in-none", "#hidden", "#in-hidden", "#shown-in-hidden", "#collapsed", "#empty"]
        for (const selector of [...visible, ...hidden]) {
          assert.isTrue(yield* Page.hasSelector(page, selector), selector)
        }
        for (const selector of visible) assert.isTrue(yield* Page.isVisible(page, selector), selector)
        for (const selector of hidden) assert.isFalse(yield* Page.isVisible(page, selector), selector)
        assert.isFalse(yield* Page.hasSelector(page, "#absent"))
        assert.isFalse(yield* Page.isVisible(page, "#absent"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "measures how much of the viewport each element a selector matches is drawn over, through the DOM domain",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        yield* Page.navigate(page, `${server.origin}/drawn`, { maxWait })
        const { cssLayoutViewport: viewport } = yield* page.send("Page.getLayoutMetrics")
        const full = { width: viewport.clientWidth, height: viewport.clientHeight }
        // In document order: #top, #full, the part of #partly left of the
        // viewport cut off, and #covered under the white box; not #hidden,
        // #none, #flat, #transparent, #in-transparent, or #below, which lies
        // under the first screen.
        assert.deepStrictEqual(yield* Page.drawnSizes(page, ".mark"), [
          { width: 300, height: 120 },
          full,
          { width: 200, height: 100 },
          { width: 250, height: 90 }
        ])
        // With a minimum size, an element smaller in either dimension is left
        // out; one exactly as large is kept.
        assert.deepStrictEqual(yield* Page.drawnSizes(page, "#top, #partly, #covered", { width: 250, height: 100 }), [
          { width: 300, height: 120 }
        ])
        assert.deepStrictEqual(yield* Page.drawnSizes(page, "#top, #partly, #covered", { width: 200, height: 100 }), [
          { width: 300, height: 120 },
          { width: 200, height: 100 }
        ])
        // Measured from the viewport, wherever the page has scrolled to: a
        // page loaded at a fragment opens scrolled to it.
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        yield* Page.navigate(page, `${server.origin}/drawn#below`, { maxWait })
        assert.deepStrictEqual(yield* Page.drawnSizes(page, "#top, #full, #below"), [full, {
          width: 320,
          height: 140
        }])
        assert.deepStrictEqual(yield* Page.drawnSizes(page, "#absent"), [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails a selector the browser cannot read with InvalidSelector",
    () =>
      Effect.gen(function*() {
        const page = yield* openPage()
        const errors = [
          yield* Effect.flip(Page.hasSelector(page, "div[[")),
          yield* Effect.flip(Page.isVisible(page, "div[[")),
          yield* Effect.flip(Page.drawnSizes(page, "div[["))
        ]
        for (const error of errors) {
          assert.deepStrictEqual([error._tag, error._tag === "InvalidSelector" ? error.selector : ""], [
            "InvalidSelector",
            "div[["
          ])
        }
      })
  )
})

/** A loopback TCP listener that counts the connections made to it, and answers none of them. */
const countingListener = Effect.fn("countingListener")(function*() {
  let connections = 0
  const server = createServer((socket) => {
    connections += 1
    socket.destroy()
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.die("The listener has no port")
            : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void))
      })
  )
  return { port, connections: () => connections }
})

layer(NodeServices.layer, { excludeTestServices: true })("Page's navigations sent through a page", (it) => {
  // Google's, as the Engine's arrival has it.
  const referred = { referrer: "https://www.google.com/", referrerPolicy: "origin" } as const

  it.effect.skipIf(!xrioBrowser)(
    "sends nothing to the page a navigation is sent through, and arrives at its URL, navigated, held or read",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const listener = yield* countingListener()
        const url = `${server.origin}/`
        const through = `https://127.0.0.1:${listener.port}/goto?${new URLSearchParams({ url }).toString()}`
        const { browserContext, page } = yield* openPageOn()
        const options = { ...referred, through: { url: through, browserContext } }

        const navigation = yield* Page.navigate(page, url, { maxWait, ...options })
        assert.deepStrictEqual([navigation.url, navigation.response?.status, navigation.loaded], [url, 200, true])

        // Held with no redirect to follow, and none to be followed: the browser's own is neither.
        const held = yield* Page.navigateHeld(yield* Page.open(browserContext), url, {
          maxWait,
          maxBodyBytes,
          maxRedirects: 0,
          mayFollow: () => Effect.succeed(false),
          ...options
        })
        assert.deepStrictEqual(
          [Option.getOrUndefined(held)?.url, Option.getOrUndefined(held)?.status],
          [url, 200]
        )

        // Read beside a judge that would refuse every redirect it is asked of.
        const read = yield* Page.open(browserContext)
        const bodies = yield* Page.readDocumentBodies(read, {
          decide: () => "unread",
          maxBodyBytes,
          through: { from: through, to: url },
          mayFollow: () => Effect.succeed(false)
        })
        const readNavigation = yield* Page.navigate(read, url, { maxWait, ...options })
        assert.deepStrictEqual([readNavigation.url, readNavigation.loaded, bodies.stopped()], [
          url,
          true,
          Option.none()
        ])

        // The same to a URL with a fragment, which the browser's redirect writes whole: it meets the URL as
        // written, and is never asked of.
        const withFragment = `${url}#section`
        const fragmentThrough = `https://127.0.0.1:${listener.port}/goto?${
          new URLSearchParams({ url: withFragment }).toString()
        }`
        const readFragment = yield* Page.open(browserContext)
        const fragmentBodies = yield* Page.readDocumentBodies(readFragment, {
          decide: () => "unread",
          maxBodyBytes,
          through: { from: fragmentThrough, to: withFragment },
          mayFollow: () => Effect.succeed(false)
        })
        const fragmentNavigation = yield* Page.navigate(readFragment, withFragment, {
          maxWait,
          ...referred,
          through: { url: fragmentThrough, browserContext }
        })
        assert.deepStrictEqual([fragmentNavigation.loaded, fragmentBodies.stopped()], [true, Option.none()])

        assert.strictEqual(listener.connections(), 0)
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!xrioBrowser)(
    "tells no request sent for a navigation sent through a page whose URL refuses its connection",
    () =>
      Effect.gen(function*() {
        const url = `http://127.0.0.1:${unusedPort}/`
        const { browserContext, page } = yield* openPageOn()
        const error = yield* Effect.flip(Page.navigate(page, url, {
          maxWait,
          ...referred,
          through: { url: `https://www.google.com/goto?${new URLSearchParams({ url }).toString()}`, browserContext }
        }))
        assert.deepInclude(error, {
          _tag: "NavigationError",
          url,
          reason: "net::ERR_CONNECTION_REFUSED",
          requestSent: false
        })
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!xrioBrowser)(
    "fails a navigation sent through a page with CdpTargetGone when the page closes while it waits",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { browserContext, connection, page } = yield* openPageOn()
        const url = `${server.origin}/hang`
        const requested = yield* page.listen("Network.requestWillBeSent")
        const navigating = yield* Effect.forkChild(Effect.flip(Page.navigate(page, url, {
          maxWait: "30 seconds",
          ...referred,
          through: { url: `https://www.google.com/goto?${new URLSearchParams({ url }).toString()}`, browserContext }
        })))
        // Closed once its request, which never gets an answer, is on its way.
        yield* requested.pipe(Stream.filter(({ request }) => request.url === url), Stream.runHead)
        yield* connection.send("Target.closeTarget", { targetId: page.targetId })
        assert.deepStrictEqual(yield* Fiber.join(navigating), new CdpTargetGone({ method: "Page.navigate" }))
      }).pipe(Effect.scoped)
  )
})

/**
 * Whether an image's side keeps a whole page's cut `max`: on a side the page
 * is cut on, it is the cut's or a pixel short of it; on any other, within it.
 */
const keeps = (side: number, max: number, cut: boolean) => cut ? side === max || side === max - 1 : side <= max

/**
 * `page`, with each whole page asked of the browser through it added to
 * `asked`, in the order asked, and given the size of its image once it comes:
 * a capture beyond the viewport, as a viewport's capture is not. One whose
 * image never comes stays undefined.
 */
const countingWholePages = (page: Page.Page, asked: Array<Png.Size | undefined>): Page.Page => ({
  ...page,
  send: <M extends Connection.CommandName>(method: M, ...args: Connection.CommandArgs<M>) => {
    const [params] = args
    const sent = page.send(method, ...args)
    if (
      method !== "Page.captureScreenshot" || typeof params !== "object" || params === null ||
      !("captureBeyondViewport" in params) || !params.captureBeyondViewport
    ) {
      return sent
    }
    const index = asked.push(undefined) - 1
    return Effect.tap(sent, (result) =>
      Effect.sync(() => {
        const answer: unknown = result
        if (typeof answer === "object" && answer !== null && "data" in answer && typeof answer.data === "string") {
          asked[index] = Png.sizeOfBase64(answer.data)
        }
      }))
  }
})

/** What a page of `tall` or `measured` read of its viewport, in CSS pixels: its size, its width without a scroll bar, and its device pixel ratio. */
interface Read {
  readonly width: number
  readonly height: number
  readonly clientWidth: number
  readonly ratio: number
}

/** A change a page of `tall` or `measured` wrote, as it wrote it, and what it read then. */
interface Change {
  readonly line: string
  /** How many frames the page had run when it came. */
  readonly frame: number
  /** Whether a `resize` event brought it, and not a frame. */
  readonly resize: boolean
  readonly read: Read
}
/** A page's size in CSS pixels as laid out and as drawn, from what it read of its viewport. */
type Sizes = (read: Read) => { readonly laidOut: Png.Size; readonly drawn: Png.Size }
/** A page of a fixed height, `width` wide or else the viewport's. */
const fixed = (width: number | undefined, height: number): Sizes => (read) => ({
  laidOut: { width: width ?? read.clientWidth, height },
  drawn: { width: width ?? read.width, height }
})
// A block twice as tall as it is wide, below a line of `line` CSS pixels as wide as the whole viewport.
const twiceAsTall = (line: number): Sizes => (read) => ({
  laidOut: { width: line === 0 ? read.clientWidth : read.width, height: line + 2 * read.clientWidth },
  drawn: { width: read.width, height: line + 2 * read.width }
})

/** A `Read` from its four sizes as a page of `tall` or `measured` writes them. */
const readOf = (sizes: ReadonlyArray<string>): Read => {
  const [width = 0, height = 0, clientWidth = 0, ratio = 0] = sizes.map(Number)
  return { width, height, clientWidth, ratio }
}

/** What a page of `tall` or `measured` in the test server wrote of its viewport as it loaded, and of each change it read after. */
const viewportOf = (html: string): { readonly viewport: Read; readonly changes: ReadonlyArray<Change> } => {
  const changes = (/<p id="resized">([^<]*)<\/p>/.exec(html)?.[1] ?? "").split(";").filter((line) => line !== "").map(
    (line) => {
      const [frame = "", ...rest] = line.split(" ")
      const resize = rest[0] === "resize"
      return { line, frame: Number(frame), resize, read: readOf(resize ? rest.slice(1) : rest) }
    }
  )
  return { viewport: readOf((/<p id="viewport">([^<]*)<\/p>/.exec(html)?.[1] ?? "").split(" ")), changes }
}

/**
 * The two steps the browser takes to draw a whole page, a view of one pixel
 * by one and then the page's own, sent by hand with a frame of the page's
 * between them, as on a loaded machine: the second is sent once the page has
 * drawn its first frame at one pixel, which a promise in the page's isolated
 * world, made before the first step, waits for. Sent on the first's answer
 * alone, the second now and then reaches the page before that frame. The
 * page may draw more frames at one pixel before the second step reaches it,
 * as `drawsOf` allows. Ends once the page has drawn two more frames, the
 * `resize` at its own size coming with the first.
 */
const atOnePixelThenBack = Effect.fn("atOnePixelThenBack")(function*(page: Page.Page) {
  const world = yield* IsolatedWorld.make(page)
  yield* world.evaluate(
    "globalThis.atOnePixel = new Promise((done) => { const frame = () => innerWidth === 1 ? done() : requestAnimationFrame(frame); requestAnimationFrame(frame) }), 0"
  )
  // A device scale factor of 0 overrides none: the page keeps its own ratio, as in the browser's own step.
  yield* page.send("Emulation.setDeviceMetricsOverride", { width: 1, height: 1, deviceScaleFactor: 0, mobile: false })
  yield* world.evaluate("globalThis.atOnePixel")
  yield* page.send("Emulation.clearDeviceMetricsOverride", {})
  yield* twoFrames(page)
})

/**
 * Once the page has drawn two more frames, waited on in its isolated world,
 * which sends the page no event: what a draw fires at the page comes with
 * its next frame, after the command that drew it has answered; the second
 * frame is margin.
 */
const twoFrames = Effect.fn("twoFrames")(function*(page: Page.Page) {
  const world = yield* IsolatedWorld.make(page)
  yield* world.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))")
})

/** What a page of `listens` reads of its viewport, in CSS pixels: its window's size and ratio, and its visual viewport's size. */
interface ListensSizes {
  readonly width: number
  readonly height: number
  readonly ratio: number
  readonly visualWidth: number
  readonly visualHeight: number
}

/** `ListensSizes` from the five numbers a page of `listens` writes, each that is missing not a number. */
const listensSizesOf = (text: string): ListensSizes => {
  const [
    width = Number.NaN,
    height = Number.NaN,
    ratio = Number.NaN,
    visualWidth = Number.NaN,
    visualHeight = Number.NaN
  ] = text.split(" ").map(Number)
  return { width, height, ratio, visualWidth, visualHeight }
}

/** What a page of `listens` read once settled: its sizes, and each query with what it matched. */
interface Settled {
  readonly sizes: ListensSizes
  readonly matches: ReadonlyArray<string>
}

/**
 * Opens the test server's `/listens` at `origin` in `page`, waits until it has
 * settled, and gives what it read then, with an effect that reads the events
 * it heard since.
 */
const listening = Effect.fn("listening")(function*(page: Page.Page, origin: string) {
  yield* Page.navigate(page, `${origin}/listens`, { maxWait })
  const read = (id: string) =>
    Effect.map(
      Page.content(page),
      (html) => (new RegExp(`<p id="${id}">([^<]*)</p>`).exec(html)?.[1] ?? "").split(";").filter((part) => part !== "")
    )
  // What the page heard as it loaded: where a scroll bar takes room, as
  // on Linux, a resize of its visual viewport, which the scroll bar
  // narrows, by the time two frames have run.
  let written: ReadonlyArray<string> = []
  while (written.length === 0) {
    yield* Effect.sleep("50 millis")
    written = yield* read("settled")
  }
  const [sizes = "", ...matches] = written
  // The page's three queries, each with its result, so that the check of
  // their events has something to check.
  assert.deepStrictEqual(matches.map((query) => query.replace(/ (true|false)$/, "")), [
    "(max-width: 10px)",
    "(orientation: portrait)",
    "(prefers-reduced-motion: reduce)"
  ])
  const loaded = (yield* read("heard")).length
  const settled: Settled = { sizes: listensSizesOf(sizes), matches }
  return { settled, since: Effect.map(read("heard"), (events) => events.slice(loaded)) }
})

/**
 * Whether `heard`, what a page of `listens` heard in one frame, is a draw's
 * events: a `resize` at its window and one at its `visualViewport`, each
 * reading sizes that `sizesFit`, and exactly `changes`, each a query and
 * what it then matched, in any order.
 */
const isListensDraw = (
  heard: ReadonlyArray<string>,
  sizesFit: (sizes: ListensSizes) => boolean,
  changes: ReadonlyArray<string>
) => {
  const resizes = heard.filter((event) => event.includes("resize "))
  const read = resizes.map((event) => event.replace(/^[^\d]+/, ""))
  return heard.length === resizes.length + changes.length &&
    resizes.map((event) => event.replace(/ [\d. ]+$/, "")).toSorted().join(";") === "resize;visualViewport resize" &&
    read.every((sizes) => sizesFit(listensSizesOf(sizes))) &&
    heard.filter((event) => event.startsWith("change ")).map((event) => event.replace(/^change /, "")).toSorted()
        .join(";") === changes.toSorted().join(";")
}

/**
 * Which of the two orders `Page.screenshot` gives `events`, what a page of
 * `listens` that read `settled` once settled heard of one whole-page draw,
 * came in, or `neither`, with the events as one line for a failure's
 * message. In the first, in one of its frames: a `resize` at its window and
 * one at its `visualViewport`, each reading the window's sizes and ratio as
 * before, and the visual viewport's height as before and its width as before
 * or as the window's, the scroll bar hidden as the browser draws; and a
 * `change` of each query whose result differs at one pixel by one, its
 * result as before. In the second, a frame or more of the page's run between
 * the browser's two steps: those same events come in a later frame than
 * events in which the two `resize` events read the window one pixel by one
 * at the same ratio, the visual viewport each side between none and that
 * pixel, and each such `change` gives the query's result at that size, which
 * matches both. The page logs no read of a frame, so the frames between the
 * two are not seen. The order of the events within a frame is the browser's,
 * and is not held.
 */
const listensDrawOf = (
  events: ReadonlyArray<string>,
  settled: Settled
): { readonly order: "first" | "second" | "neither"; readonly heard: string } => {
  const line = events.join(";")
  const { width, height, ratio, visualWidth, visualHeight } = settled.sizes
  // The queries a viewport of one pixel by one changes; the one of reduced motion changes with no size.
  const changing = settled.matches.filter((query) => !query.startsWith("(prefers-reduced-motion"))
  const frames: Array<{ readonly frame: number; readonly heard: Array<string> }> = []
  for (const event of events) {
    const [frame = "", ...rest] = event.split(" ")
    const last = frames.at(-1)
    if (last?.frame === Number(frame)) last.heard.push(rest.join(" "))
    else frames.push({ frame: Number(frame), heard: [rest.join(" ")] })
  }
  const own = (heard: ReadonlyArray<string>) =>
    isListensDraw(
      heard,
      (read) =>
        read.width === width && read.height === height && read.ratio === ratio && read.visualHeight === visualHeight &&
        (read.visualWidth === visualWidth || read.visualWidth === width),
      changing
    )
  const onePixel = (heard: ReadonlyArray<string>) =>
    isListensDraw(
      heard,
      (read) =>
        read.width === 1 && read.height === 1 && read.ratio === ratio && read.visualWidth >= 0 &&
        read.visualWidth <= 1 && read.visualHeight >= 0 && read.visualHeight <= 1,
      changing.map((query) => query.replace(/ (true|false)$/, " true"))
    )
  const [first, second, ...more] = frames
  if (first !== undefined && second === undefined && own(first.heard)) return { order: "first", heard: line }
  if (
    first !== undefined && second !== undefined && more.length === 0 && onePixel(first.heard) && own(second.heard) &&
    second.frame > first.frame
  ) {
    return { order: "second", heard: line }
  }
  return { order: "neither", heard: line }
}

/** `heard` with its event at `index` changed from `from` to `to`, for `listensDrawOf`'s own case. */
const otherwise = (heard: ReadonlyArray<string>, index: number, from: string, to: string) =>
  heard.map((event, at) => at === index ? event.replace(from, to) : event)

/** What a page of `listens`, as `listensDrawOf`'s own case has it, hears in `frame` of a draw at its own size. */
const heardOwn = (frame: number, visualWidth = 1_905) => [
  `${frame} resize 1920 993 1 ${visualWidth} 993`,
  `${frame} visualViewport resize 1920 993 1 ${visualWidth} 993`,
  `${frame} change (max-width: 10px) false`,
  `${frame} change (orientation: portrait) false`
]
/** What the same page hears in `frame` of a draw at one pixel by one. */
const heardOnePixel = (frame: number, visual = "0 0", matched = "true") => [
  `${frame} resize 1 1 1 ${visual}`,
  `${frame} visualViewport resize 1 1 1 ${visual}`,
  `${frame} change (max-width: 10px) ${matched}`,
  `${frame} change (orientation: portrait) ${matched}`
]

/** The changes of `lines`, as a page of `tall` or `measured` writes them, for `drawsOf`'s own case. */
const changesOf = (...lines: ReadonlyArray<string>) => viewportOf(`<p id="resized">${lines.join(";")}</p>`).changes

/**
 * How many whole-page draws `changes`, what a page of `tall` or `measured`
 * with `viewport` wrote after it loaded, hold, and how many of them came in
 * the second of the two orders `Page.screenshot` gives, as `Drawn`; or, as
 * `Neither`, with in `why` the changes as one line for a failure's message,
 * naming the first that fits neither order. The browser draws a whole page
 * in two steps, a view of one pixel by one and then the page's own. In the
 * first order, both reach the page before its next frame: one `resize`, in
 * which the page reads its viewport and ratio as before. In the second, a
 * frame or more of the page's run between them: a `resize` in which it reads
 * one pixel by one; that size read in each of the page's frames until the
 * next step, a run with no other size in it; then a `resize` in which it
 * reads them as before, before the next frame's read. At its own size, the
 * page's width without a scroll bar reads as before or as the whole viewport's,
 * since the browser hides the scroll bar as it draws, and at one pixel by one
 * likewise, as that pixel less the scroll bar's width or as the whole pixel.
 * A read at its own size on a frame between draws is no draw.
 */
const drawsOf = (
  changes: ReadonlyArray<Change>,
  viewport: Read
):
  | { readonly _tag: "Drawn"; readonly draws: number; readonly secondOrder: number }
  | { readonly _tag: "Neither"; readonly why: string } =>
{
  const own = ({ read }: Change) =>
    read.width === viewport.width && read.height === viewport.height && read.ratio === viewport.ratio &&
    (read.clientWidth === viewport.clientWidth || read.clientWidth === viewport.width)
  const onePixel = ({ read }: Change) =>
    read.width === 1 && read.height === 1 && read.ratio === viewport.ratio &&
    // That pixel less the scroll bar's width where the scroll bar shows, as
    // when the two steps are sent by hand; the whole pixel where the browser
    // has hidden it, as it does as it draws.
    (read.clientWidth === Math.max(0, 1 - (viewport.width - viewport.clientWidth)) || read.clientWidth === 1)
  // The end of the run of reads at one pixel that starts after `start`, one
  // in each frame after the one before, from the frame after `start`'s.
  const runFrom = (start: number) => {
    let end = start + 1
    for (let read = changes[end]; read?.resize === false && onePixel(read); read = changes[end]) {
      if (read.frame !== (changes[end - 1]?.frame ?? Number.NaN) + 1) break
      end += 1
    }
    return end
  }
  let draws = 0
  let secondOrder = 0
  let index = 0
  while (index < changes.length) {
    const change = changes[index]
    const end = change?.resize === true && onePixel(change) ? runFrom(index) : index
    const back = changes[end]
    if (change !== undefined && own(change)) {
      draws += change.resize ? 1 : 0
      index += 1
    } else if (
      end > index + 1 && back?.resize === true && own(back) && back.frame === changes[end - 1]?.frame
    ) {
      draws += 1
      secondOrder += 1
      index = end + 1
    } else {
      return {
        _tag: "Neither",
        why: `change ${index + 1} of ${changes.length} fits neither order: ${changes.map(({ line }) => line).join(";")}`
      }
    }
  }
  return { _tag: "Drawn", draws, secondOrder }
}

/**
 * `page`, but with the methods of the commands it sends recorded in `sent`,
 * and the browser's ask to stream a body refused before it is sent when
 * `refuseStream`, as the browser refuses one for a request its renderer does
 * not know.
 */
const recording = (page: Page.Page, refuseStream = false) => {
  const sent: Array<string> = []
  const send: Page.Page["send"] = (method, ...args) => {
    sent.push(method)
    return refuseStream && method === "Network.streamResourceContent"
      ? Effect.fail(
        new CdpProtocolError({ method, code: -32602, message: "Request with the provided ID does not exists" })
      )
      : page.send(method, ...args)
  }
  return { page: { ...page, send }, sent }
}

/** A small page of the test server's, as its body reads, by the marker it shows. */
const smallPage = (marker: string) =>
  `<!DOCTYPE html><html><head><title>Test</title></head><body><p id="marker">${marker}</p></body></html>`

/** A streamed document's tag and, when it loaded, its body as text, whichever way it was read. */
const loadedTextOf = (document: Page.StreamedDocument) =>
  document._tag === "Loaded"
    ? [
      "Loaded",
      document.body._tag === "Served" ? Buffer.from(document.body.bytes).toString("utf8") : document.body.text
    ]
    : [document._tag]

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
    ? ["Unread", document.url, document.error._tag]
    : ["Failed", document.url, document.reason]

layer(NodeServices.layer, { excludeTestServices: true })("Page.streamDocument", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "reads a body that comes in chunks over half a second whole, as the stream carries it, gzipped or not, after a redirect",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        for (const path of ["/streamed-slowly", "/streamed-slowly-gzipped"]) {
          const opened = yield* openPage()
          const { page, sent } = recording(opened)
          // On the site first, so that the page's renderer knows the request when it is sent.
          yield* Page.navigate(page, `${server.origin}/`, { maxWait })
          const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
          yield* Page.navigate(page, `${server.origin}/redirect-to/${encodeURIComponent(path)}`, { maxWait })
          assert.deepStrictEqual(streamedOf(yield* streamed), [
            "Loaded",
            `${server.origin}${path}`,
            200,
            "Served",
            streamedParts.join("")
          ], path)
          // The stream carried it all: nothing was read at the load's end.
          assert.notInclude(sent, "Network.getResponseBody", path)
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads a body the stream carried none of whole at the load's end, as the text the browser decoded it to",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { page, sent } = recording(yield* openPage(), true)
        const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
        yield* Page.navigate(page, `${server.origin}/streamed-latin`, { maxWait })
        assert.deepStrictEqual(streamedOf(yield* streamed), [
          "Loaded",
          `${server.origin}/streamed-latin`,
          200,
          "Decoded",
          "<!DOCTYPE html><title>Latin</title><p>Caf\u00e9</p>"
        ])
        assert.include(sent, "Network.getResponseBody")
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the body of a small page whole from a new page, and from another site, the page having moved to another renderer",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        // 127.0.0.1 and localhost are two sites, so the second navigation goes to another renderer.
        const otherSite = server.origin.replace("127.0.0.1", "localhost")
        const page = yield* openPage()
        // Which way the other site's body comes depends on timing: by the stream when the ask reaches the new
        // renderer after it knows the request, otherwise whole at the load's end. The next case forces the second.
        // Each site's page has a body of its own, so that the first's carried over to the second would not pass.
        for (
          const { url, marker } of [
            { url: `${server.origin}/`, marker: "Home" },
            { url: `${otherSite}/elsewhere`, marker: "Elsewhere" }
          ]
        ) {
          const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
          yield* Page.navigate(page, url, { maxWait })
          assert.deepStrictEqual(loadedTextOf(yield* streamed), ["Loaded", smallPage(marker)], url)
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the body of a page that moved to another renderer whole at the load's end when its stream cannot be had",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const otherSite = server.origin.replace("127.0.0.1", "localhost")
        const { page, sent } = recording(yield* openPage(), true)
        yield* Page.navigate(page, `${server.origin}/`, { maxWait })
        const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
        yield* Page.navigate(page, `${otherSite}/elsewhere`, { maxWait })
        assert.deepStrictEqual(loadedTextOf(yield* streamed), ["Loaded", smallPage("Elsewhere")])
        assert.include(sent, "Network.streamResourceContent")
        assert.include(sent, "Network.getResponseBody")
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(executablePath === undefined)(
    "gives a load that failed with the browser's network error",
    () =>
      Effect.gen(function*() {
        const page = yield* openPage()
        const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
        const url = `http://127.0.0.1:${unusedPort}/`
        yield* Effect.flip(Page.navigate(page, url, { maxWait }))
        assert.deepStrictEqual(streamedOf(yield* streamed), ["Failed", url, "net::ERR_CONNECTION_REFUSED"])
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(executablePath === undefined)(
    "takes the page's own document, not a frame's whose load ended first",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage()
        const streamed = yield* Page.streamDocument(page, { maxBodyBytes })
        yield* Page.navigate(page, `${server.origin}/streamed-framed`, { maxWait })
        const document = yield* streamed
        assert.strictEqual(document._tag, "Loaded")
        if (document._tag !== "Loaded") return
        assert.strictEqual(document.url, `${server.origin}/streamed-framed`)
        const text = document.body._tag === "Served"
          ? Buffer.from(document.body.bytes).toString("utf8")
          : document.body.text
        assert.strictEqual(
          text,
          "<!DOCTYPE html><title>Framed</title><iframe src=\"/streamed-frame\"></iframe><p>After the frame</p>"
        )
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(executablePath === undefined)(
    "leaves the navigation as it is: the same requests, the same response and the same page as without it",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const load = (streaming: boolean) =>
          Effect.gen(function*() {
            const page = yield* openPage()
            const before = server.received.length
            const streamed = streaming ? yield* Page.streamDocument(page, { maxBodyBytes }) : undefined
            const navigation = yield* Page.navigate(page, `${server.origin}/held`, { maxWait })
            if (streamed !== undefined) assert.strictEqual((yield* streamed)._tag, "Loaded")
            return {
              navigation: [navigation.url, navigation.response?.status, navigation.loaded, navigation.networkQuiet],
              html: yield* Page.content(page),
              received: server.received.slice(before).toSorted()
            }
          }).pipe(Effect.scoped)
        const plain = yield* load(false)
        assert.deepStrictEqual(yield* load(true), plain)
      })
  )
})
