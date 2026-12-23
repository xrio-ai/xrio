// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Clock, Effect, Option, Schedule } from "effect"
import { createServer } from "node:http"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import type { Channel } from "../src/Connection.ts"
import { CdpTargetGone } from "../src/Errors.ts"
import * as IsolatedWorld from "../src/IsolatedWorld.ts"
import * as Page from "../src/Page.ts"

// The reads of a page's current document whose page takes away, between two
// of a read's commands, the document or an element the second names by the
// id the first gave: each is made again on the document as it is then.

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const maxWait = "10 seconds"

/** An element drawn 300 by 100 pixels, of the class `read`. */
const drawn = (text: string) => `<p class="read" style="width: 300px; height: 100px; margin: 0">${text}</p>`

/** A frame as large as the viewport, at `source`. */
const fillingFrame = (source: string) =>
  `<iframe id="filling" src="${source}" style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0"></iframe>`

/** An element drawn transparent, of the class `clear`, in a corner the frame's hit tests leave alone. */
const clear = `<div class="clear" style="opacity: 0; position: fixed; left: 0; top: 0; width: 8px; height: 8px"></div>`

/**
 * A list beside the element read, rendered again in task after task once
 * `start` has begun it, its count of renders on it.
 */
function listPage(start: string) {
  return `<!doctype html>${drawn("The element")}<ul id="list" data-renders="0"></ul><script>onmessage = () => {`
    + `const list = document.getElementById("list"); list.dataset.renders = Number(list.dataset.renders) + 1;`
    + `list.innerHTML = "<li>One</li><li>Two</li><li>Three</li>"; postMessage(0) }; ${start}</script>`
}

const pages: Readonly<Record<string, string>> = {
  "/document": `<!doctype html><title>A document</title>${drawn("The first document")}`,
  "/element": `<!doctype html>${drawn("The element")}`,
  "/transparent": `<!doctype html>${drawn("The element")}${clear}`,
  "/shell": `<!doctype html>${fillingFrame("/framed")}${clear}`,
  "/framed": "<!doctype html><p>The frame's document</p>",
  "/framed-next": "<!doctype html><p>The frame's next document</p>",
  "/list": listPage("postMessage(0)"),
  "/list-later": listPage(`document.addEventListener("start", () => postMessage(0))`)
}

/**
 * A site at 127.0.0.1 that serves `pages`, at `/document?n=<n>` the `n`th
 * document the page goes on to, and at `/framed?n=<n>` the `n`th its frame
 * goes on to.
 */
const makeSite = Effect.gen(function*() {
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const created = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1")
        const n = url.searchParams.get("n")
        const page = n === null
          ? pages[url.pathname]
          : url.pathname === "/document"
          ? `<!doctype html><title>Document ${n}</title>${drawn(`Document ${n}`)}`
          : url.pathname === "/framed"
          ? `<!doctype html><p>The frame's document ${n}</p>`
          : undefined
        response.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html" }).end(page ?? "")
      })
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)))
    }),
    (running) =>
      Effect.callback<void>((resume) => {
        running.closeAllConnections()
        running.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") return yield* Effect.die("The site has no port")
  return `http://127.0.0.1:${address.port}`
})

