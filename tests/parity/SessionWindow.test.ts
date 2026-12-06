// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, Schedule, Schema } from "effect"
import { createServer } from "node:http"
import { measuredWindows } from "../persona/Measured.ts"
import { linuxSessionsFor, measuredWindowSession, windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

const Geometry = Schema.Struct({
  screenX: Schema.Finite,
  screenY: Schema.Finite,
  outerWidth: Schema.Finite,
  outerHeight: Schema.Finite,
  innerWidth: Schema.Finite,
  innerHeight: Schema.Finite
})
const geometryExpression = "({ screenX, screenY, outerWidth, outerHeight, innerWidth, innerHeight })"

/**
 * A page that records its window in its first script, before the browser has
 * shown its widget, and can open a page of its own that reports its first
 * script's reading too. The opened page's first reading comes with the reply
 * that creates its window.
 */
const serve = Effect.fn("SessionWindow.serve")(function*() {
  const server = createServer((request, response) => {
    const resource = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    const script = resource === "/opened"
      ? `opener.postMessage(${geometryExpression}, location.origin)`
      : `window.first = ${geometryExpression};
window.readOpened = (features = "") => new Promise(resolve => {
  addEventListener("message", event => resolve(event.data), { once: true });
  open("/opened", "", features);
});
window.pointers = [];
addEventListener("mousedown", event => {
  pointers.push({
    x: event.clientX, y: event.clientY,
    offset: { x: event.screenX - event.clientX, y: event.screenY - event.clientY }
  });
});`
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      .end(`<!doctype html><body style="margin:0"><script>${script}</script>`)
  })
  const port = yield* listen(server)
  return `http://127.0.0.1:${port}/`
})

const evaluate = Effect.fn("SessionWindow.evaluate")(function*(page: Page.Page, expression: string) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  })
  assert.isUndefined(evaluation.exceptionDetails, expression)
  return evaluation.result.value
})

const readGeometry = Effect.fn("SessionWindow.readGeometry")(function*(
  page: Page.Page,
  expression: string = geometryExpression
) {
  return yield* Schema.decodeUnknownEffect(Geometry)(yield* evaluate(page, expression))
})

const measured = (id: string) => {
  const window = measuredWindows.find((candidate) => candidate.id === id)
  if (window === undefined) return assert.fail(`no measured window ${id}`)
  return window
}

/** Opens a page in a new Session's BrowserContext, at the probe page. */
const openSession = Effect.fn("SessionWindow.openSession")(function*(
  connection: Connection.Connection,
  url: string,
  session: BrowserContext.SessionSettings
) {
  const page = yield* Page.open(yield* BrowserContext.make(connection, { session }))
  yield* Page.navigate(page, `${url}?persona=${session.persona.id}`, { maxWait: "15 seconds" })
  return page
})

