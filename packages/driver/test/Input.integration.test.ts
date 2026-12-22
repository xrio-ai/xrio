// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Option, Random, Schedule } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as HitTest from "../src/HitTest.ts"
import * as Input from "../src/Input.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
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

/** Whether `lines`, what ten clicks reached as a page logs it, are each a trusted click on one of `reached`. */
const all = (lines: ReadonlyArray<string>, ...reached: ReadonlyArray<string>) =>
  lines.length === 10 && lines.every((line) => reached.some((id) => line === `${id} true`))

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

/**
 * Once the page has drawn two more frames, waited on in `world`, which sends
 * the page no event: a scroll a command started, as the one that brings an
 * element back into view, fires its event with the next frame, after the
 * command has returned, and before that frame's callbacks; the second frame
 * is margin.
 */
const twoFrames = (world: IsolatedWorld.IsolatedWorld) =>
  world.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))")

/** The lines of the scrolling page's own scroll and of its swapped box, of `lines` it logged. */
const pageAndSwapped = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.startsWith("scrolled page ") || line.startsWith("scrolled swapped "))

/** The page's clock, read in `world`, which sends the page no event; not a number when the read gives none. */
const pageClock = (world: IsolatedWorld.IsolatedWorld) =>
  world.evaluate("performance.now()").pipe(
    Effect.map((now) => Option.getOrElse(Option.filter(now, (time) => typeof time === "number"), () => Number.NaN))
  )

/** What a scrolling page's timing log gave of one scroll, on the page's clock, as the test server's `framesAndNotches` says. */
interface ScrollTimes {
  /** When the browser made each notch the page's timed box took during the scroll. */
  readonly notches: ReadonlyArray<number>
  /** When each of the page's frames ran, from before the scroll to after its answer. */
  readonly frames: ReadonlyArray<number>
  /** When the scroll had answered. */
  readonly answered: number
}

/**
 * Which of a scroll's two outcomes `notched`, the lines the timed box logged
 * of the scroll's notches, shows by `times`: `whole`, as many notches as
 * `whole` has lines, and those lines; or `unseen`, fewer notches, at least
 * one, and as many of `whole`'s first lines, with no frame of the page's for
 * at least half a second after the last notch, starting before the scroll
 * answered. `Input.scroll` waits that long for the page's next frame after
 * each notch and, with none, ends the scroll there without an error.
 * Anything else, a stop after a notch whose frame came in time among it, is
 * `refused`.
 */
const scrollOutcome = (
  notched: ReadonlyArray<string>,
  whole: ReadonlyArray<string>,
  { answered, frames, notches }: ScrollTimes
): "whole" | "unseen" | "refused" => {
  const are = (expected: ReadonlyArray<string>) =>
    notched.length === expected.length && notched.every((line, index) => line === expected[index])
  if (notches.length === whole.length) return are(whole) ? "whole" : "refused"
  const lastNotch = notches.at(-1)
  if (lastNotch === undefined || notches.length > whole.length || !are(whole.slice(0, notches.length))) {
    return "refused"
  }
  // The last notch and every frame after it, in order: a stretch with no frame is two of them in a row.
  const after = [lastNotch, ...frames.filter((time) => time > lastNotch)]
  const stalled = after.some((time, index) => {
    const next = after[index + 1]
    return time < answered && next !== undefined && next - time >= 500
  })
  return stalled ? "unseen" : "refused"
}

/** A page's frames for `scrollOutcome`'s own case: one every 16 ms from 0 to `until`, then none until `resumed`. */
const drawn = (until: number, resumed: number) => [
  ...Array.from({ length: Math.floor(until / 16) + 1 }, (_, index) => index * 16),
  resumed
]

/**
 * Runs `scrolling`, a scroll over a scrolling page's timed box, then gives
 * the lines the page logged from its start, read two frames on, as
 * `twoFrames` says, and `wholeOrUnseen`, which holds the lines of the box's
 * notches to one of the scroll's two outcomes, as `scrollOutcome` tells
 * them, and gives which. The page times its frames and notches as the test
 * server's `framesAndNotches` says.
 */
const timedScroll = Effect.fn("timedScroll")(
  function*<E, R>(page: Page.Page, world: IsolatedWorld.IsolatedWorld, scrolling: Effect.Effect<void, E, R>) {
    const before = (yield* logged(page)).length
    const from = yield* pageClock(world)
    yield* scrolling
    const to = yield* pageClock(world)
    yield* twoFrames(world)
    const lines = (yield* logged(page)).slice(before)
    const timing = (/<pre id="timing"[^>]*>([^<]*)<\/pre>/.exec(yield* Page.content(page))?.[1] ?? "").split("\n")
    const times = (kind: string) =>
      timing.filter((line) => line.startsWith(`${kind} `)).map((line) => Number(line.slice(kind.length + 1)))
    const scrollTimes: ScrollTimes = {
      notches: times("notch").filter((time) => time > from && time < to),
      frames: times("frame"),
      answered: to
    }
    const wholeOrUnseen = (notched: ReadonlyArray<string>, whole: ReadonlyArray<string>) => {
      const outcome = scrollOutcome(notched, whole, scrollTimes)
      const lastNotch = scrollTimes.notches.at(-1) ?? from
      assert.notStrictEqual(
        outcome,
        "refused",
        `${notched.join(",")}; ${scrollTimes.notches.length} notches, from ${Math.round(lastNotch)} to ${
          Math.round(to)
        } ms the frames ${scrollTimes.frames.filter((time) => time > lastNotch).map(Math.round).join(",")}`
      )
      return outcome
    }
    return { lines, wholeOrUnseen }
  }
)

/**
 * What the input page has noted of the pointer, one line per event: a
 * press's pressure, and a move's or a wheel's distance from the viewport's
 * origin to the screen's, with a wheel's distances, its own and its legacy
 * `wheelDelta` ones.
 */
const pointerLogged = (page: Page.Page) =>
  Page.content(page).pipe(
    Effect.map((html) =>
      (/<pre id="pointer"[^>]*>([^<]*)<\/pre>/.exec(html)?.[1] ?? "").split("\n").filter((line) => line !== "")
    )
  )

/**
 * The furthest down the page went in `lines`, what the page logged, or
 * `from`, where the page started, should it have logged nothing further
 * down: the scroll's closing step can bring the page back, so where it ends
 * does not show how far a notch took it.
 */
const furthestDown = (lines: ReadonlyArray<string>, from: number) =>
  Math.max(
    from,
    ...lines.filter((line) => line.startsWith("scrolled page ")).map((line) =>
      Number(line.slice("scrolled page ".length))
    )
  )

/** The page's scroll position, as the browser has laid it out. */
const scrolledTo = (page: Page.Page) =>
  page.send("Page.getLayoutMetrics").pipe(
    Effect.map(({ cssVisualViewport: { pageX, pageY } }) => ({ x: pageX, y: pageY }))
  )

