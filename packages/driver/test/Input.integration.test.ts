// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Input from "../src/Input.ts"
import * as Page from "../src/Page.ts"
import { makeTestServer } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** Launches a browser and opens a page in a new BrowserContext. */
const openPage = Effect.gen(function*() {
  const { connection } = yield* Browser.launch({
    executablePath: executablePath ?? "",
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env)
  })
  return yield* Page.open(yield* BrowserContext.make(connection))
})

const maxWait = "10 seconds"

/** Opens the input page, loaded, with what reads its document. */
const inputPage = Effect.gen(function*() {
  const server = yield* makeTestServer
  const page = yield* openPage
  const snapshot = yield* Page.observeDocument(page)
  yield* Page.navigate(page, `${server.origin}/input`, { maxWait })
  return { server, page, snapshot }
})

/**
 * The lines the input page has logged, one per event: its type, its
 * target's id, whether it is trusted, its key, code and key code, and its
 * target's value. Each was logged as the page handled its event, before the
 * browser answered the command that sent it.
 */
const logged = (page: Page.Page) =>
  Page.content(page).pipe(
    Effect.map((html) => {
      const log = /<pre id="log"[^>]*>([^<]*)<\/pre>/.exec(html)?.[1] ?? ""
      return log.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").split("\n").filter(
        (line) => line !== ""
      )
    })
  )

/** The page's scroll position, as the browser has laid it out. */
const scrolledTo = (page: Page.Page) =>
  page.send("Page.getLayoutMetrics").pipe(
    Effect.map(({ cssVisualViewport: { pageX, pageY } }) => ({ x: pageX, y: pageY }))
  )

/** The document once no navigation the page asked for is still on its way, within `maxWait`. */
const settled = (snapshot: Page.CurrentDocument) =>
  Effect.gen(function*() {
    while (true) {
      const current = yield* snapshot()
      if (!current.navigating) return current
      yield* Effect.sleep("20 millis")
    }
  }).pipe(Effect.timeout(maxWait))

/**
 * The document the page arrives at: the first the snapshot reads loaded,
 * with no navigation under way, within `maxWait`.
 */
const arrival = (snapshot: Page.CurrentDocument) =>
  Effect.gen(function*() {
    while (true) {
      const current = yield* snapshot()
      if (!current.navigating && current.loaded) return current
      yield* Effect.sleep("20 millis")
    }
  }).pipe(Effect.timeout(maxWait))