const versionOf = Effect.fn("SessionWindow.versionOf")(function*(connection: Connection.Connection) {
  const { product } = yield* connection.send("Browser.getVersion", {})
  return product.slice(product.indexOf("/") + 1)
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Session window", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  it.effect(
    "each Session's window reaches its page's first script and the pages it opens, without changing the regular profile",
    () =>
      Effect.gen(function*() {
        const connection = yield* launch()
        const url = yield* serve()
        const regular = yield* openRegularPage(connection, url)
        const baseline = yield* readGeometry(regular)
        const version = yield* versionOf(connection)
        // Each Session's tab is a new navigation's first page, whose widget
        // Chrome shows only once it commits.
        yield* Effect.forEach(measuredWindows, (window) =>
          Effect.gen(function*() {
            const page = yield* openSession(connection, url, measuredWindowSession(version, window))
            assert.deepStrictEqual(yield* readGeometry(page, "window.first"), window.geometry, `${window.id} first`)
            assert.deepStrictEqual(yield* readGeometry(page), window.geometry, window.id)
            assert.deepStrictEqual(
              yield* readGeometry(page, "window.readOpened()"),
              window.geometry,
              `${window.id} opened`
            )
          }).pipe(Effect.scoped), { concurrency: "unbounded" })
        assert.deepStrictEqual(yield* readGeometry(regular), baseline)
      }).pipe(Effect.scoped)
  )

  it.effect("a popup a Session's page opens stays in the Session's window, not the host's", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serve()
      // Headless Chromium gives a popup the host's screen whatever size the
      // page asks for; a popup window's own frame is not measured on Windows.
      const window = measured("measured-150-normal-1581")
      const page = yield* openSession(connection, url, measuredWindowSession(yield* versionOf(connection), window))
      assert.deepStrictEqual(
        yield* readGeometry(page, "window.readOpened('popup,width=500,height=400')"),
        window.geometry
      )
    }).pipe(Effect.scoped))

  it.effect("input events reach the whole Session page, with screen positions from its place on the screen", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serve()
      const version = yield* versionOf(connection)
      // The page's top left on the screen: the client area's, below Chrome's
      // 87-pixel toolbars. A maximized window's client area is the work area;
      // a restored one's starts after its 11-pixel frame at 150%, 809 device
      // pixels in, which round to 539. The 100% page is 2560x1465, larger
      // than the headless host's 1920x1080 window, so the last click there
      // lands beyond it.
      for (
        const [id, offset, points] of [
          ["measured-100-maximized", { x: 0, y: 87 }, [[300, 200], [2400, 1300]]],
          ["measured-150-normal-1581", { x: 539, y: 12 + 87 }, [[300, 200]]]
        ] as const
      ) {
        const page = yield* openSession(connection, url, measuredWindowSession(version, measured(id)))
        for (const [x, y] of points) {
          for (const type of ["mousePressed", "mouseReleased"] as const) {
            yield* page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
          }
        }
        assert.deepStrictEqual(
          yield* evaluate(page, "window.pointers"),
          points.map(([x, y]) => ({ x, y, offset })),
          id
        )
      }
    }).pipe(Effect.scoped))

  it.effect("a page the browser takes out of fullscreen returns to its Session's window", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serve()
      const window = measured("measured-150-maximized")
      const page = yield* openSession(connection, url, measuredWindowSession(yield* versionOf(connection), window))
      const settled =
        `(async () => { await new Promise(resolve => setTimeout(resolve, 500)); return ${geometryExpression} })()`
      yield* evaluate(page, "document.documentElement.requestFullscreen()")
      assert.deepStrictEqual(yield* readGeometry(page, settled), window.fullscreen)
      // Escape makes the browser leave fullscreen before it tells the page.
      for (const type of ["rawKeyDown", "keyUp"] as const) {
        yield* page.send("Input.dispatchKeyEvent", {
          type,
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27
        })
      }
      assert.deepStrictEqual(yield* readGeometry(page, settled), window.geometry)
      assert.isFalse(yield* evaluate(page, "document.fullscreenElement !== null"))
    }).pipe(Effect.scoped))

  it.effect("a restored window lays out the same whatever scale Windows was signed in at", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serve()
      const version = yield* versionOf(connection)
      // Chrome takes the sign-in scale's frame off a maximized window only,
      // so a restored window needs no measurement of it. The measured window
      // was signed in at 150%; the others are signed in at 200% and at the
      // display's own scale.
      const window = measured("measured-100-normal")
      const session = measuredWindowSession(version, window)
      const { systemScale: _signedInAt150, ...ownScale } = session.persona.display
      const signedIn = (suffix: string, display: BrowserContext.SessionSettings["persona"]["display"]) => ({
        ...session,
        persona: { ...session.persona, id: `${session.persona.id}-${suffix}`, display }
      })
      for (
        const current of [
          session,
          signedIn("signed-in-at-200", { ...session.persona.display, systemScale: 2 }),
          signedIn("signed-in-at-100", ownScale)
        ]
      ) {
        const page = yield* openSession(connection, url, current)
        assert.deepStrictEqual(yield* readGeometry(page), window.geometry, current.persona.id)
      }
    }).pipe(Effect.scoped))

  it.effect("DevTools device metrics still override a Session's page, and clearing them restores it", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serve()
      const window = measured("measured-125-maximized")
      const page = yield* openSession(connection, url, measuredWindowSession(yield* versionOf(connection), window))
      yield* page.send("Emulation.setDeviceMetricsOverride", {
        width: 800,
        height: 600,
        deviceScaleFactor: 1,
        mobile: false
      })
      const overridden = yield* readGeometry(page)
      assert.strictEqual(overridden.innerWidth, 800)
      assert.strictEqual(overridden.innerHeight, 600)
      yield* page.send("Emulation.clearDeviceMetricsOverride", {})
      // Clearing emulation can answer before the renderer gets its restored
      // visual properties.
      const restored = yield* readGeometry(page).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("50 millis"),
          until: (geometry) => geometry.innerWidth !== overridden.innerWidth
        }),
        Effect.timeout(browserEventBound)
      )
      assert.deepStrictEqual(restored, window.geometry)
    }).pipe(Effect.scoped))

  for (
    const { name, change, reason } of [
      {
        name: "a restored Windows window at a scale whose frame is not measured",
        change: (persona: BrowserContext.SessionSettings["persona"]) => ({
          ...persona,
          display: { ...persona.display, devicePixelRatio: 1.75 },
          window: { state: "normal", bookmarksBar: false, x: 100, y: 100, width: 1600, height: 1000 } as const
        }),
        reason: "display/devicePixelRatio: Chrome's window frame on Windows is measured at 100%, 125% and 150% only"
      },
      {
        name: "a maximized window signed in at a scale whose frame is not measured",
        change: (persona: BrowserContext.SessionSettings["persona"]) => ({
          ...persona,
          display: { ...persona.display, systemScale: 2 }
        }),
        reason: "display/systemScale: Chrome's window frame on Windows is measured at 100%, 125% and 150% only"
      },
      {
        name: "a window too small for Chrome's toolbars",
        change: (persona: BrowserContext.SessionSettings["persona"]) => ({
          ...persona,
          window: { state: "normal", bookmarksBar: true, x: 0, y: 0, width: 600, height: 120 } as const
        }),
        reason: "window: leaves no room for the page below Chrome's toolbars"
      }
    ]
  ) {
    it.effect(`${name} refuses before allocation and preserves the regular window`, () =>
      Effect.gen(function*() {
        const connection = yield* launch()
        const url = yield* serve()
        const regular = yield* openRegularPage(connection, url)
        const native = yield* readGeometry(regular)
        const session = windowsSession(yield* versionOf(connection))
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", { persona: change(session.persona) }).pipe(
          Effect.flip
        )
        assert.strictEqual(error.message, reason)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
        assert.deepStrictEqual(yield* readGeometry(regular), native)
      }).pipe(Effect.scoped))
  }

  it.effect("refuses a Linux Persona whose window or screen Chrome on Linux was not measured in, without room for the page, or with the compositor's work area missing under Wayland, held under X11 or larger than the screen, before allocation", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const sessions = linuxSessionsFor(yield* versionOf(connection))
      const { persona } = sessions.find((session) => session.persona.linuxDesktop?.displayServer === "wayland")!
      const x11 = sessions.find((session) => session.persona.linuxDesktop?.displayServer === "x11")!.persona
      const restored = { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 1050, height: 844 } as const
      const cases = [
        {
          name: "a maximized window under Wayland without the compositor's work area",
          persona: { ...persona, window: { state: "maximized", bookmarksBar: false } as const },
          reason:
            "linuxDesktop/waylandWorkArea: a maximized window under Wayland fills the compositor's work area, which the Persona must hold"
        },
        {
          name: "the compositor's work area under X11",
          persona: { ...x11, linuxDesktop: { ...x11.linuxDesktop!, waylandWorkArea: { width: 1854, height: 1048 } } },
          reason: "linuxDesktop/waylandWorkArea: under X11 the display holds the work area"
        },
        {
          name: "a compositor's work area larger than the screen",
          persona: {
            ...persona,
            window: { state: "maximized", bookmarksBar: false } as const,
            linuxDesktop: {
              ...persona.linuxDesktop!,
              waylandWorkArea: { width: persona.display.width + 1, height: persona.display.height }
            }
          },
          reason: "linuxDesktop/waylandWorkArea: lies outside the screen"
        },
        {
          name: "a maximized window under X11 at a scale it was not measured at",
          persona: {
            ...x11,
            display: { ...x11.display, devicePixelRatio: 2 },
            window: { state: "maximized", bookmarksBar: false } as const
          },
          reason: "display/devicePixelRatio: Chrome's maximized window under X11 is measured at a scale of 1 only"
        },
        {
          name: "the bookmarks bar",
          persona: { ...persona, window: { ...restored, bookmarksBar: true } },
          reason: "window/bookmarksBar: Chrome's bookmarks bar on Linux is not measured"
        },
        {
          name: "a frame too short for what lies below the page",
          persona: {
            ...persona,
            window: restored,
            linuxDesktop: { ...persona.linuxDesktop!, frame: { width: 24, height: 14 } }
          },
          reason: "linuxDesktop/frame: is shorter than Chrome's frame below the page"
        },
        {
          name: "a frame of an odd width",
          persona: {
            ...persona,
            window: restored,
            linuxDesktop: { ...persona.linuxDesktop!, frame: { width: 25, height: 112 } }
          },
          reason: "linuxDesktop/frame: Chrome's frame on Linux is measured with sides of equal, nonzero width only"
        },
        {
          name: "a work area under Wayland",
          persona: {
            ...persona,
            window: restored,
            display: { ...persona.display, availableHeight: 832, availableTop: 32 }
          },
          reason: "display: Chrome under Wayland reports no work area, so its whole screen is available"
        },
        {
          name: "X11 at a scale it was not measured at",
          persona: { ...x11, display: { ...x11.display, devicePixelRatio: 1.25 } },
          reason: "display/devicePixelRatio: Chrome's window under X11 is measured at scales 1 and 2 only"
        },
        {
          name: "a window no larger than its frame",
          persona: { ...persona, window: { ...restored, width: 24, height: 112 } },
          reason: "window: leaves no room for the page inside Chrome's frame"
        }
      ] satisfies ReadonlyArray<{ name: string; persona: BrowserContext.SessionSettings["persona"]; reason: string }>
      for (const { name, persona: refused, reason } of cases) {
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", { persona: refused }).pipe(Effect.flip)
        assert.strictEqual(error.message, reason, name)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before, name)
      }
    }).pipe(Effect.scoped))
})