/** Launches a browser and opens a page at `path` of a new site, with the site's origin. */
const openAt = (path: string) =>
  Effect.gen(function*() {
    const origin = yield* makeSite
    const { connection } = yield* Browser.launch({
      executablePath: executablePath ?? "",
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    yield* Page.navigate(page, `${origin}${path}`, { maxWait })
    return { origin, page }
  })

/**
 * The page, as a channel on which, once the browser has answered a command
 * that `after` names, up to `times` times, the page does `act`, told how
 * many times it has, before the read goes on: past the two tries a read once
 * had of a refusal, unless `times` says otherwise.
 */
const actingAfter = (
  page: Page.Page,
  after: (method: string, params: unknown) => boolean,
  act: (time: number) => Effect.Effect<unknown, unknown>,
  times = 3
): Page.Page => {
  let acted = 0
  const send: Page.Page["send"] = (method, ...args) =>
    Effect.gen(function*() {
      const answer = yield* page.send(method, ...args)
      if (acted < times && after(method, args[0])) {
        acted += 1
        yield* Effect.orDie(act(acted))
      }
      return answer
    })
  return { ...page, send }
}

/** The page goes on to its `n`th document. */
const replacesDocument = (page: Page.Page, origin: string) => (n: number) =>
  Page.navigate(page, `${origin}/document?n=${n}`, { maxWait })

/** The page takes the first element `selector` matches out of its document and puts a copy in its place. */
const replacesElement = (world: IsolatedWorld.IsolatedWorld, selector: string) => () =>
  world.evaluate(
    `(() => { const old = document.querySelector(${
      JSON.stringify(selector)
    }); old.replaceWith(old.cloneNode(true)) })()`
  )

/** Whether a command's parameters name this computed style, as a `DOM.getNodesForSubtreeByStyle` does. */
const asksForStyle = (params: unknown, name: string) => JSON.stringify(params).includes(`"name":"${name}"`)

const firstDrawn = [{ width: 300, height: 100 }]

/**
 * The frame that fills the shell, read through `acting`, made of the page,
 * `readAgain` told what the page took away each time the frame's finding or
 * read is made again.
 */
const fillingFrameOf = (
  page: Page.Page,
  acting: (page: Page.Page) => Page.Page,
  readAgain?: (taken: Page.TakenAway) => Effect.Effect<void>,
  frameTarget: (frameId: string) => Effect.Effect<Channel | undefined> = () => Effect.undefined
) =>
  Effect.gen(function*() {
    const snapshot = yield* Page.observeDocument(page)
    const { navigation } = yield* Page.readDocument(page, snapshot)
    return yield* Page.readFillingFrame(
      acting(page),
      snapshot,
      navigation,
      frameTarget,
      readAgain === undefined ? {} : { readAgain }
    )
  })

/** Until the page's frame holds `path`, by its frame tree. */
const frameLoaded = (page: Page.Page, origin: string, path: string) =>
  page.send("Page.getFrameTree").pipe(
    Effect.repeat({
      until: ({ frameTree }) => frameTree.childFrames?.[0]?.frame.url === `${origin}${path}`,
      schedule: Schedule.spaced("20 millis")
    }),
    Effect.timeout("5 seconds")
  )

/** Until the page's frame holds `/framed-next`, by its frame tree. */
const framedNextLoaded = (page: Page.Page, origin: string) => frameLoaded(page, origin, "/framed-next")

/** A command of a target that has gone, as the browser refuses it then. */
const sentToGone: Channel["send"] = (method, ..._args) => Effect.fail(new CdpTargetGone({ method }))

/** A target of the page's, as a channel whose every command fails as the target goes. */
const targetGone = (target: Page.Page): Channel => ({ ...target, send: sentToGone })

/** Now, on the monotonic clock in milliseconds, as `Page.TakenAway` times what was taken away. */
const nowMs = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))

/**
 * The page, as a channel on which the frame tree asked for just after the
 * browser refused a frame's owner is answered `heldMs` later, as while the
 * page runs a long task; `refusedAt` gives when the last such refusal came.
 */
const holdingAfterRefusedOwner = (page: Page.Page, heldMs: number) => {
  const refused = { atMs: 0, held: false }
  const send: Page.Page["send"] = (method, ...args) =>
    Effect.gen(function*() {
      if (refused.held && method === "Page.getFrameTree") {
        refused.held = false
        yield* Effect.sleep(heldMs)
      }
      return yield* page.send(method, ...args).pipe(
        Effect.tapError(() =>
          method === "DOM.getFrameOwner"
            ? Effect.map(nowMs, (atMs) => Object.assign(refused, { atMs, held: true }))
            : Effect.void
        )
      )
    })
  return { channel: { ...page, send }, refusedAt: () => refused.atMs }
}

