// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer, type IncomingHttpHeaders } from "node:http"
import { linuxSessionsFor, screenIdentitySessionsFor, screenSessionsFor, windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { launch, type Launched } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { personasHere, skipUnless, withoutPersonas } from "./Skips.ts"

const Reading = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  availableWidth: Schema.Finite,
  availableHeight: Schema.Finite,
  availableLeft: Schema.Finite,
  availableTop: Schema.Finite,
  colorDepth: Schema.Finite,
  pixelDepth: Schema.Finite,
  devicePixelRatio: Schema.Finite,
  colorGamuts: Schema.Array(Schema.String),
  highDynamicRange: Schema.Boolean,
  deviceSizeMatches: Schema.Boolean,
  resolutionMatches: Schema.Boolean,
  colorBits: Schema.Finite,
  orientation: Schema.String,
  angle: Schema.Finite,
  extended: Schema.Boolean,
  nativeGetters: Schema.Boolean
})
const Report = Schema.Struct({ page: Reading, frame: Reading, popup: Reading })
const Viewport = Schema.Struct({ width: Schema.Finite, height: Schema.Finite })
const DetailedScreen = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  availableWidth: Schema.Finite,
  availableHeight: Schema.Finite,
  availableLeft: Schema.Finite,
  availableTop: Schema.Finite,
  colorDepth: Schema.Finite,
  pixelDepth: Schema.Finite,
  devicePixelRatio: Schema.Finite,
  left: Schema.Finite,
  top: Schema.Finite,
  label: Schema.String,
  internal: Schema.Boolean,
  primary: Schema.Boolean
})
const Details = Schema.Struct({
  extended: Schema.Boolean,
  screens: Schema.Array(DetailedScreen),
  current: DetailedScreen
})
const probe = `function readDisplay() {
  const getter = Object.getOwnPropertyDescriptor(Screen.prototype, "width").get;
  return {
    width: screen.width, height: screen.height,
    availableWidth: screen.availWidth, availableHeight: screen.availHeight,
    availableLeft: screen.availLeft, availableTop: screen.availTop,
    colorDepth: screen.colorDepth, pixelDepth: screen.pixelDepth, devicePixelRatio,
    colorGamuts: ["srgb", "p3", "rec2020"].filter(gamut => matchMedia("(color-gamut: " + gamut + ")").matches),
    highDynamicRange: matchMedia("(dynamic-range: high)").matches,
    deviceSizeMatches: matchMedia("(device-width: " + screen.width + "px) and (device-height: " + screen.height + "px)").matches,
    resolutionMatches: matchMedia("(resolution: " + devicePixelRatio + "dppx)").matches,
    colorBits: [8, 10, 12, 6, 5].find(bits => matchMedia("(color: " + bits + ")").matches) ?? 0,
    orientation: screen.orientation.type, angle: screen.orientation.angle, extended: screen.isExtended,
    nativeGetters: Function.prototype.toString.call(getter).includes("[native code]")
  };
}`

/**
 * The Linux laptop's Session at any display scale. Under Wayland, Chrome on
 * Linux reports the whole screen as available, at every scale.
 */
const linuxSession = (browserVersion: string, devicePixelRatio: number): BrowserContext.SessionSettings => {
  const [wayland] = linuxSessionsFor(browserVersion)
  assert.isDefined(wayland)
  assert.strictEqual(wayland.persona.linuxDesktop?.displayServer, "wayland")
  return {
    ...wayland,
    persona: { ...wayland.persona, display: { ...wayland.persona.display, devicePixelRatio } }
  }
}