/** A hand on `page` that sends its input at once, as a hand does without Humanize. */
const instant = (page: Page.Page) => Input.makeHand(page, { humanize: false })

/** The first value `read` gives that is `done`, read every 20 milliseconds, within `maxWait`. */
const polled = <A, E>(read: Effect.Effect<A, E>, done: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: done }), Effect.timeout(maxWait))

/** The document once no navigation the page asked for is still on its way, within `maxWait`. */
const settled = (snapshot: Page.CurrentDocument) => polled(snapshot(), (current) => !current.navigating)

/**
 * The document the page arrives at: the first the snapshot reads loaded,
 * with no navigation under way, within `maxWait`.
 */
const arrival = (snapshot: Page.CurrentDocument) =>
  polled(snapshot(), (current) => !current.navigating && current.loaded)

/** The lines the input page has logged, as `logged` gives them, once they include `line`, within `maxWait`. */
const untilLogged = (page: Page.Page, line: string) => polled(logged(page), (lines) => lines.includes(line))

layer(NodeServices.layer, { excludeTestServices: true })("Input", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "clicks an element with trusted input, scrolled into view first when it is not",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(yield* instant(page), { selector: "#button" })
        assert.deepStrictEqual((yield* logged(page)).map((line) => line.split(" ").slice(0, 3).join(" ")), [
          "mousedown button true",
          "mouseup button true",
          "click button true"
        ])
        assert.strictEqual((yield* scrolledTo(page)).y, 0)
        yield* Input.click(yield* instant(page), { selector: "#far" })
        assert.include(yield* logged(page), "click far true    ")
        assert.isAbove((yield* scrolledTo(page)).y, 2_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presses with a mouse's pressure, which a page reads as 0.5 while the button is held",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(yield* instant(page), { selector: "#button" })
        assert.deepStrictEqual((yield* pointerLogged(page)).filter((line) => line.startsWith("pointerdown")), [
          "pointerdown 0.5"
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "leaves the page where the wheel put it while any part of the element it scrolled over is in view, with Humanize and without",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        // Where each scroll left its box, all read before any is compared, so that one that fails names every other
        // that does.
        const left: Array<readonly [string, unknown]> = []
        for (const humanize of [false, true]) {
          const world = yield* IsolatedWorld.make(page)
          const hand = humanize ? yield* Input.makeHand(page, { humanize, world }) : yield* instant(page)
          // Whole notches, which a Humanized wheel turns as asked.
          const scroll = (selector: string, y: number, notch: number, frame?: string) =>
            Input.scroll(hand, world, {
              x: Input.ScrollDistance.make(0),
              y: Input.ScrollDistance.make(y),
              notch: Input.WheelNotch.make(notch),
              over: frame === undefined ? { selector } : { selector, frame }
            })
          const read = (expression: string) => world.evaluate(expression).pipe(Effect.map(Option.getOrUndefined))
          const how = humanize ? "with Humanize" : "without Humanize"
          // An element taller than the viewport, 600 of whose 1,200 pixels the wheel leaves in view at the top.
          yield* Page.navigate(page, `${server.origin}/input-taller-than-view`, { maxWait })
          yield* scroll("#tall", 600, 100)
          left.push([`taller than the viewport, ${how}`, (yield* scrolledTo(page)).y])
          // In a box, an element 60 tall, 40 of which the wheel leaves in view.
          yield* Page.navigate(page, `${server.origin}/input-boxed`, { maxWait })
          yield* scroll("#partly", 40, 40)
          left.push([`partly in a box, ${how}`, yield* read(`document.getElementById("partly-box").scrollTop`)])
          // In a frame 300 tall, an element 600 tall, 200 of which the wheel leaves in view.
          yield* Page.navigate(page, `${server.origin}/input-framed-tall`, { maxWait })
          yield* scroll("#tall", 400, 100, "#framed-tall")
          left.push([
            `in a frame, ${how}`,
            yield* read(`document.getElementById("framed-tall").contentWindow.scrollY`)
          ])
        }
        assert.deepStrictEqual(left, [
          ["taller than the viewport, without Humanize", 600],
          ["partly in a box, without Humanize", 40],
          ["in a frame, without Humanize", 400],
          ["taller than the viewport, with Humanize", 600],
          ["partly in a box, with Humanize", 40],
          ["in a frame, with Humanize", 400]
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "brings back no turned element the wheel left out of view while the upright box around it reaches into view, a stated limit",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-turned`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        yield* Input.scroll(yield* instant(page), world, {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(345),
          notch: Input.WheelNotch.make(115),
          over: { selector: "#turned" }
        })
        // None of the square shows: the corner of the view, nearest its center, is outside it.
        assert.deepStrictEqual(
          yield* world.evaluate(`document.elementFromPoint(0, 0) === document.getElementById("turned")`),
          Option.some(false)
        )
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 345 })
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "brings the element it scrolled over back into view when the wheel left none of it in view",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-out-of-view`, { maxWait })
        // 600 pixels down, which takes the element, 20 below the page's top, out of view above it; it is brought
        // back, to the page's top.
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(600),
          notch: Input.WheelNotch.make(120),
          over: { selector: "#target" }
        })
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
        // A box the wheel scrolls past its element, the box itself still in view: what the box clips is not in view,
        // so the element is brought back.
        yield* Page.navigate(page, `${server.origin}/input-boxed`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        yield* Input.scroll(yield* instant(page), world, {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(200),
          notch: Input.WheelNotch.make(100),
          over: { selector: "#short" }
        })
        assert.deepStrictEqual(
          yield* world.evaluate(`document.getElementById("short-box").scrollTop`),
          Option.some(0)
        )
        // An element that takes itself out of the document as the wheel turns is left gone, and the scroll succeeds.
        yield* Page.navigate(page, `${server.origin}/input-out-of-view-gone`, { maxWait })
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(600),
          notch: Input.WheelNotch.make(120),
          over: { selector: "#target" }
        })
        assert.isAbove((yield* scrolledTo(page)).y, 0)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "lands each Humanized click where a press reaches its target: on what the page shows of a target it clips, anywhere on a target whose center shows a child, off what the page lays on it as the pointer comes, off its scroll bar and off a frame over it, or else at its own point",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        // Ten clicks on the page's target, each with a hand of its own, its landing drawn from a seed of its own: what
        // each reached, as the page logs it.
        const clicksOn = (path: string, selector: string, frame?: string) =>
          Effect.gen(function*() {
            yield* Page.navigate(page, `${server.origin}${path}`, { maxWait })
            const world = yield* IsolatedWorld.make(page)
            for (const seed of Array.from({ length: 10 }, (_, index) => `landing-${index}`)) {
              // The pointer off the target first, so that what the page shows as it comes shows as each click comes.
              yield* page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 })
              yield* Effect.gen(function*() {
                yield* Input.click(
                  yield* Input.makeHand(page, { humanize: true, world }),
                  frame === undefined ? { selector } : { selector, frame }
                )
              }).pipe(Random.withSeed(seed))
            }
            const html = yield* Page.content(page)
            return (/<pre id="clicks"[^>]*>([^<]*)<\/pre>/.exec(html)?.[1] ?? "").split("\n").filter((line) =>
              line !== ""
            )
          })
        const clipped = yield* clicksOn("/input-clipped", "#clipped")
        const labelled = yield* clicksOn("/input-labelled", "#labelled")
        const covered = yield* clicksOn("/input-covered-on-hover", "#covered")
        const second = yield* clicksOn("/input-second-on-hover", ".pick")
        const scrolling = yield* clicksOn("/input-scroll-box", "#scrolling")
        const underFrame = yield* clicksOn("/input-frame-over", "#under-frame")
        const mirrored = yield* clicksOn("/input-mirrored-frame", "#inner", "#mirrored")
        const inShadow = yield* clicksOn("/input-frame-in-shadow", "#shadow-host")
        const scaled = yield* clicksOn("/input-scaled-scroll-box", "#scaled")
        const turned = yield* clicksOn("/input-turned-scroll-box", "#turned")
        const bordered = yield* clicksOn("/input-bordered-frame", "#bordered")
        const pathed = yield* clicksOn("/input-pathed-scroll-box", "#pathed")
        // Each case, reported together, so that one that fails names every other that does.
        assert.deepStrictEqual({
          // A button 200 wide below a page's height of room, of which the page shows a strip 10 wide.
          clipped: all(clipped, "clipped"),
          // A button whose center shows its label: every click reaches the button, and not every one through the
          // label.
          labelled: all(labelled, "labelled", "label") && labelled.includes("labelled true"),
          // A button whose box lays a cover over its left part once the pointer is over it.
          covered: all(covered, "covered"),
          // A button whose selector, once the pointer is over its box, first matches another laid over its left
          // part: every click reaches the button the click aimed at.
          second: all(second, "shown"),
          // A box with its own scroll bar, which takes a press there and gives no click: every click reaches the box
          // or what it holds.
          scrolling: all(scrolling, "scrolling", "scrolling-content"),
          // A button with a frame laid over its left part, where a press goes into the frame.
          underFrame: all(underFrame, "under-frame"),
          // A button clipped to a strip, in a frame drawn mirrored, which the world does not read: pressed at its own
          // point.
          mirrored: all(mirrored, "inner"),
          // An element drawn by its open shadow root, which lays a frame over its left part.
          inShadow: all(inShadow, "shadow-host"),
          // A box with its own scroll bar, drawn at half its size.
          scaled: all(scaled, "scaled", "scaled-content"),
          // A box with its own scroll bar, drawn turned half round, which puts the bar at its top.
          turned: all(turned, "turned", "turned-content"),
          // A frame whose own point is on its border, where a press is the frame element's, and not its document's.
          bordered: all(bordered, "bordered"),
          // The same turned box, turned by a motion path.
          pathed: all(pathed, "pathed", "pathed-content")
        }, {
          clipped: true,
          labelled: true,
          covered: true,
          second: true,
          scrolling: true,
          underFrame: true,
          mirrored: true,
          inShadow: true,
          scaled: true,
          turned: true,
          bordered: true,
          pathed: true
        })
      }),
    // Twelve cases of ten clicks, each at a person's pace.
    300_000
  )

  it.effect.skipIf(executablePath === undefined)(
    "tests a landing against the very node the driver aimed at, whatever else its selector matches",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-picked-twice`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        // The wrapper, first of the class "pick", is 300 to 500 across and 200 to 280 down; the button in it, of the
        // class too, 300 to 500 and 220 to 260.
        const { root } = yield* page.send("DOM.getDocument", {})
        const wrapper = yield* Page.querySelector(page, root.nodeId, "div.pick")
        const button = yield* Page.querySelector(page, root.nodeId, "button.pick")
        const test = (nodeId: number, x: number, y: number) =>
          Effect.scoped(Effect.gen(function*() {
            return yield* world.callOn(yield* world.holdNode(nodeId), HitTest.landsOn, [x, y])
          }))
        assert.deepStrictEqual(yield* test(button, 400, 240), Option.some("on"))
        // The wrapper's own part, which the selector's first match would take for the target.
        assert.deepStrictEqual(yield* test(button, 400, 205), Option.some("off"))
        assert.deepStrictEqual(yield* test(wrapper, 400, 205), Option.some("on"))
        assert.deepStrictEqual(yield* test(wrapper, 400, 240), Option.some("on"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "refuses a scroll's reference to its element once the element's document has gone, it has left the document, or it renders no box, as the scroll passes over",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        // The same site, the other, whose page has a renderer of its own, the element taken out of the document, and
        // the element left in it with no box.
        const cases = [
          [server.origin, "Cannot find context with specified id"],
          [server.origin.replace("127.0.0.1", "localhost"), "Cannot find context with specified id"],
          [`document.getElementById("target").remove()`, "Node is detached from document"],
          [`document.getElementById("target").style.display = "none"`, "Node does not have a layout object"]
        ] as const
        for (const [change, refusal] of cases) {
          yield* Page.navigate(page, `${server.origin}/input-out-of-view`, { maxWait })
          const { root } = yield* page.send("DOM.getDocument", {})
          const nodeId = yield* Page.querySelector(page, root.nodeId, "#target")
          const { object } = yield* page.send("DOM.resolveNode", { nodeId })
          yield* change.startsWith("http")
            ? Page.navigate(page, `${change}/input-out-of-view`, { maxWait })
            : page.send("Runtime.evaluate", { expression: change })
          const refused = yield* Effect.flip(
            page.send("DOM.scrollIntoViewIfNeeded", { objectId: object.objectId ?? "" })
          )
          assert.strictEqual(refused._tag === "CdpProtocolError" ? refused.message : refused._tag, refusal)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "moves, types and scrolls at a person's pace with Humanize, each event trusted, in order and on device pixels",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        const world = yield* IsolatedWorld.make(page)
        // The hand made, and its input sent, with seeded draws.
        yield* Effect.gen(function*() {
          const hand = yield* Input.makeHand(page, { humanize: true, world })
          yield* Input.click(hand, { selector: "#field" })
          yield* Input.typeText(hand, "Ab 1!")
          yield* Input.scroll(hand, world, {
            x: Input.ScrollDistance.make(0),
            y: Input.ScrollDistance.make(250),
            notch: Input.WheelNotch.make(100)
          })
        }).pipe(Random.withSeed("pace"))
        const pointer = yield* pointerLogged(page)
        const pressedAt = pointer.indexOf("pointerdown 0.5")
        assert.isAbove(pressedAt, 0)
        // The pointer travels to the field along a path, not in one jump: how many moves depends on the machine's
        // pace, which the unit test turns on a clock of its own.
        const moves = pointer.slice(0, pressedAt).filter((line) => line.startsWith("pointermove"))
        assert.isAtLeast(moves.length, 2)
        // Each move on whole device pixels, as a mouse reports its place: one device pixel is a CSS pixel here.
        for (const move of moves) {
          const [, x, y] = move.split(" ")
          assert.isTrue(Number.isInteger(Number(x)) && Number.isInteger(Number(y)), move)
        }
        // Every pointer move, press and release, every key's press and release, and every wheel event trusted.
        const html = yield* Page.content(page)
        assert.strictEqual(/<pre id="untrusted"[^>]*>([^<]*)<\/pre>/.exec(html)?.[1], "")
        // The press and its release, then every key's press and release, then every notch: none of one before the
        // last of the one before it, and every key that went down up again.
        const lines = yield* logged(page)
        const kinds = new Set(["mousedown", "mouseup", "keydown", "keyup", "wheel"])
        const events = lines.map((line) => line.split(" ")[0] ?? "").filter((kind) => kinds.has(kind))
        assert.match(events.join(" "), /^mousedown mouseup( key(down|up))+( wheel){3}$/)
        assert.strictEqual(
          events.filter((kind) => kind === "keyup").length,
          events.filter((kind) => kind === "keydown").length
        )
        assert.isTrue(lines.findLast((line) => line.startsWith("input field"))?.endsWith(" Ab 1!"))
        // The keys a typist's varying gaps apart, none under the gaps' floor, with room for a busy page.
        const times = (/<pre id="key-times"[^>]*>([^<]*)<\/pre>/.exec(html)?.[1] ?? "").split("\n").filter((line) =>
          line !== "" && !line.startsWith("Shift")
        ).map((line) => Number(line.split(" ")[1]))
        assert.lengthOf(times, 5)
        const gaps = times.slice(1).map((at, index) => at - (times[index] ?? 0))
        for (const gap of gaps) assert.isAtLeast(gap, 40, JSON.stringify(gaps))
        assert.isAbove(new Set(gaps).size, 1)
        // 250 pixels is two and a half notches, so three whole ones.
        assert.strictEqual((yield* scrolledTo(page)).y, 300)
        assert.lengthOf(pointer.filter((line) => line.startsWith("wheel") && line.includes(" 0 100 0 -120")), 3)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "turns the wheel in notches at the pointer's place, each a notch to the page, the last cut short to the distance",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(300),
          notch: Input.WheelNotch.make(120)
        })
        assert.strictEqual((yield* scrolledTo(page)).y, 300)
        const lines = yield* pointerLogged(page)
        // The pointer's place, and where the screen's origin is from the viewport's, as its move there gives them.
        const firstWheel = lines.findIndex((line) => line.startsWith("wheel"))
        const [, ...moved] = lines.slice(0, firstWheel).findLast((line) =>
          line.startsWith("pointermove")
        )?.split(" ") ??
          []
        assert.lengthOf(moved, 4)
        // Each wheel event at that place, one notch, 120, in its legacy distance.
        assert.deepStrictEqual(lines.filter((line) => line.startsWith("wheel")), [
          `wheel ${moved.join(" ")} 0 120 0 -120`,
          `wheel ${moved.join(" ")} 0 120 0 -120`,
          `wheel ${moved.join(" ")} 0 60 0 -120`
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "clicks a box a pixel wide, mirrored or not, on its own leading edge, which it takes as its own",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(yield* instant(page), { selector: "#thin" })
        yield* Input.click(yield* instant(page), { selector: "#thin-mirrored" })
        const clicks = (yield* logged(page)).filter((line) => line.startsWith("click ")).map((line) =>
          line.split(" ").slice(0, 2).join(" ")
        )
        assert.deepStrictEqual(clicks, ["click thin", "click thin-mirrored"])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "turns the wheel over a box a pixel wide at the same place in the page as the pointer's move there",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(120),
          notch: Input.WheelNotch.make(120),
          over: { selector: "#thin" }
        })
        const lines = yield* pointerLogged(page)
        const wheel = lines.find((line) => line.startsWith("wheel"))?.split(" ").slice(1, 5).join(" ")
        const moved = lines.slice(0, lines.findIndex((line) => line.startsWith("wheel"))).findLast((line) =>
          line.startsWith("pointermove")
        )?.split(" ").slice(1).join(" ")
        assert.isDefined(wheel)
        assert.strictEqual(wheel, moved)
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
          // A caller's frame selector that names a URL, which the message holds without its secrets.
          [
            { selector: "#inner", frame: "iframe[src='https://reader:pw@x.test/p?token=QUERY8812']" },
            "ElementUnavailable: No frame matches iframe[src='https://x.test/p [cut: what may hold a URL's secrets left out]"
          ],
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
          const error = yield* Effect.flip(Input.click(yield* instant(page), element))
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
        yield* Input.click(yield* instant(page), { selector: "#field" })
        yield* Input.typeText(yield* instant(page), "Ab 1!é")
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
        yield* Input.click(yield* instant(page), { selector: "#field" })
        // The field's next element that takes the focus is the link.
        yield* Input.typeText(yield* instant(page), "a\tb")
        const keyDowns = (yield* logged(page)).filter((line) => line.startsWith("keydown "))
        assert.deepStrictEqual(keyDowns, [
          "keydown field true a KeyA 65 ",
          "keydown field true Tab Tab 9 a",
          "keydown link true b KeyB 66 "
        ])
        yield* Input.click(yield* instant(page), { selector: "#field" })
        yield* Input.typeText(yield* instant(page), "\r\n\n\r")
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
        yield* Input.click(yield* instant(page), { selector: "#search" })
        yield* Input.typeText(yield* instant(page), "rivers\n")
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
          yield* Input.click(yield* instant(page), { selector })
          const after = yield* settled(snapshot)
          assert.strictEqual(after.loaderId, before.loaderId, selector)
        }
        // A link that downloads asks for no document, and an anchor stays within the document.
        for (const selector of ["#download", "#anchor"]) {
          yield* Input.click(yield* instant(page), { selector })
          const after = yield* snapshot()
          assert.deepStrictEqual([after.loaderId, after.navigating], [before.loaderId, false], selector)
        }
        // A link in a frame takes the frame, not the page.
        yield* Input.click(yield* instant(page), { selector: "#inner-link", frame: "#frame" })
        const afterFrame = yield* snapshot()
        assert.deepStrictEqual([afterFrame.loaderId, afterFrame.navigating], [before.loaderId, false])
        // A link's navigation is asked for before the click is answered. The browser holds a read until it commits
        // once the navigation has reached it, but a read can reach the page first, which then is on its way.
        yield* Input.click(yield* instant(page), { selector: "#link" })
        const clicked = yield* snapshot()
        assert.isTrue(clicked.navigating || clicked.loaderId !== before.loaderId)
        const after = yield* arrival(snapshot)
        assert.notStrictEqual(after.loaderId, before.loaderId)
        assert.deepStrictEqual([after.url, after.navigating], [`${server.origin}/input-next`, false])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the destination after a click takes the page back in history",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        const snapshot = yield* Page.observeDocument(page)
        const destination = `${server.origin}/input-next`
        yield* Page.navigate(page, destination, { maxWait })
        yield* Page.navigate(page, `${server.origin}/input`, { maxWait })
        const before = yield* snapshot()
        yield* Input.click(yield* instant(page), { selector: "#back" })
        // The read can reach the page before its task to go back reaches the browser.
        const after = yield* snapshot()
        const detail = JSON.stringify({
          url: after.url,
          loaderId: after.loaderId,
          navigating: after.navigating,
          errorPage: after.errorPage
        })
        assert.isFalse(after.errorPage, detail)
        assert.include([before.url, destination], after.url, detail)
        assert.strictEqual(after.loaderId === before.loaderId, after.url === before.url, detail)
        const arrived = yield* polled(
          snapshot(),
          (current) =>
            current.url === destination && current.loaderId !== before.loaderId
            && !current.navigating && current.loaded && !current.errorPage
        ).pipe(Effect.catchTag("TimeoutError", () => Effect.succeed(undefined)))
        assert.strictEqual(arrived?.url, destination, `Snapshot after the click: ${detail}`)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "clicks and types in a frame of the page's own site, at its place in the page",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.click(yield* instant(page), { selector: "#inner", frame: "#frame" })
        yield* Input.click(yield* instant(page), { selector: "#inner-field", frame: "#frame" })
        yield* Input.typeText(yield* instant(page), "ok")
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
        yield* Input.click(yield* instant(page), { selector: "#inner", frame: nested })
        yield* Input.click(yield* instant(page), { selector: "#inner-field", frame: nested })
        yield* Input.typeText(yield* instant(page), "ok")
        const lines = (yield* logged(page)).filter((line) => line.startsWith("frame "))
        assert.deepStrictEqual(lines, [
          "frame click inner true  ",
          "frame click inner-field true  ",
          "frame keydown inner-field true o ",
          "frame input inner-field true  o",
          "frame keydown inner-field true k o",
          "frame input inner-field true  ok"
        ])
        const error = yield* Effect.flip(Input.click(yield* instant(page), { selector: "#absent", frame: nested }))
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
        yield* Input.click(yield* instant(page), { selector: "#tall", frame: "#short" })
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
        yield* Input.click(yield* instant(page), { selector: "#inner", frame: "#frame" })
        assert.include(yield* logged(page), "frame click inner true  ")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "scrolls the page, or the box under the pointer, with trusted wheel events, and answers once it has scrolled",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(300),
          notch: Input.WheelNotch.make(100),
          over: { selector: "#box" }
        })
        assert.strictEqual(
          (yield* logged(page)).findLast((line) => line.startsWith("scrolled box")),
          "scrolled box 300"
        )
        assert.strictEqual((yield* scrolledTo(page)).y, 0)
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(600),
          notch: Input.WheelNotch.make(100)
        })
        assert.strictEqual((yield* scrolledTo(page)).y, 600)
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(-200),
          notch: Input.WheelNotch.make(100)
        })
        assert.strictEqual((yield* scrolledTo(page)).y, 400)
        // The wheel events of all three scrolls.
        const wheels = (yield* logged(page)).filter((line) => line.startsWith("wheel "))
        assert.isNotEmpty(wheels)
        for (const line of wheels) assert.match(line, /^wheel \S* true /, line)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "turns only the notches the box under the pointer has room for, as a device's wheel keeps to that box",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-scrolling`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const hand = yield* instant(page)
        const scroll = (over: string | undefined, x: number, y: number) =>
          Input.scroll(hand, world, {
            x: Input.ScrollDistance.make(x),
            y: Input.ScrollDistance.make(y),
            notch: Input.WheelNotch.make(120),
            ...(over === undefined ? {} : { over: { selector: over } })
          })
        const last = (box: string) =>
          logged(page).pipe(Effect.map((lines) => lines.findLast((line) => line.startsWith(`scrolled ${box} `))))
        // The inner box has 200 pixels to go, so the scroll stops at its end, and neither box around it moves.
        yield* scroll("#inner", 0, 500)
        assert.strictEqual(yield* last("inner"), "scrolled inner 200 0")
        assert.isUndefined(yield* last("outer"))
        // With the inner box at its end, the first box under the pointer that can still scroll is the outer one, which
        // the wheel takes to its end and no further. That leaves the inner box out of view, so the scroll brings it
        // back, and the outer box goes back to 0, a scroll whose event the page logs at its next frame, after the
        // command has returned: so the lines are read two frames on. When the page is too slow to answer the scroll's
        // read of whether the box is in view, the scroll leaves it where the wheel took it, as `Input.scroll` says: then
        // the inner box stays out of view. Either way the wheel's lines, any bring-back and their order are exact; the
        // wheel's two notches, or fewer where the page drew no frame in time after one, as `scrollOutcome` says; the
        // bring-back itself is held by the case of an element the wheel left out of view.
        const { lines, wholeOrUnseen } = yield* timedScroll(page, world, scroll("#inner", 0, 500))
        const outer = lines.filter((line) => line.startsWith("scrolled outer "))
        const innerShown = yield* world.evaluate(`(() => {
          const inner = document.getElementById("inner").getBoundingClientRect()
          const outer = document.getElementById("outer").getBoundingClientRect()
          return inner.bottom > outer.top && inner.top < outer.bottom
        })()`)
        const broughtBack = outer.at(-1) === "scrolled outer 0 0"
        wholeOrUnseen(broughtBack ? outer.slice(0, -1) : outer, ["scrolled outer 120 0", "scrolled outer 200 0"])
        assert.deepStrictEqual(innerShown, Option.some(broughtBack), outer.join(","))
        // A box whose scroll goes no further stops at its end too, and once there, moves nothing more.
        yield* scroll("#contained", 0, 500)
        assert.strictEqual(yield* last("contained"), "scrolled contained 50 0")
        yield* scroll("#contained", 0, 500)
        // The page's own frame: the read goes into its document, which stops at its end.
        yield* scroll("#own-frame", 0, 500)
        assert.strictEqual(yield* last("frame"), "scrolled frame 200")
        // A box laid out from its bottom scrolls up from 0 into negative offsets, all 300 of them.
        yield* scroll("#reversed", 0, -500)
        assert.strictEqual(yield* last("reversed"), "scrolled reversed -300 0")
        // Sideways first, which brings the upright box under the pointer, whose 100 pixels the scroll down then takes.
        yield* scroll("#sideways", 300, 500)
        assert.strictEqual(yield* last("sideways"), "scrolled sideways 0 300")
        assert.strictEqual(yield* last("upright"), "scrolled upright 100 0")
        assert.isUndefined(yield* last("page"))
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
        // A frame of the other site, whose document the world cannot read: it scrolls to its end. Past it a notch
        // moves the page, which the wheel then keeps to as the scroll's box, and that move brings the box laid out
        // from its bottom under the pointer, which the next notch moves: another box, so the wheel stops, one notch
        // having reached the page.
        yield* scroll("#other-frame", 0, 1_200)
        assert.strictEqual(yield* last("other-frame"), "scrolled other-frame 200")
        assert.isAtMost((yield* scrolledTo(page)).y, 120)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "turns the wheel on over a page whose own listener takes every wheel event, as one that zooms on the wheel",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-wheel-kept`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const hand = yield* instant(page)
        // The page's listener keeps each notch's event from the driver's, and nothing scrolls: the driver hears no
        // notch and sees nothing move, so it judges none, and turns all five.
        yield* Input.scroll(hand, world, {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(600),
          notch: Input.WheelNotch.make(120),
          over: { selector: "#kept" }
        })
        yield* twoFrames(world)
        assert.deepStrictEqual((yield* logged(page)).filter((line) => line.startsWith("kept ")), [
          "kept 120",
          "kept 120",
          "kept 120",
          "kept 120",
          "kept 120"
        ])
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "goes on to the other axis over a frame of another site inside a frame of the page's own, as over a frame it can read",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-nested`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const hand = yield* instant(page)
        // Each notch goes into the frame of the other site, which scrolls where the driver cannot see, and the driver
        // hears none: the notch is not judged, and the point over a frame the driver can read ends the axis after its
        // first notch, and the scroll goes on to its other axis.
        yield* Input.scroll(hand, world, {
          x: Input.ScrollDistance.make(240),
          y: Input.ScrollDistance.make(240),
          notch: Input.WheelNotch.make(120),
          over: { selector: "#nested-outer" }
        })
        const lines = yield* polled(
          logged(page).pipe(Effect.map((logLines) => logLines.filter((line) => line.startsWith("scrolled nested ")))),
          (seen) => seen.includes("scrolled nested 120 120")
        )
        assert.deepStrictEqual(lines, ["scrolled nested 120 0", "scrolled nested 120 120"])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "stops the wheel once its box stops: shrunk, put behind another, reversed in a vertical flow, holding a fixed element",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-scrolling-more`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const hand = yield* instant(page)
        const scroll = (over: string, x: number, y: number) =>
          Input.scroll(hand, world, {
            x: Input.ScrollDistance.make(x),
            y: Input.ScrollDistance.make(y),
            notch: Input.WheelNotch.make(120),
            over: { selector: over }
          })
        const last = (box: string) =>
          logged(page).pipe(Effect.map((lines) => lines.findLast((line) => line.startsWith(`scrolled ${box} `))))
        // Where a box ends up once the page has drawn two more frames, as `twoFrames` says.
        const lastDrawn = (box: string) => twoFrames(world).pipe(Effect.andThen(last(box)))
        // Its content shrinks to 120 pixels of room at the first notch, so the second finds it at its end.
        yield* scroll("#shrinking", 0, 480)
        assert.strictEqual(yield* last("shrinking"), "scrolled shrinking 120 0")
        // After the first notch, the inner box is under the pointer, which the next notch scrolls instead, and the
        // wheel stops: one notch, at most, reaches another box.
        yield* scroll("#nest-outer", 0, 480)
        assert.strictEqual(yield* last("nest-outer"), "scrolled nest-outer 120 0")
        assert.include([undefined, "scrolled nest-inner 120 0"], yield* last("nest-inner"))
        // Laid out from the right: all 500 pixels to the left, into negative offsets.
        yield* scroll("#vrl", -600, 0)
        assert.strictEqual(yield* last("vrl"), "scrolled vrl 0 -500")
        // A flow that runs up: all 300 pixels up, into negative offsets.
        yield* scroll("#vlr", 0, -400)
        assert.strictEqual(yield* last("vlr"), "scrolled vlr -300 0")
        // A fixed element in a transformed box is laid out in it, so the box takes the scroll, and stops at its end.
        yield* scroll("#pinned", 0, 480)
        assert.strictEqual(yield* lastDrawn("transformed"), "scrolled transformed 40 0")
        // So does a box drawn only when on screen, which takes layout containment.
        yield* scroll("#pinned-skipped", 0, 480)
        assert.strictEqual(yield* lastDrawn("skipped"), "scrolled skipped 40 0")
        assert.isUndefined(yield* last("page"))
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
        // A frame drawn at half its size: the box under the pointer in it scrolls to its end, and neither the
        // frame's page nor the page around it moves.
        yield* scroll("#scaled-frame", 0, 1_200)
        assert.strictEqual(yield* last("framed"), "scrolled framed 120")
        assert.isUndefined(yield* last("frame"))
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
        // A box the page puts under the pointer as the first notch comes. Which box that notch scrolls is the browser's
        // order: the page's viewport, when the browser chose it before the page's handler put the box in, or the box
        // itself, when after. The wheel keeps to the box the first notch moved: after the viewport, one notch at most
        // reaches the swapped box; after the swapped box, it goes to its end, a notch at a time, or as far as a notch
        // after which the page drew no frame in time, as `scrollOutcome` says, and the page does not move. The next case
        // takes the second order every time.
        const swapped = yield* timedScroll(page, world, scroll("#swapping", 0, 600))
        const swapLines = pageAndSwapped(swapped.lines)
        if (swapLines[0]?.startsWith("scrolled swapped ") === true) {
          swapped.wholeOrUnseen(swapLines, [
            "scrolled swapped 120 0",
            "scrolled swapped 240 0",
            "scrolled swapped 360 0",
            "scrolled swapped 480 0",
            "scrolled swapped 600 0"
          ])
        } else {
          assert.match(swapLines[0] ?? "", /^scrolled page /, swapLines.join(","))
          assert.include([undefined, "scrolled swapped 120 0"], yield* last("swapped"), swapLines.join(","))
        }
        // A box beside it that scrolls itself sideways, and a frame beside it that scrolls itself down, all the while,
        // do not stop the wheel.
        yield* scroll("#long", 0, 360)
        assert.strictEqual(yield* last("long"), "scrolled long 360 0")
        // In a frame, a box beside the one under the pointer that scrolls itself all the while can stop the wheel
        // early, since every box of the frame counts; the box under the pointer takes a notch at least.
        yield* scroll("#paired-frame", 0, 480)
        assert.include(
          ["scrolled paired 120", "scrolled paired 240", "scrolled paired 360", "scrolled paired 480"],
          yield* last("paired")
        )
        // A box in a closed shadow root, which the world cannot see, scrolls to its end; then at most one notch
        // reaches the page, past where a scroll of nothing first brought it into view.
        yield* scroll("#closed-host", 0, 0)
        const hostInView = yield* scrolledTo(page)
        yield* scroll("#closed-host", 0, 1_200)
        assert.strictEqual(yield* last("hidden"), "scrolled hidden 120 0")
        assert.isAtMost((yield* scrolledTo(page)).y, hostInView.y + 120)
        // A form with fields named for what the watch reads, which it reads through its own getters: the form
        // scrolls to its end, and no notch reaches the page, which a scroll of nothing first brought it into view in.
        yield* scroll("#named", 0, 0)
        const inView = yield* scrolledTo(page)
        yield* scroll("#named", 0, 480)
        assert.strictEqual(yield* last("named"), "scrolled named 120 0")
        assert.deepStrictEqual(yield* scrolledTo(page), inView)
        // Two boxes that put themselves back at 0, the first going behind the second: the world hears them scroll,
        // and one notch, at most, reaches the second.
        yield* scroll("#reset-pair", 0, 0)
        const pairInView = yield* scrolledTo(page)
        yield* scroll("#reset-pair", 0, 600)
        assert.deepStrictEqual(
          (yield* logged(page)).filter((line) => line.startsWith("wheel reset-")),
          ["wheel reset-a", "wheel reset-b"]
        )
        assert.deepStrictEqual(yield* scrolledTo(page), pairInView)
        // Two more, whose events the page keeps from the world, moving each a pixel sideways as it puts it back:
        // once the first is behind, other boxes hold the element at the pointer, and the wheel stops, one notch at
        // most reaching the second.
        yield* scroll("#hiding-pair", 0, 0)
        const hidingInView = yield* scrolledTo(page)
        yield* scroll("#hiding-pair", 0, 600)
        assert.include(
          ["wheel hiding-a", "wheel hiding-a,wheel hiding-b"],
          (yield* logged(page)).filter((line) => line.startsWith("wheel hiding-")).join(",")
        )
        assert.deepStrictEqual(yield* scrolledTo(page), hidingInView)
        // An object element holding a document of the page's own site, as a frame: the box under the pointer in it
        // scrolls to its end, and neither the object's page nor the page around it moves.
        yield* scroll("#object-frame", 0, 0)
        const objectInView = yield* scrolledTo(page)
        yield* scroll("#object-frame", 0, 1_200)
        assert.strictEqual(yield* last("objected"), "scrolled objected 120")
        assert.isUndefined(yield* last("object"))
        assert.deepStrictEqual(yield* scrolledTo(page), objectInView)
        // The second pair again, in a frame of the page's own site, all of whose boxes count: the first notch,
        // which moves nothing the world hears, ends the scroll. The swapped box's notches above can reach this frame,
        // as the page moves under the pointer, and put its first box behind the second, so that notch reaches either;
        // only this scroll's lines are read. The watch can stop on a frame that has not had the notch yet, so they are
        // read once the page has drawn two more frames, by the first of which it has the notch's event, as
        // `twoFrames` says of a scroll's.
        yield* scroll("#hiding-frame", 0, 0)
        const hidingFrameInView = yield* scrolledTo(page)
        const beforeHidingFrame = (yield* logged(page)).length
        yield* scroll("#hiding-frame", 0, 600)
        yield* twoFrames(world)
        const hidingFrameWheels = (yield* logged(page)).slice(beforeHidingFrame).filter((line) =>
          line.startsWith("wheel framed-")
        )
        assert.strictEqual(hidingFrameWheels.length, 1, hidingFrameWheels.join(","))
        assert.include(["wheel framed-a", "wheel framed-b"], hidingFrameWheels[0])
        assert.deepStrictEqual(yield* scrolledTo(page), hidingFrameInView)
        // A frame beside the box goes to another site at the first notch: the scroll goes on to the box's end all
        // the same, as the world ends its listener on the document it listened on.
        yield* scroll("#leaving", 0, 1_200)
        const leaving = yield* logged(page)
        assert.strictEqual(yield* last("leaving"), "scrolled leaving 1200 0")
        // The second notch waited until the other site's page had loaded, as its 204 says, so the frame had gone
        // before the scroll's third notch and its last.
        assert.isAbove(leaving.indexOf("waited 204"), -1)
        assert.isBelow(leaving.indexOf("waited 204"), leaving.lastIndexOf("scrolled leaving 1200 0"))
        // A frame at the pointer whose document goes to another at the first notch, which keeps its window: at most
        // one notch reaches another box, since the new document's offsets are not the old one's.
        yield* scroll("#refreshing-frame", 0, 0)
        const refreshingInView = yield* scrolledTo(page)
        const beforeRefreshing = (yield* logged(page)).length
        yield* scroll("#refreshing-frame", 0, 1_200)
        // The new document came during the scroll, which it ended short of the ten notches asked once the frame
        // showed it. That can be before the document's last script runs, as here, where the line that logs
        // "refreshed" is sent half a second after the rest: a scroll does not wait for a frame's new document to
        // finish loading, so the test does.
        const refreshed = yield* untilLogged(page, "refreshed")
        assert.isBelow(refreshed.filter((line) => line === "wheel refreshing").length, 10)
        // One notch can reach another box before the wheel stops: the new document, or, should the notch come once
        // the frame shows the new document but before that document has a box, the page around the frame, one notch
        // down, where the page stays, since the scroll's closing step moves nothing while part of the frame is in
        // view. Never both, and never more than one: counted by the boxes that scrolled, as nothing rules out that the
        // new document's own listener for the wheel hears a notch whose scroll went to the page.
        const during = refreshed.slice(beforeRefreshing)
        assert.isAtMost(during.filter((line) => line === "wheel refreshed").length, 1)
        const pageAfter = yield* scrolledTo(page)
        const pageFurthest = furthestDown(during, refreshingInView.y)
        assert.strictEqual(pageAfter.x, refreshingInView.x)
        assert.include([refreshingInView.y, refreshingInView.y + 120], pageAfter.y)
        assert.isAtMost(pageFurthest, refreshingInView.y + 120)
        const newScrolled = during.some((line) => line.startsWith("scrolled refreshed "))
        const pageScrolled = pageFurthest > refreshingInView.y
        assert.isFalse(
          newScrolled && pageScrolled,
          `the new document scrolled, and so did the page, to ${pageFurthest - refreshingInView.y} px down`
        )
        // A quirks-mode frame with no scrolling element, whose viewport's range cannot be read: the notch that
        // moved it is its last, though it has 262 pixels to scroll, and no notch reaches the page.
        yield* scroll("#zoomed-frame", 0, 0)
        const zoomedInView = yield* scrolledTo(page)
        yield* scroll("#zoomed-frame", 0, 600)
        assert.strictEqual(
          (yield* logged(page)).find((line) => line.startsWith("zoomed scrolling element ")),
          "zoomed scrolling element none BackCompat"
        )
        assert.strictEqual(yield* last("zoomed"), "scrolled zoomed 120")
        assert.deepStrictEqual(yield* scrolledTo(page), zoomedInView)
        // A standards-mode frame whose root is zoomed to half, which its window and its root read alike: the
        // viewport scrolls to its 120 pixels' end, and no notch reaches the page.
        yield* scroll("#zoomed-standard-frame", 0, 0)
        const zoomedStandardInView = yield* scrolledTo(page)
        yield* scroll("#zoomed-standard-frame", 0, 600)
        assert.strictEqual(yield* last("zoomed-standard"), "scrolled zoomed-standard 120 120")
        assert.deepStrictEqual(yield* scrolledTo(page), zoomedStandardInView)
      })
  )

  it.effect(
    "tells a scroll's two outcomes apart by the page's frames, and refuses anything else",
    () =>
      Effect.sync(() => {
        const whole = ["scrolled box 120 0", "scrolled box 240 0", "scrolled box 360 0"]
        // Every notch, with every line.
        assert.strictEqual(
          scrollOutcome(whole, whole, { notches: [100, 200, 300], frames: drawn(400, 416), answered: 400 }),
          "whole"
        )
        // Fewer notches, with as many first lines, and no frame for 500 ms after the last, from before the answer.
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 1), whole, { notches: [100], frames: drawn(112, 612), answered: 700 }),
          "unseen"
        )
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 2), whole, { notches: [100, 200], frames: drawn(208, 708), answered: 800 }),
          "unseen"
        )
        // A frame 499 ms on, a stop whose frames all came in time, and a stretch that began only after the answer.
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 1), whole, { notches: [100], frames: drawn(112, 611), answered: 700 }),
          "refused"
        )
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 1), whole, { notches: [100], frames: drawn(800, 816), answered: 700 }),
          "refused"
        )
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 1), whole, { notches: [100], frames: drawn(704, 1300), answered: 700 }),
          "refused"
        )
        // Lines that are not the first ones, or not those of every notch.
        assert.strictEqual(
          scrollOutcome(whole.slice(1, 2), whole, { notches: [100], frames: drawn(112, 612), answered: 700 }),
          "refused"
        )
        assert.strictEqual(
          scrollOutcome(["scrolled box 120 0", "scrolled box 360 0", "scrolled box 240 0"], whole, {
            notches: [100, 200, 300],
            frames: drawn(400, 416),
            answered: 400
          }),
          "refused"
        )
        // Any other count: more lines than notches, fewer, no notch at all, and more notches than lines.
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 2), whole, { notches: [100], frames: drawn(112, 612), answered: 700 }),
          "refused"
        )
        assert.strictEqual(
          scrollOutcome(whole.slice(0, 1), whole, { notches: [100, 200], frames: drawn(208, 708), answered: 800 }),
          "refused"
        )
        assert.strictEqual(scrollOutcome([], whole, { notches: [], frames: drawn(0, 600), answered: 700 }), "refused")
        assert.strictEqual(
          scrollOutcome(whole, whole, { notches: [100, 200, 300, 350], frames: drawn(400, 416), answered: 400 }),
          "refused"
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "keeps the wheel to a box the page put under the pointer before its first notch, to the box's end",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-scrolling-more`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        const hand = yield* instant(page)
        const scroll = (y: number, dispatching?: Effect.Effect<void>) =>
          Input.scroll(hand, world, {
            x: Input.ScrollDistance.make(0),
            y: Input.ScrollDistance.make(y),
            notch: Input.WheelNotch.make(120),
            over: { selector: "#swapping" }
          }, dispatching)
        // The block in view, by a scroll of nothing, and its page's scroll logged, two frames on.
        yield* scroll(0)
        yield* twoFrames(world)
        // The page's own handler puts the box in at a wheel event of its own, once the scroll has read the boxes under
        // the pointer and just before its first notch: the second order of the case above, which a run there takes
        // only when the browser chooses the first notch's box late. The box is one the scroll did not see at its start.
        const swap = page.send("Runtime.evaluate", {
          expression: `document.getElementById("swapping").dispatchEvent(new WheelEvent("wheel")), 1`
        }).pipe(Effect.asVoid, Effect.orDie)
        const { lines, wholeOrUnseen } = yield* timedScroll(page, world, scroll(600, swap))
        // Each notch on the box, read a frame after it, to its end, or as far as a notch after which the page drew no
        // frame in time, as `scrollOutcome` says; and the page still.
        wholeOrUnseen(pageAndSwapped(lines), [
          "scrolled swapped 120 0",
          "scrolled swapped 240 0",
          "scrolled swapped 360 0",
          "scrolled swapped 480 0",
          "scrolled swapped 600 0"
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "lets one notch, and no more, reach the page around a frame whose new document has no box yet",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const page = yield* openPage
        yield* Page.navigate(page, `${server.origin}/input-unboxed`, { maxWait })
        const world = yield* IsolatedWorld.make(page)
        // With Humanize, the hand pauses after each read and before the next notch. This seed's first turn of the
        // finger is one notch, so the second comes after a pause between turns, of 250 to 600 milliseconds, by which
        // the frame shows its new document, with no box yet: the browser scrolls the page around the frame instead,
        // and the next read stops the wheel.
        const { inView, during } = yield* Effect.gen(function*() {
          const hand = yield* Input.makeHand(page, { humanize: true, world })
          const scroll = (y: number) =>
            Input.scroll(hand, world, {
              x: Input.ScrollDistance.make(0),
              y: Input.ScrollDistance.make(y),
              notch: Input.WheelNotch.make(120),
              over: { selector: "#unboxed-frame" }
            })
          yield* scroll(0)
          const scrolledInto = yield* scrolledTo(page)
          const before = (yield* logged(page)).length
          yield* scroll(1_200)
          return { inView: scrolledInto, during: (yield* logged(page)).slice(before) }
        }).pipe(Random.withSeed("unboxed-7"))
        // The frame's first document went before it had taken the ten notches asked.
        assert.isBelow(during.filter((line) => line === "wheel unboxed").length, 10)
        // One notch reached the page, which stays where it took it, since part of the frame is still in view; and no
        // more, however far the closing step would have brought the page back.
        const after = yield* scrolledTo(page)
        assert.strictEqual(after.x, inView.x)
        assert.strictEqual(furthestDown(during, inView.y), inView.y + 120)
        assert.strictEqual(after.y, inView.y + 120)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "scrolls sideways, and stops a box at its end",
    () =>
      Effect.gen(function*() {
        const { page } = yield* inputPage
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(500),
          y: Input.ScrollDistance.make(0),
          notch: Input.WheelNotch.make(100),
          over: { selector: "#wide" }
        })
        assert.strictEqual(
          (yield* logged(page)).findLast((line) => line.startsWith("scrolled wide")),
          "scrolled wide 500"
        )
        // The box's 2,000 pixels less its own 100.
        yield* Input.scroll(yield* instant(page), yield* IsolatedWorld.make(page), {
          x: Input.ScrollDistance.make(0),
          y: Input.ScrollDistance.make(5_000),
          notch: Input.WheelNotch.make(100),
          over: { selector: "#box" }
        })
        assert.strictEqual(
          (yield* logged(page)).findLast((line) => line.startsWith("scrolled box")),
          "scrolled box 1900"
        )
        assert.deepStrictEqual(yield* scrolledTo(page), { x: 0, y: 0 })
      })
  )
})