/** The page puts a frame at `/framed-next` in place of its filling frame, and the new frame's document loads. */
const replacesFrame = (page: Page.Page, world: IsolatedWorld.IsolatedWorld, origin: string) => () =>
  Effect.gen(function*() {
    yield* replacesElement(world, "#filling")()
    yield* world.evaluate(`document.querySelector("#filling").src = "/framed-next"`)
    yield* framedNextLoaded(page, origin)
  })

layer(NodeServices.layer, { excludeTestServices: true })("A read on the page's current document", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "reads the HTML of the document the page went on to between the document's node and its HTML",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/document")
        const acting = actingAfter(page, (method) => method === "DOM.getDocument", replacesDocument(page, origin))
        // `DOM.getOuterHTML`, by the id of a document the page has left, is refused each time.
        assert.include(yield* Page.content(acting), "Document 3")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "matches a selector in the document the page went on to between the document's node and the query",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/document")
        const acting = actingAfter(page, (method) => method === "DOM.getDocument", replacesDocument(page, origin))
        // `DOM.querySelector`, by the id of a document the page has left.
        assert.isTrue(yield* Page.hasSelector(acting, ".read"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "measures the elements of the document the page went on to between the document's node and the query",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/document")
        const acting = actingAfter(page, (method) => method === "DOM.getDocument", replacesDocument(page, origin))
        // `DOM.querySelectorAll`, by the id of a document the page has left.
        assert.deepStrictEqual(yield* Page.drawnSizes(acting, ".read"), firstDrawn)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the box of the element the page put in place of the one matched, before its box was read",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/element")
        const world = yield* IsolatedWorld.make(page)
        // `DOM.getBoxModel`, by the id of an element the page has taken out: through a single match, and through all.
        const single = actingAfter(page, (method) => method === "DOM.querySelector", replacesElement(world, ".read"))
        assert.isTrue(yield* Page.isVisible(single, ".read"))
        const all = actingAfter(page, (method) => method === "DOM.querySelectorAll", replacesElement(world, ".read"))
        assert.deepStrictEqual(yield* Page.drawnSizes(all, ".read"), firstDrawn)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the visibility of the element the page put in place of the one matched, once its box was read",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/element")
        const world = yield* IsolatedWorld.make(page)
        // `DOM.getNodesForSubtreeByStyle`, by the id of an element the page has taken out.
        const acting = actingAfter(page, (method) => method === "DOM.getBoxModel", replacesElement(world, ".read"))
        assert.isTrue(yield* Page.isVisible(acting, ".read"))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds the transparent elements of the document the page went on to once the elements' boxes were read",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/document")
        // `DOM.getNodesForSubtreeByStyle` for `opacity`, by the id of a document the page has left.
        const acting = actingAfter(
          page,
          (method, params) => method === "DOM.getNodesForSubtreeByStyle" && asksForStyle(params, "visibility"),
          replacesDocument(page, origin)
        )
        assert.deepStrictEqual(yield* Page.drawnSizes(acting, ".read"), firstDrawn)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "looks within the transparent element the page put in place of the one found transparent",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/transparent")
        const world = yield* IsolatedWorld.make(page)
        // `DOM.querySelectorAll`, by the id of a transparent element the page has taken out.
        const acting = actingAfter(
          page,
          (method, params) => method === "DOM.getNodesForSubtreeByStyle" && asksForStyle(params, "opacity"),
          replacesElement(world, ".clear")
        )
        assert.deepStrictEqual(yield* Page.drawnSizes(acting, ".read"), firstDrawn)
      })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("A read of the frame that fills the page", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "finds the frame again once the page took out a transparent element it was reading",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // `DOM.describeNode`, by the id of a transparent element the page has taken out.
        const found = yield* fillingFrameOf(page, (channel) =>
          actingAfter(
            channel,
            (method, params) => method === "DOM.getNodesForSubtreeByStyle" && asksForStyle(params, "opacity"),
            replacesElement(world, ".clear"),
            1
          ))
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's document")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds the frame the page put in place of the filling frame once its owner was read",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // The frame read is in neither frame tree once its owner was found: found again, not read as no frame.
        const found = yield* fillingFrameOf(page, (channel) =>
          actingAfter(
            channel,
            (method) => method === "DOM.getFrameOwner",
            replacesFrame(page, world, origin),
            1
          ))
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") {
          return
        }
        assert.include(found.frame.html, "The frame's next document")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds the frame the page put in place of the filling frame between the hit tests that look for it",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // After the first hit names the first frame, the next names one the frame tree read before the hits lacks.
        const found = yield* fillingFrameOf(page, (channel) =>
          actingAfter(
            channel,
            (method) => method === "DOM.getNodeForLocation",
            replacesFrame(page, world, origin),
            1
          ))
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's next document")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds the frame the page puts back once a hit test met none in its place",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // The page takes its frame out after the first hit, so that the second meets none, and puts a new one in
        // after the second, as a page that mounts its frame again does.
        const remounts = (time: number) =>
          time === 1
            ? world.evaluate(`document.querySelector("#filling").remove()`)
            : Effect.gen(function*() {
              yield* world.evaluate(
                `document.body.insertAdjacentHTML("afterbegin", ${JSON.stringify(fillingFrame("/framed-next"))})`
              )
              yield* framedNextLoaded(page, origin)
            })
        const found = yield* fillingFrameOf(page, (channel) =>
          actingAfter(channel, (method) => method === "DOM.getNodeForLocation", remounts, 2))
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") {
          return
        }
        assert.include(found.frame.html, "The frame's next document")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds the frame again as often as the page replaces it as it is read",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // Three times, past the three reads of a frame's document: the frame is replaced once its owner is read.
        const found = yield* fillingFrameOf(page, (channel) =>
          actingAfter(
            channel,
            (method) => method === "DOM.getFrameOwner",
            replacesFrame(page, world, origin),
            3
          ))
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's next document")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "finds the frame the page put in place of the filling frame before its owner was read",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // `DOM.getFrameOwner`, by the id of a frame the page has taken away, after the last of the hit tests.
        let hits = 0
        const found = yield* fillingFrameOf(page, (channel) =>
          actingAfter(
            channel,
            (method) => method === "DOM.getNodeForLocation" && ++hits === 9,
            replacesFrame(page, world, origin),
            1
          ))
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's next document")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "times the filling frame's loss as its owner is refused, not once the frame trees confirm it",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // The frame replaced after the last hit test, so that its owner is refused and the frame trees, asked next,
        // held for 300 ms, confirm it gone.
        let hits = 0
        const holding = holdingAfterRefusedOwner(page, 300)
        const told: Array<Page.TakenAway> = []
        const found = yield* fillingFrameOf(
          holding.channel,
          (channel) =>
            actingAfter(
              channel,
              (method) => method === "DOM.getNodeForLocation" && ++hits === 9,
              replacesFrame(page, world, origin),
              1
            ),
          (taken) => Effect.sync(() => told.push(taken))
        )
        assert.strictEqual(found._tag, "Read")
        assert.deepStrictEqual(told.map(({ what }) => what), ["element"])
        assert.isBelow((told[0]?.atMs ?? Infinity) - holding.refusedAt(), 150)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "times a page that went on once its filling frame was found as the frame's owner is refused, not once the frame trees confirm it",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        // The page goes on after the last hit test, so that the frame's owner is refused and the frame trees, asked
        // next, held for 300 ms, confirm the frame gone.
        let hits = 0
        const holding = holdingAfterRefusedOwner(page, 300)
        const told: Array<Page.TakenAway> = []
        const found = yield* fillingFrameOf(
          holding.channel,
          (channel) =>
            actingAfter(
              channel,
              (method) => method === "DOM.getNodeForLocation" && ++hits === 9,
              replacesDocument(page, origin),
              1
            ),
          (taken) => Effect.sync(() => told.push(taken))
        )
        assert.strictEqual(found._tag, "MovedOn")
        // Told once, as the page's document, the frame having gone with it.
        assert.deepStrictEqual(told.map(({ what }) => what), ["document"])
        assert.isBelow((told[0]?.atMs ?? Infinity) - holding.refusedAt(), 150)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "looks for the filling frame no more once the page went on as the frame's transparency was read",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        // The page goes on once the elements drawn transparent have been asked for, so that the next command, which
        // names one of them, is refused, and the finding would be made again on the document the page went on to.
        let moved = false
        let hitsAfter = 0
        const counting = (channel: Page.Page): Page.Page => {
          const send: Page.Page["send"] = (method, ...args) =>
            Effect.suspend(() => {
              if (moved && method === "DOM.getNodeForLocation") hitsAfter += 1
              return channel.send(method, ...args)
            })
          return { ...channel, send }
        }
        const told: Array<Page.TakenAway["what"]> = []
        const found = yield* fillingFrameOf(
          page,
          (channel) =>
            counting(actingAfter(
              channel,
              (method, params) => method === "DOM.getNodesForSubtreeByStyle" && asksForStyle(params, "opacity"),
              (n) =>
                Effect.tap(replacesDocument(page, origin)(n), () =>
                  Effect.sync(() => {
                    moved = true
                  })),
              1
            )),
          (taken) =>
            Effect.sync(() => {
              told.push(taken.what)
            })
        )
        assert.deepStrictEqual([found._tag, told, hitsAfter], ["MovedOn", ["document"], 0])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the filling frame no more once the page went on just before the read waited to read it again",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // The frame goes on to its next document twice, once its HTML is read; the second time, the page goes on
        // too, as the read is told of it, just before it waits to read the frame again.
        const goesOn = (time: number) =>
          Effect.gen(function*() {
            yield* world.evaluate(`document.querySelector("#filling").src = "/framed?n=${time}"`)
            yield* frameLoaded(page, origin, `/framed?n=${time}`)
          })
        let moved = false
        let sentAfter = 0
        const counting = (channel: Page.Page): Page.Page => {
          const send: Page.Page["send"] = (method, ...args) =>
            Effect.suspend(() => {
              if (moved) sentAfter += 1
              return channel.send(method, ...args)
            })
          return { ...channel, send }
        }
        const told: Array<Page.TakenAway["what"]> = []
        const found = yield* fillingFrameOf(
          page,
          (channel) => counting(actingAfter(channel, (method) => method === "DOM.getOuterHTML", goesOn, 2)),
          (taken) =>
            Effect.gen(function*() {
              told.push(taken.what)
              if (told.length !== 2) return
              yield* Effect.orDie(replacesDocument(page, origin)(1))
              moved = true
            })
        )
        // The frame's two documents, then the page's, told as the read ends; no command of the frame's after.
        assert.deepStrictEqual([found._tag, told, sentAfter], ["MovedOn", ["document", "document", "document"], 0])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the frame again when its own target goes as its loader is first read",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/shell")
        // The first read of the frame's loader, after the hit tests found it, meets a frame tree without it, as for a
        // frame in a process of its own, whose target then goes as it is asked, as when the page replaced the frame.
        let trees = 0
        const elsewhere = (channel: Page.Page): Page.Page => {
          const send: Page.Page["send"] = (method, ...args) =>
            Effect.tap(channel.send(method, ...args), (answer: unknown) =>
              Effect.sync(() => {
                if (method !== "Page.getFrameTree" || ++trees !== 2) return
                if (typeof answer !== "object" || answer === null || !("frameTree" in answer)) return
                if (typeof answer.frameTree === "object" && answer.frameTree !== null) {
                  Reflect.deleteProperty(answer.frameTree, "childFrames")
                }
              }))
          return { ...channel, send }
        }
        let asked = 0
        const found = yield* fillingFrameOf(
          page,
          elsewhere,
          undefined,
          () => Effect.sync(() => (++asked === 1 ? targetGone(page) : undefined))
        )
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's document")
        assert.strictEqual(asked, 1)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the frame's document again as often as the frame goes on to another as it is read",
    () =>
      Effect.gen(function*() {
        const { origin, page } = yield* openAt("/shell")
        const world = yield* IsolatedWorld.make(page)
        // Three times, past the three reads a frame's document once had: the frame goes on to its next document once
        // its HTML is read, before its loader is read again.
        const goesOn = (time: number) =>
          Effect.gen(function*() {
            yield* world.evaluate(`document.querySelector("#filling").src = "/framed?n=${time}"`)
            yield* frameLoaded(page, origin, `/framed?n=${time}`)
          })
        const told: Array<Page.TakenAway> = []
        const found = yield* fillingFrameOf(
          page,
          (channel) => actingAfter(channel, (method) => method === "DOM.getOuterHTML", goesOn, 3),
          (taken) => Effect.sync(() => told.push(taken))
        )
        assert.strictEqual(found._tag, "Read")
        if (found._tag !== "Read") return
        assert.include(found.frame.html, "The frame's document 3")
        assert.deepStrictEqual(told.map(({ what }) => what), ["document", "document", "document"])
      })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("A read once done", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "lets go of the nodes it named, so that a page that goes on changing their parents sends nothing for it",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/list")
        const world = yield* IsolatedWorld.make(page)
        const renders = Effect.map(
          world.evaluate("Number(document.getElementById('list').dataset.renders)"),
          (count) => Number(Option.getOrElse(count, () => 0))
        )
        const events = new Map<string, number>()
        yield* page.observe(
          ["DOM.childNodeRemoved", "DOM.childNodeInserted", "DOM.childNodeCountUpdated", "DOM.setChildNodes"],
          ({ method }) => {
            events.set(method, (events.get(method) ?? 0) + 1)
          }
        )
        // The query binds the element read and its parent's children, the list among them.
        assert.deepStrictEqual(yield* Page.drawnSizes(page, ".read"), firstDrawn)
        // Read after the read's `DOM.disable`, which the browser handles first, as it handles a channel's commands in
        // the order they come: the events the page sent before it, which may come after the read, have come by then.
        const before = yield* renders
        events.clear()
        yield* Effect.sleep("500 millis")
        assert.isAbove((yield* renders) - before, 100)
        assert.deepStrictEqual([...events], [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "lets go of the nodes it named, so that a page that begins changing their parents only after it sends nothing",
    () =>
      Effect.gen(function*() {
        const { page } = yield* openAt("/list-later")
        const world = yield* IsolatedWorld.make(page)
        const renders = Effect.map(
          world.evaluate("Number(document.getElementById('list').dataset.renders)"),
          (count) => Number(Option.getOrElse(count, () => 0))
        )
        const events = new Map<string, number>()
        yield* page.observe(
          ["DOM.childNodeRemoved", "DOM.childNodeInserted", "DOM.childNodeCountUpdated", "DOM.setChildNodes"],
          ({ method }) => {
            events.set(method, (events.get(method) ?? 0) + 1)
          }
        )
        // The query binds the element read and its parent's children, the list among them, which the page leaves
        // alone until the read has ended.
        assert.deepStrictEqual(yield* Page.drawnSizes(page, ".read"), firstDrawn)
        assert.strictEqual(yield* renders, 0)
        events.clear()
        yield* world.evaluate(`document.dispatchEvent(new Event("start"))`)
        yield* Effect.sleep("500 millis")
        assert.isAbove(yield* renders, 100)
        assert.deepStrictEqual([...events], [])
      })
  )
})