const serve = Effect.fn("SessionDisplay.serve")(function*() {
  const server = createServer()
  const headers = new Map<string, IncomingHttpHeaders>()
  const port = yield* listen(server)
  const frameOrigin = `http://localhost:${port}`
  server.on("request", (request, response) => {
    const resource = new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname
    headers.set(resource, request.headers)
    response.setHeader("Accept-CH", "DPR, Sec-CH-DPR")
    const contents = resource === "/frame"
      ? `${probe}parent.postMessage(readDisplay(), "*");`
      : resource === "/popup"
      ? `${probe}opener.postMessage(readDisplay(), location.origin);`
      : `${probe}
window.readScopes = async function() {
  const frame = document.createElement("iframe");
  const frameRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === frame.contentWindow && event.origin === "${frameOrigin}") {
      removeEventListener("message", listener); resolve(event.data);
    }
  }));
  const popup = window.open("/popup");
  const popupRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === popup && event.origin === location.origin) {
      removeEventListener("message", listener); popup.close(); resolve(event.data);
    }
  }));
  frame.src = "${frameOrigin}/frame"; document.body.append(frame);
  const [frameResult, popupResult] = await Promise.all([frameRead, popupRead]);
  return { page: readDisplay(), frame: frameResult, popup: popupResult };
};`
    const meta = resource === "/text-scale" ? "<meta name=\"text-scale\" content=\"scale\">" : ""
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      .end(`<!doctype html>${meta}<body><script>${contents}</script>`)
  })
  return { url: `http://127.0.0.1:${port}/`, frameOrigin, headers }
})

const read = Effect.fn("SessionDisplay.read")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "readDisplay()",
    returnByValue: true
  })
  assert.isUndefined(evaluation.exceptionDetails)
  return yield* Schema.decodeUnknownEffect(Reading)(evaluation.result.value)
})

const readDetails = Effect.fn("SessionDisplay.readDetails")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: `(async () => {
      const details = await getScreenDetails();
      const read = screen => ({
        width: screen.width, height: screen.height,
        availableWidth: screen.availWidth, availableHeight: screen.availHeight,
        availableLeft: screen.availLeft, availableTop: screen.availTop,
        colorDepth: screen.colorDepth, pixelDepth: screen.pixelDepth,
        devicePixelRatio: screen.devicePixelRatio, left: screen.left, top: screen.top,
        label: screen.label, internal: screen.isInternal, primary: screen.isPrimary
      });
      return { extended: screen.isExtended, screens: details.screens.map(read), current: read(details.currentScreen) };
    })()`,
    awaitPromise: true,
    returnByValue: true
  })
  assert.isUndefined(evaluation.exceptionDetails)
  return yield* Schema.decodeUnknownEffect(Details)(evaluation.result.value)
})

/**
 * Gives every Session the window management permission on `url`'s site and
 * checks, one Session at a time, that its page reads its Persona's one screen,
 * at the origin, with the Persona's label and built-in flag, while the regular
 * profile's page goes on reading what it read first. Returns that baseline.
 */
const assertEachSessionsScreen = Effect.fn("SessionDisplay.assertEachSessionsScreen")(function*(
  connection: Launched,
  url: string,
  sessions: ReadonlyArray<BrowserContext.SessionSettings>
) {
  const permission = { permission: { name: "window-management" as const }, setting: "granted" as const, origin: url }
  yield* connection.send("Browser.setPermission", permission)
  const regular = yield* openRegularPage(connection, url)
  const baseline = yield* readDetails(regular)
  for (const session of sessions) {
    yield* Effect.gen(function*() {
      const context = yield* BrowserContext.make(connection, { session })
      yield* connection.send("Browser.setPermission", { ...permission, browserContextId: context.id })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, url, { maxWait: "15 seconds" })
      const { display } = session.persona
      const expected = {
        width: display.width,
        height: display.height,
        availableWidth: display.availableWidth,
        availableHeight: display.availableHeight,
        availableLeft: display.availableLeft,
        availableTop: display.availableTop,
        colorDepth: display.colorDepth,
        pixelDepth: display.pixelDepth,
        devicePixelRatio: display.devicePixelRatio,
        left: 0,
        top: 0,
        label: display.label ?? "",
        internal: display.isInternal ?? false,
        primary: true
      }
      assert.deepStrictEqual(
        yield* readDetails(page),
        { extended: false, screens: [expected], current: expected },
        session.persona.id
      )
      assert.deepStrictEqual(yield* readDetails(regular), baseline)
    }).pipe(Effect.scoped)
  }
  assert.deepStrictEqual(yield* readDetails(regular), baseline)
  return baseline
})