layer(NodeServices.layer, { excludeTestServices: true })("Input", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "clicks an element with trusted input, scrolled into view first when it is not",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(page, { selector: "#button" })
        assert.deepStrictEqual((yield* logged(page)).map((line) => line.split(" ").slice(0, 3).join(" ")), [
          "mousedown button true",
          "mouseup button true",
          "click button true"
        ])
        assert.strictEqual((yield* scrolledTo(page)).y, 0)
        yield* Input.click(page, { selector: "#far" })
        assert.include(yield* logged(page), "click far true    ")
        assert.isAbove((yield* scrolledTo(page)).y, 2_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "fails for an element that is not there or has no box, a frame it cannot reach, and a selector the browser cannot read",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        const cases: ReadonlyArray<readonly [Input.ElementSelector, string]> = [
          [{ selector: "#absent" }, "ElementUnavailable: No element matches #absent"],
          [{ selector: "#undisplayed" }, "ElementUnavailable: The element #undisplayed has no box: it is not rendered"],
          [
            { selector: "#absent", frame: "#frame" },
            "ElementUnavailable: No element matches #absent in the frame #frame"
          ],
          [{ selector: "#inner", frame: "#absent" }, "ElementUnavailable: No frame matches #absent"],
          [{ selector: "#inner", frame: "#button" }, "ElementUnavailable: The element #button is no frame"],
          [
            { selector: "#inner", frame: "#other" },
            "ElementUnavailable: The frame #other runs in a process of its own, as a frame of another site or a sandboxed one does, which input does not reach"
          ],
          // A frame of the page's own site, sandboxed without allow-same-origin, has a process of its own too.
          [
            { selector: "#inner", frame: "#sandboxed" },
            "ElementUnavailable: The frame #sandboxed runs in a process of its own, as a frame of another site or a sandboxed one does, which input does not reach"
          ],
          [{ selector: "div[[" }, "InvalidSelector: div[["],
          [{ selector: "#inner", frame: "iframe[[" }, "InvalidSelector: iframe[["]
        ]
        for (const [element, expected] of cases) {
          const error = yield* Effect.flip(Input.click(page, element))
          const detail = error._tag === "ElementUnavailable"
            ? error.message
            : error._tag === "InvalidSelector"
            ? error.selector
            : String(error)
          assert.strictEqual(`${error._tag}: ${detail}`, expected)
        }
        // Nothing was clicked.
        assert.deepStrictEqual(yield* logged(page), [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "refuses a selector the browser cannot read on the blank page, before anything is asked for",
    () =>
      Effect.gen(function*() {
        const page = yield* openPage
        yield* Input.checkSelectors(page, { selector: "#field", frame: "#frame" })
        for (
          const [element, selector] of [[{ selector: "p[[" }, "p[["], [{ selector: "p", frame: "[" }, "["]] as const
        ) {
          const error = yield* Effect.flip(Input.checkSelectors(page, element))
          assert.deepStrictEqual([error._tag, error._tag === "InvalidSelector" ? error.selector : ""], [
            "InvalidSelector",
            selector
          ])
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "types each character as a trusted key press on the US layout, Shift included, and commits the others as text",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(page, { selector: "#field" })
        yield* Input.typeText(page, "Ab 1!é")
        const lines = (yield* logged(page)).filter((line) => !line.startsWith("mouse") && !line.startsWith("click"))
        for (const line of lines) assert.match(line, /^\w+ field true /, line)
        // Each line ends with the field's value as the event found it.
        assert.deepStrictEqual(lines.filter((line) => line.startsWith("keydown ")), [
          "keydown field true Shift ShiftLeft 16 ",
          "keydown field true A KeyA 65 ",
          "keydown field true b KeyB 66 A",
          "keydown field true   Space 32 Ab",
          "keydown field true 1 Digit1 49 Ab ",
          "keydown field true Shift ShiftLeft 16 Ab 1",
          "keydown field true ! Digit1 49 Ab 1"
        ])
        // Each key that types reaches the field, and the character with no key is committed with no key's events.
        const inputs = lines.filter((line) => line.startsWith("input ")).map((line) =>
          line.slice("input field true    ".length)
        )
        assert.deepStrictEqual(inputs, ["A", "Ab", "Ab ", "Ab 1", "Ab 1!", "Ab 1!é"])
        assert.strictEqual(lines.at(-1), "input field true    Ab 1!é")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presses Tab for a tab, which moves the focus, and one Enter for each line break, whichever its form",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(page, { selector: "#field" })
        // The field's next element that takes the focus is the link.
        yield* Input.typeText(page, "a\tb")
        const keyDowns = (yield* logged(page)).filter((line) => line.startsWith("keydown "))
        assert.deepStrictEqual(keyDowns, [
          "keydown field true a KeyA 65 ",
          "keydown field true Tab Tab 9 a",
          "keydown link true b KeyB 66 "
        ])
        yield* Input.click(page, { selector: "#field" })
        yield* Input.typeText(page, "\r\n\n\r")
        const enters = (yield* logged(page)).filter((line) => line.startsWith("keydown field true Enter"))
        assert.strictEqual(enters.length, 3)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presses Enter for a line break, which submits a form, and the document snapshot follows the navigation it starts",
    () =>
      Effect.gen(function*() {
        const { server, page, snapshot } = yield* inputPage
        const before = yield* snapshot()
        yield* Input.click(page, { selector: "#search" })
        yield* Input.typeText(page, "rivers\n")
        // The submission starts in a task of its own, so the page may not have committed yet; it is on its way.
        const after = yield* snapshot()
        assert.isTrue(after.navigating || after.loaderId !== before.loaderId)
        const arrived = yield* arrival(snapshot)
        assert.deepStrictEqual([arrived.url, arrived.response?.status], [`${server.origin}/input-next?q=rivers`, 200])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "tells, once a click's navigation commits or stops, whether the page went on to another document",
    () =>
      Effect.gen(function*() {
        const { server, page, snapshot } = yield* inputPage
        const before = yield* snapshot()
        // A 204, and a response sent as a file to download, each ask for another document and stop without one. A
        // read can reach the page before the navigation reaches the browser, as for a link below, so each is waited
        // for until it stops.
        for (const selector of ["#no-content", "#attachment"]) {
          yield* Input.click(page, { selector })
          const after = yield* settled(snapshot)
          assert.strictEqual(after.loaderId, before.loaderId, selector)
        }
        // A link that downloads asks for no document, and an anchor stays within the document.
        for (const selector of ["#download", "#anchor"]) {
          yield* Input.click(page, { selector })
          const after = yield* snapshot()
          assert.deepStrictEqual([after.loaderId, after.navigating], [before.loaderId, false], selector)
        }
        // A link in a frame takes the frame, not the page.
        yield* Input.click(page, { selector: "#inner-link", frame: "#frame" })
        const afterFrame = yield* snapshot()
        assert.deepStrictEqual([afterFrame.loaderId, afterFrame.navigating], [before.loaderId, false])
        // A link's navigation is asked for before the click is answered. The browser holds a read until it commits
        // once the navigation has reached it, but a read can reach the page first, which then is on its way.
        yield* Input.click(page, { selector: "#link" })
        const clicked = yield* snapshot()
        assert.isTrue(clicked.navigating || clicked.loaderId !== before.loaderId)
        const after = yield* arrival(snapshot)
        assert.notStrictEqual(after.loaderId, before.loaderId)
        assert.deepStrictEqual([after.url, after.navigating], [`${server.origin}/input-next`, false])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "follows a navigation back in history that a click starts, to a page the back-forward cache brings back",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        const snapshot = yield* Page.observeDocument(page)
        yield* Page.navigate(page, `${server.origin}/input-next`, { maxWait })
        yield* Page.navigate(page, `${server.origin}/input`, { maxWait })
        const before = yield* snapshot()
        yield* Input.click(page, { selector: "#back" })
        // The browser begins going back at once, and holds the read until the page it goes to commits.
        const after = yield* snapshot()
        assert.notStrictEqual(after.loaderId, before.loaderId)
        const arrived = yield* arrival(snapshot)
        assert.strictEqual(arrived.url, `${server.origin}/input-next`)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "clicks and types in a frame of the page's own site, at its place in the page",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(page, { selector: "#inner", frame: "#frame" })
        yield* Input.click(page, { selector: "#inner-field", frame: "#frame" })
        yield* Input.typeText(page, "ok")
        const lines = (yield* logged(page)).filter((line) => line.startsWith("frame "))
        assert.deepStrictEqual(lines, [
          "frame click inner true  ",
          "frame click inner-field true  ",
          "frame keydown inner-field true o ",
          "frame input inner-field true  o",
          "frame keydown inner-field true k o",
          "frame input inner-field true  ok"
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "clicks and types in a frame within a frame of the page's own site, named outermost first",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-frames`, { maxWait })
        const nested = ["#outer", "#nested"]
        yield* Input.click(page, { selector: "#inner", frame: nested })
        yield* Input.click(page, { selector: "#inner-field", frame: nested })
        yield* Input.typeText(page, "ok")
        const lines = (yield* logged(page)).filter((line) => line.startsWith("frame "))
        assert.deepStrictEqual(lines, [
          "frame click inner true  ",
          "frame click inner-field true  ",
          "frame keydown inner-field true o ",
          "frame input inner-field true  o",
          "frame keydown inner-field true k o",
          "frame input inner-field true  ok"
        ])
        const error = yield* Effect.flip(Input.click(page, { selector: "#absent", frame: nested }))
        assert.strictEqual(
          error._tag === "ElementUnavailable" ? error.message : error._tag,
          "No element matches #absent in the frame #outer, then #nested"
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "aims within the frame's own box at an element larger than the frame, not at the part the frame hides",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-frames`, { maxWait })
        // The button runs past the frame's bottom, over the page's own button below the frame.
        yield* Input.click(page, { selector: "#tall", frame: "#short" })
        const lines = yield* logged(page)
        assert.include(lines, "tall frame click tall true")
        assert.notInclude(lines, "click below true")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reaches a frame in an XHTML page, whose element names are lowercase",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-xhtml`, { maxWait })
        yield* Input.click(page, { selector: "#inner", frame: "#frame" })
        assert.include(yield* logged(page), "frame click inner true  ")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "scrolls the page, or the box under the pointer, with trusted wheel events, and answers once it has scrolled",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.scroll(page, { x: 0, y: 300, over: { selector: "#box" } })
        assert.strictEqual(
          (yield* logged(page)).findLast((line) => line.startsWith("scrolled box")),
          "scrolled box 300"
        )
        assert.strictEqual((yield* scrolledTo(page)).y, 0)
        yield* Input.scroll(page, { x: 0, y: 600 })
        assert.strictEqual((yield* scrolledTo(page)).y, 600)
        yield* Input.scroll(page, { x: 0, y: -200 })
        assert.strictEqual((yield* scrolledTo(page)).y, 400)
        // The wheel events of all three scrolls.
        const wheels = (yield* logged(page)).filter((line) => line.startsWith("wheel "))
        assert.isNotEmpty(wheels)
        for (const line of wheels) assert.match(line, /^wheel \S* true /, line)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "scrolls sideways, and stops a box at its end",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.scroll(page, { x: 500, y: 0, over: { selector: "#wide" } })
        assert.strictEqual(
          (yield* logged(page)).findLast((line) => line.startsWith("scrolled wide")),
          "scrolled wide 500"
        )
        // The box's 2,000 pixels less its own 100.
        yield* Input.scroll(page, { x: 0, y: 5_000, over: { selector: "#box" } })
        assert.strictEqual(
          (yield* logged(page)).findLast((line) => line.startsWith("scrolled box")),
          "scrolled box 1900"
        )
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
      })
  )
})