const paintColors = Effect.fn("SessionDisplay.paintColors")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: `(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      canvas.style.display = "block";
      document.body.append(canvas);
      const context = canvas.getContext("2d", {colorSpace: "display-p3", colorType: "float16"});
      context.putImageData(new ImageData(new Float16Array([1.5, 0.5, 0.25, 1]), 1, 1,
        {colorSpace: "display-p3", pixelFormat: "rgba-float16"}), 0, 0);
    })()`
  })
  assert.isUndefined(evaluation.exceptionDetails)
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Session display", (it) => {
  for (
    const { profile, gamut } of [
      { profile: "display-p3-d65", gamut: "p3" },
      { profile: "rec2020", gamut: "rec2020" }
    ] as const
  ) {
    for (const backend of ["default", "software ANGLE"] as const) {
      it.effect(`a ${gamut} SDR Session preserves the native ${backend} composed canvas sample`, (test) =>
        Effect.gen(function*() {
          skipUnless(test, personasHere, withoutPersonas)
          const switches = backend === "default" ? [] : ["--use-gl=angle", "--use-angle=swiftshader"]
          const site = yield* serve()
          const control = yield* launch([...switches, `--force-raster-color-profile=${profile}`])
          const native = yield* openRegularPage(control, site.url)
          const capture = { format: "png" as const, clip: { x: 8, y: 8, width: 1, height: 1, scale: 1 } }
          const background = yield* native.send("Page.captureScreenshot", capture)
          yield* paintColors(native)
          const connection = yield* launch(switches)
          const { product } = yield* connection.send("Browser.getVersion", {})
          const base = windowsSession(product.slice(product.indexOf("/") + 1))
          const session = {
            ...base,
            persona: {
              ...base.persona,
              display: { ...base.persona.display, colorGamut: gamut, devicePixelRatio: 1 }
            }
          }
          const page = yield* Page.open(yield* BrowserContext.make(connection, { session }))
          yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
          const referenceDisplay = yield* read(native)
          const assignedDisplay = yield* read(page)
          assert.strictEqual(referenceDisplay.highDynamicRange, false)
          assert.strictEqual(assignedDisplay.highDynamicRange, false)
          assert.deepStrictEqual(assignedDisplay.colorGamuts, referenceDisplay.colorGamuts)
          yield* paintColors(page)
          const reference = yield* native.send("Page.captureScreenshot", capture)
          const rendered = yield* page.send("Page.captureScreenshot", capture)
          assert.notStrictEqual(reference.data, background.data)
          assert.strictEqual(rendered.data, reference.data)
        }).pipe(Effect.scoped))
    }
  }

  it.effect("default text size preserves display values with and without text-scale metadata", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const regular = yield* openRegularPage(connection, site.url)
      const baseline = yield* read(regular)
      const { product } = yield* connection.send("Browser.getVersion", {})
      const base = windowsSession(product.slice(product.indexOf("/") + 1))
      const { textScale: _original, ...baseDisplay } = base.persona.display
      for (const textScale of [undefined, 1]) {
        const display = { ...baseDisplay, devicePixelRatio: 1.5, ...(textScale === undefined ? {} : { textScale }) }
        const session = { ...base, persona: { ...base.persona, display } }
        const page = yield* Page.open(yield* BrowserContext.make(connection, { session }))
        for (const resource of ["text-scale", ""]) {
          yield* Page.navigate(page, `${site.url}${resource}`, { maxWait: "15 seconds" })
          const reading = yield* read(page)
          for (const field of ["width", "height", "availableWidth", "availableHeight"] as const) {
            assert.strictEqual(reading[field], display[field], `${textScale} ${resource} ${field}`)
          }
          assert.strictEqual(reading.devicePixelRatio, display.devicePixelRatio)
        }
      }
      assert.deepStrictEqual(yield* read(regular), baseline)
    }).pipe(Effect.scoped))

  it.effect("permissioned screen details give each Session its Persona's screen, not the host's labeled, built-in screens", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch([
        "--screen-info={1920x1080 isInternal=true label='Host display'}{1920,0 1280x720 label='Host auxiliary'}"
      ])
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      const windows = windowsSession(version)
      // A Persona that names the unnamed, external screen Chrome reports by
      // itself is presented as one that leaves both out.
      const explicit = {
        ...windows,
        persona: {
          ...windows.persona,
          id: "parity-windows-unnamed-screen",
          display: { ...windows.persona.display, label: "", isInternal: false }
        }
      }
      const baseline = yield* assertEachSessionsScreen(connection, site.url, [
        ...screenSessionsFor(version),
        explicit,
        ...screenIdentitySessionsFor(version)
      ])
      assert.isTrue(baseline.extended)
      assert.lengthOf(baseline.screens, 2)
      assert.deepInclude(baseline.current, { label: "Host display", internal: true, primary: true })
    }).pipe(Effect.scoped))

  it.effect("each Session's native display reaches pages, cross-site frames and popups without changing the regular profile", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const regular = yield* openRegularPage(connection, site.url)
      const baseline = yield* read(regular)
      const { product } = yield* connection.send("Browser.getVersion", {})
      const sessions = screenSessionsFor(product.slice(product.indexOf("/") + 1))
      yield* Effect.forEach(sessions, (session) =>
        Effect.gen(function*() {
          const context = yield* BrowserContext.make(connection, { session })
          const page = yield* Page.open(context)
          yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
          const evaluation = yield* page.send("Runtime.evaluate", {
            expression: "window.readScopes()",
            awaitPromise: true,
            returnByValue: true,
            userGesture: true
          })
          assert.isUndefined(evaluation.exceptionDetails)
          const report = yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
          const { textScale: _textScale, colorGamut, ...display } = session.persona.display
          const gamuts = colorGamut === "srgb"
            ? ["srgb"]
            : colorGamut === "p3"
            ? ["srgb", "p3"]
            : ["srgb", "p3", "rec2020"]
          for (const scope of ["page", "frame", "popup"] as const) {
            assert.deepStrictEqual(report[scope], {
              ...display,
              colorGamuts: gamuts,
              deviceSizeMatches: true,
              resolutionMatches: true,
              colorBits: 8,
              orientation: "landscape-primary",
              angle: 0,
              extended: false,
              nativeGetters: true
            }, `${session.persona.id} ${scope}`)
          }
          const { targetInfos } = yield* connection.send("Target.getTargets", {})
          assert.isTrue(
            targetInfos.some((target) => target.type === "iframe" && target.browserContextId === context.id)
          )
        }).pipe(Effect.scoped), { concurrency: "unbounded" })
      assert.deepStrictEqual(yield* read(regular), baseline)
    }).pipe(Effect.scoped))

  it.effect("renderer fetches and browser navigations carry the assigned DPR", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const sessions = screenSessionsFor(product.slice(product.indexOf("/") + 1))
      for (const [index, session] of sessions.entries()) {
        const context = yield* BrowserContext.make(connection, { session })
        const page = yield* Page.open(context)
        yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
        const evaluation = yield* page.send("Runtime.evaluate", {
          expression: `fetch("/fetch-${index}")`,
          awaitPromise: true
        })
        assert.isUndefined(evaluation.exceptionDetails)
        yield* Page.navigate(page, `${site.url}navigation-${index}`, { maxWait: "15 seconds" })
        for (const request of [`/fetch-${index}`, `/navigation-${index}`]) {
          const headers = site.headers.get(request)
          assert.isDefined(headers, request)
          for (const name of ["dpr", "sec-ch-dpr"]) {
            assert.strictEqual(headers[name], String(session.persona.display.devicePixelRatio), request)
          }
        }
      }
    }).pipe(Effect.scoped))

  it.effect("fractional DPR hints keep the precision of Chromium's native display snapshot", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const site = yield* serve()
      const native = yield* openRegularPage(
        yield* launch(["--screen-info={1800x1200 devicePixelRatio=1.1}"]),
        site.url
      )
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const page = yield* Page.open(
        yield* BrowserContext.make(connection, {
          session: linuxSession(product.slice(product.indexOf("/") + 1), 1.1)
        })
      )
      yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
      for (const [index, current] of [native, page].entries()) {
        assert.strictEqual((yield* read(current)).devicePixelRatio, Math.fround(1.1))
        const evaluation = yield* current.send("Runtime.evaluate", {
          expression: `fetch("/fractional-fetch-${index}")`,
          awaitPromise: true
        })
        assert.isUndefined(evaluation.exceptionDetails)
        yield* Page.navigate(current, `${site.url}fractional-navigation-${index}`, { maxWait: "15 seconds" })
      }
      for (const request of ["fractional-fetch", "fractional-navigation"]) {
        for (const name of ["dpr", "sec-ch-dpr"]) {
          const reference = site.headers.get(`/${request}-0`)?.[name]
          assert.typeOf(reference, "string", `${request}: ${name}`)
          assert.strictEqual(site.headers.get(`/${request}-1`)?.[name], reference, `${request}: ${name}`)
        }
      }
    }).pipe(Effect.scoped))

  for (const [width, height] of [[1080, 1920], [1920, 1920]] as const) {
    it.effect(`an unrotated ${width}x${height} snapshot matches Chromium's native virtual display`, (test) =>
      Effect.gen(function*() {
        skipUnless(test, personasHere, withoutPersonas)
        const site = yield* serve()
        const native = yield* openRegularPage(
          yield* launch([`--screen-info={${width}x${height} workAreaBottom=40 rotation=0}`]),
          site.url
        )
        const connection = yield* launch()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const session = windowsSession(product.slice(product.indexOf("/") + 1))
        const page = yield* Page.open(
          yield* BrowserContext.make(connection, {
            session: {
              ...session,
              persona: {
                ...session.persona,
                display: {
                  ...session.persona.display,
                  width,
                  height,
                  availableWidth: width,
                  availableHeight: height - 40,
                  devicePixelRatio: 1
                }
              }
            }
          })
        )
        yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
        const control = yield* read(native)
        assert.strictEqual(control.orientation, "portrait-primary")
        assert.strictEqual(control.angle, 0)
        assert.deepStrictEqual(yield* read(page), control)
      }).pipe(Effect.scoped))
  }

  it.effect("a Linux Session under Wayland reports its whole screen, available, at every tested display scale", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      for (const scale of [1, 1.1, 1.25, 1.5, 2]) {
        yield* Effect.gen(function*() {
          const session = linuxSession(product.slice(product.indexOf("/") + 1), scale)
          const page = yield* Page.open(yield* BrowserContext.make(connection, { session }))
          yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
          const { width, height, availableWidth, availableHeight, availableLeft, availableTop, devicePixelRatio } =
            yield* read(page)
          const { display } = session.persona
          assert.deepStrictEqual(
            { width, height, availableWidth, availableHeight, availableLeft, availableTop, devicePixelRatio },
            {
              width: display.width,
              height: display.height,
              availableWidth: display.width,
              availableHeight: display.height,
              availableLeft: 0,
              availableTop: 0,
              devicePixelRatio: Math.fround(scale)
            },
            `${scale}`
          )
        }).pipe(Effect.scoped)
      }
    }).pipe(Effect.scoped))

  it.effect("native screenshot backing dimensions follow the Session scale", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      for (const devicePixelRatio of [1, 1.25, 1.5]) {
        const base = windowsSession(product.slice(product.indexOf("/") + 1))
        const session = {
          ...base,
          persona: { ...base.persona, display: { ...base.persona.display, devicePixelRatio } }
        }
        const context = yield* BrowserContext.make(connection, { session })
        const page = yield* Page.open(context)
        yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
        // CDP's layout metrics round the viewport; retain native float precision
        // so rounding a reported CSS integer cannot add a physical pixel.
        const evaluation = yield* page.send("Runtime.evaluate", {
          expression: "({width: visualViewport.width, height: visualViewport.height})",
          returnByValue: true
        })
        assert.isUndefined(evaluation.exceptionDetails)
        const viewport = yield* Schema.decodeUnknownEffect(Viewport)(evaluation.result.value)
        const { data } = yield* page.send("Page.captureScreenshot", { format: "png" })
        const bytes = Buffer.from(data, "base64")
        assert.isAtLeast(bytes.length, 24)
        assert.strictEqual(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
        assert.strictEqual(bytes.subarray(12, 16).toString("ascii"), "IHDR")
        assert.strictEqual(bytes.readUInt32BE(16), Math.round(viewport.width * devicePixelRatio))
        assert.strictEqual(bytes.readUInt32BE(20), Math.round(viewport.height * devicePixelRatio))
        assert.strictEqual((yield* read(page)).devicePixelRatio, devicePixelRatio)
      }
    }).pipe(Effect.scoped))

  it.effect("a headed launch creates each Session with its Persona's screen and keeps the regular display", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      // Ozone supplies a virtual screen while Chrome's headed mode stays active.
      const connection = yield* launch(["--ozone-platform=headless"], undefined, {}, undefined, undefined, false)
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      yield* assertEachSessionsScreen(
        connection,
        site.url,
        screenIdentitySessionsFor(product.slice(product.indexOf("/") + 1))
      )
    }).pipe(Effect.scoped))

  it.effect("clearing explicit metrics and media overrides restores the assigned native snapshot", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const session = screenSessionsFor(product.slice(product.indexOf("/") + 1))
        .find((candidate) =>
          candidate.persona.display.colorGamut === "p3" && !candidate.persona.display.highDynamicRange
        )
      if (session === undefined) {
        assert.fail("The display fixture must include a P3 SDR Session")
      }
      const context = yield* BrowserContext.make(connection, { session })
      const page = yield* Page.open(context)
      const peer = yield* Page.open(yield* BrowserContext.make(connection, { session }))
      yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
      yield* Page.navigate(peer, site.url, { maxWait: "15 seconds" })
      const before = yield* read(page)
      yield* page.send("Emulation.setDeviceMetricsOverride", {
        width: 800,
        height: 600,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 1024,
        screenHeight: 768,
        screenOrientation: { type: "portraitPrimary", angle: 0 }
      })
      yield* page.send("Emulation.setEmulatedMedia", { features: [{ name: "color-gamut", value: "srgb" }] })
      const overridden = yield* read(page)
      assert.strictEqual(overridden.width, 1024)
      assert.strictEqual(overridden.height, 768)
      assert.strictEqual(overridden.devicePixelRatio, 2)
      assert.strictEqual(overridden.orientation, "portrait-primary")
      assert.deepStrictEqual(overridden.colorGamuts, ["srgb"])
      assert.deepStrictEqual(yield* read(peer), before)
      yield* page.send("Emulation.clearDeviceMetricsOverride", {})
      yield* page.send("Emulation.setEmulatedMedia", { features: [] })
      assert.deepStrictEqual(yield* read(page), before)
    }).pipe(Effect.scoped))

  for (
    const fixture of [
      {
        name: "a work area outside its screen",
        display: { availableLeft: 1 },
        switches: [],
        reason: "display: the work area must fit inside the screen"
      },
      {
        name: "unsupported SDR depth",
        display: { colorDepth: 32, pixelDepth: 32 },
        switches: [],
        reason: "display/colorDepth: only 24-bit SDR is supported"
      },
      {
        name: "HDR with software ANGLE",
        display: { highDynamicRange: true, colorDepth: 30, pixelDepth: 30, colorGamut: "p3" },
        switches: ["--use-gl=angle", "--use-angle=swiftshader"],
        reason: "display/highDynamicRange: HDR output is not supported"
      },
      {
        name: "a forced raster profile",
        display: {},
        switches: ["--force-raster-color-profile=rec2020"],
        reason: "display/colorGamut: conflicts with the browser's forced color profile"
      },
      {
        name: "a forced display profile",
        display: {},
        switches: ["--force-color-profile=display-p3-d65"],
        reason: "display/colorGamut: conflicts with the browser's forced color profile"
      },
      {
        name: "non-default text size",
        display: { textScale: 1.25 },
        switches: [],
        reason: "display/textScale: non-default text size is not supported"
      }
    ]
  ) {
    const { name, display, switches, reason } = fixture
    it.effect(`${name} refuses before allocation and preserves the regular display`, (test) =>
      Effect.gen(function*() {
        skipUnless(test, personasHere, withoutPersonas)
        const connection = yield* launch(switches)
        const site = yield* serve()
        const regular = yield* openRegularPage(connection, site.url)
        const native = yield* read(regular)
        const { product } = yield* connection.send("Browser.getVersion", {})
        const session = windowsSession(product.slice(product.indexOf("/") + 1))
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", {
          persona: { ...session.persona, display: { ...session.persona.display, ...display } }
        }).pipe(Effect.flip)
        assert.strictEqual(error.message, reason)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
        assert.deepStrictEqual(yield* read(regular), native)
      }).pipe(Effect.scoped))
  }
})
