// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio-ai/driver"
import { Deferred, Effect, Exit, Schema } from "effect"
import { createServer } from "node:http"
import { unloadDenied } from "../persona/FieldTrials.ts"
import { windowsSession } from "../persona/Sessions.ts"
import { launch } from "./Launch.ts"
import { listen, serveBlankPage } from "./Server.ts"
import { personasHere, withoutPersonas } from "./Skips.ts"

/**
 * The parity tests for the field-trial state Chrome's stable configuration
 * gives every Windows and Linux user, which Xrio Browser
 * presents itself, and for each Session's `unload` bucket and rollout
 * percent. Each control restores Chromium's default with a launch switch,
 * which keeps precedence over the state, and so shows the test notices it
 * missing.
 */

/** The driver's request settings, with `enabled` and `disabled` added to its feature lists. */
const withFeatures = (
  enabled: ReadonlyArray<string>,
  disabled: ReadonlyArray<string> = []
): Browser.RequestSettings => ({
  ...Browser.requestSettings,
  enabledFeatures: [...Browser.requestSettings.enabledFeatures, ...enabled],
  disabledFeatures: [...Browser.requestSettings.disabledFeatures, ...disabled]
})

/** Evaluates `expression` in the page, as a user's action when `userGesture`, and returns its value. */
const evaluate = Effect.fn("FieldTrialState.evaluate")(function*(
  page: Page.Page,
  expression: string,
  userGesture: boolean = false
) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture
  })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return evaluation.result.value
})

/** Opens `url` in a fresh BrowserContext of `connection`, a Session with `session`'s Persona when given. */
const openIn = Effect.fn("FieldTrialState.openIn")(function*(
  connection: Connection.Connection,
  url: string,
  session?: BrowserContext.SessionSettings
) {
  const page = yield* Page.open(yield* BrowserContext.make(connection, session === undefined ? {} : { session }))
  const navigation = yield* Page.navigate(page, url, { maxWait: "30 seconds" })
  assert.strictEqual(navigation.response?.status, 200, url)
  return page
})

/** Opens `url` in a fresh BrowserContext of a browser started with `settings`. */
const open = Effect.fn("FieldTrialState.open")(function*(
  url: string,
  settings: Browser.RequestSettings = Browser.requestSettings
) {
  return yield* openIn(yield* launch([], undefined, {}, settings), url)
})

const Policy = Schema.Struct({ page: Schema.Boolean, frame: Schema.Boolean })

/**
 * Serves a page on 127.0.0.1, a host on Chrome's list, which frames one on
 * localhost, a host off it. The page reports whether the permissions policy
 * allows `unload` handlers in itself and in its frame.
 */
const policySite = Effect.fn("FieldTrialState.policySite")(function*() {
  const server = createServer()
  const port = yield* listen(server)
  server.on("request", (request, response) => {
    const body = request.url === "/frame"
      ? `<!doctype html><script>parent.postMessage(document.featurePolicy.allowsFeature("unload"), "*")</script>`
      : `<!doctype html><script>
const frame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)));
window.report = frame.then((frame) => ({
  page: document.featurePolicy.allowsFeature("unload"),
  frame
}));
</script><iframe src="http://localhost:${port}/frame"></iframe>`
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(body)
  })
  return `http://127.0.0.1:${port}/`
})

/** What the policy site reports in `page`. */
const readPolicy = Effect.fn("FieldTrialState.readPolicy")(function*(page: Page.Page) {
  return yield* Schema.decodeUnknownEffect(Policy)(yield* evaluate(page, "window.report"))
})

/** What the policy site reports in a browser started with `settings`. */
const launchAndReadPolicy = Effect.fn("FieldTrialState.launchAndReadPolicy")(function*(
  settings?: Browser.RequestSettings
) {
  return yield* readPolicy(yield* open(yield* policySite(), settings))
})

/**
 * What a page on 127.0.0.1 can see of the state's other features: whether
 * fenced frames exist, and what `navigator.globalPrivacyControl` reads,
 * `absent` when it does not exist.
 */
const PageFeatures = Schema.Struct({
  hasFencedFrames: Schema.Boolean,
  globalPrivacyControl: Schema.String
})

/** What a page reads of those features in a browser started with `settings`. */
const readPageFeatures = Effect.fn("FieldTrialState.readPageFeatures")(function*(settings?: Browser.RequestSettings) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>")
  })
  const port = yield* listen(server)
  const page = yield* open(`http://127.0.0.1:${port}/`, settings)
  return yield* Schema.decodeUnknownEffect(PageFeatures)(
    yield* evaluate(
      page,
      `({
      hasFencedFrames: "HTMLFencedFrameElement" in window || "FencedFrameConfig" in window || "fence" in window,
      globalPrivacyControl: "globalPrivacyControl" in navigator ? String(navigator.globalPrivacyControl) : "absent"
    })`
    )
  )
})

/**
 * A name on a public suffix, which HTTPS-First's balanced mode would warn
 * before, where it skips IP addresses, localhost and names no public suffix
 * holds; no HSTS rule covers it, so an upgrade is tried and fails.
 */
const httpOnlyHost = "http-only.example.com"

/**
 * Navigates a page, in an off-the-record browser context, as a Session is one,
 * of a browser started with `settings`, to a site that answers only over
 * HTTP, by its name on the default port. The name maps
 * both ports to one HTTP server, so the upgrade to HTTPS fails its
 * handshake, and Chrome falls back to HTTP; in balanced mode it holds the
 * fallback for HTTPS-First's warning, which ends the navigation as blocked
 * before the site gets its request. Gives how the navigation ended, its
 * status or its error, the page's title, and the site's HTTP requests.
 */
const readHttpsFirst = Effect.fn("FieldTrialState.readHttpsFirst")(function*(settings?: Browser.RequestSettings) {
  const requests: Array<string> = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>http-only</title>")
  })
  const port = yield* listen(server)
  const connection = yield* launch(
    [`--host-resolver-rules=MAP ${httpOnlyHost} 127.0.0.1:${port}`],
    undefined,
    {},
    settings
  )
  const page = yield* Page.open(yield* BrowserContext.make(connection, {}))
  const ended = yield* Page.navigate(page, `http://${httpOnlyHost}/`, { maxWait: "30 seconds" }).pipe(
    Effect.map((navigation) => String(navigation.response?.status)),
    Effect.catchTag("NavigationError", (error) => Effect.succeed(error.reason))
  )
  const title = ended === "200" ? yield* evaluate(page, "document.title") : undefined
  return { ended, title, requests }
})

/** What Chromium writes to the page's console when it suppresses a file picker for its window's size. */
const pickerSuppressed =
  "File chooser dialog was suppressed because the top-level window size is smaller than the minimum required size (400x300)."

/**
 * How each file picker ended in a page: the `<input type=file>`'s event, and
 * the name and message of the error `showOpenFilePicker` rejected with.
 */
const FilePickers = Schema.Struct({
  fileInput: Schema.String,
  showOpenFilePicker: Schema.Struct({ name: Schema.String, message: Schema.String })
})

/**
 * Opens a page on 127.0.0.1 in a browser started with `settings`, makes its
 * window 320x240, or as near as the system allows (macOS keeps it 500 wide),
 * under the 400x300 Chromium's default holds a file picker to, and opens from it, each as a user's click, the picker of an
 * `<input type=file>` and `showOpenFilePicker`'s. A headless browser cancels
 * a picker it shows as it opens, as Chromium does one it suppresses, so the
 * page sees each end the same either way: a `cancel` event and an
 * `AbortError`. What tells the two apart is the warning the browser writes
 * to the page's console only when it suppresses one, which the Log domain
 * reports. DevTools' own file chooser interception cannot: the renderer
 * applies it before it asks the browser for a picker, so before the browser
 * checks the window's size. Gives how each picker ended, with the warnings
 * the browser writes: `warnedTwice` gives them once two have come, and
 * `warnedWithin` those that came within two seconds of the pickers' end.
 */
const readFilePickers = Effect.fn("FieldTrialState.readFilePickers")(function*(settings?: Browser.RequestSettings) {
  const connection = yield* launch([], undefined, {}, settings)
  const page = yield* openIn(connection, yield* serveBlankPage())
  const { windowId } = yield* connection.send("Browser.getWindowForTarget", { targetId: page.targetId })
  yield* connection.send("Browser.setWindowBounds", { windowId, bounds: { width: 320, height: 240 } })
  const { bounds } = yield* connection.send("Browser.getWindowBounds", { windowId })
  // macOS keeps a window at least 500 wide, so only its height may be under
  // the minimum there; Chromium counts a window short on either side.
  assert.isTrue(
    bounds.width !== undefined && bounds.height !== undefined && (bounds.width < 400 || bounds.height < 300),
    `the window, ${bounds.width}x${bounds.height}, is under 400x300 on a side`
  )
  // Every warning, as the connection reads it, and when the two a suppressed
  // pair writes have come.
  const warnings: Array<string> = []
  const twoWarned = Deferred.makeUnsafe<void>()
  yield* page.observe(["Log.entryAdded"], ({ params: { entry } }) => {
    if (entry.level !== "warning") return
    warnings.push(entry.text)
    if (warnings.length === 2) Deferred.doneUnsafe(twoWarned, Exit.void)
  })
  yield* page.send("Log.enable")
  const fileInput = yield* evaluate(
    page,
    `new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.addEventListener("cancel", () => resolve("cancel"));
      input.addEventListener("change", () => resolve("change"));
      document.body.append(input);
      input.click();
    })`,
    true
  )
  // The renderer tells the browser of the user's activation on the frame's
  // own channel to it, `LocalFrameHost.UpdateUserActivationState`, and asks
  // for `showOpenFilePicker`'s picker on another, which the browser can read
  // first and refuse, as `NotAllowedError`, for an activation it has not been
  // told of yet. The alert is there for that order, not as part of what the
  // case checks: it is a call on the frame's channel too,
  // `LocalFrameHost.RunModalAlertDialog`, which the browser takes only after
  // what came before it there, the activation included, and the driver
  // answers it once the browser has opened it, so the picker is asked for
  // once the browser has the activation.
  const showOpenFilePicker = yield* evaluate(
    page,
    `(alert("Activated"), showOpenFilePicker()).then(
      () => ({ name: "picked", message: "" }),
      (error) => ({ name: error.name, message: error.message })
    )`,
    true
  )
  const pickers = yield* Schema.decodeUnknownEffect(FilePickers)({ fileInput, showOpenFilePicker })
  // The browser writes a picker's warning before it ends the picker, but on
  // another channel to the renderer, so the page can learn the picker ended
  // first: a pair's two warnings are waited for as they come, and given with
  // any other received by then.
  const warnedTwice = Effect.fn("FieldTrialState.warnedTwice")(function*() {
    yield* Deferred.await(twoWarned)
    return [...warnings]
  })
  // An absence has no event to wait for, so it is read over two seconds after
  // the pickers' end. Too short a window could only let the case pass with a
  // warning that came later, never fail it with one that did not come.
  const warnedWithin = Effect.fn("FieldTrialState.warnedWithin")(function*() {
    yield* Effect.sleep("2 seconds")
    return [...warnings]
  })
  return { ...pickers, warnedTwice, warnedWithin }
})

layer(NodeServices.layer, { excludeTestServices: true })("Field-trial state", (it) => {
  // Patch "Present Chrome stable's field-trial state".
  it.effect("fenced frames are gone from pages, and navigator.globalPrivacyControl reads false", () =>
    Effect.gen(function*() {
      const features = yield* readPageFeatures()
      assert.isFalse(features.hasFencedFrames)
      assert.strictEqual(features.globalPrivacyControl, "false")
    }))

  // Patch "Present Chrome stable's field-trial state". The control: the
  // launch restores Chromium's defaults for both.
  it.effect("fenced frames are back, and navigator.globalPrivacyControl gone, when the launch restores the defaults", () =>
    Effect.gen(function*() {
      const features = yield* readPageFeatures(withFeatures(["FencedFrames"], ["GlobalPrivacyControlApi"]))
      assert.isTrue(features.hasFencedFrames)
      assert.strictEqual(features.globalPrivacyControl, "absent")
    }))

  // Patch "Present Chrome stable's field-trial state". Without a Persona,
  // the rollout's default share is every host.
  it.effect("unload handlers are denied on a listed host and, without a Persona, on others", () =>
    Effect.gen(function*() {
      const policy = yield* launchAndReadPolicy()
      assert.isFalse(policy.page, "127.0.0.1, on the list")
      assert.isFalse(policy.frame, "localhost, off the list")
    }))

  // Patch "Present Chrome stable's field-trial state". The controls: off the
  // list, a host is denied only through the rollout's share.
  it.effect("unload handlers are allowed when the launch turns the deprecation off", () =>
    Effect.gen(function*() {
      const policy = yield* launchAndReadPolicy(withFeatures([], ["DeprecateUnload"]))
      assert.isTrue(policy.page)
      assert.isTrue(policy.frame)
      const listedOnly = yield* launchAndReadPolicy(withFeatures([], ["DeprecateUnloadByBucket"]))
      assert.isFalse(listedOnly.page)
      assert.isTrue(listedOnly.frame)
    }))

  // Patch "Apply Session field trials in renderers". Sessions in one browser
  // share its process, yet each decides hosts off the list by its own bucket:
  // at 80 percent, bucket 2 leaves localhost out of the share and bucket 0
  // puts it in. A context without a Persona keeps the default, every host.
  it.effect("each Session decides hosts off the list by its own bucket and rollout percent", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const url = yield* policySite()
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const settings = windowsSession(product.slice(product.indexOf("/") + 1))
      const at = (unloadBucket: number): BrowserContext.SessionSettings => ({
        ...settings,
        persona: { ...settings.persona, fieldTrials: { unloadBucket, unloadRolloutPercent: 80 } }
      })
      const outside = yield* readPolicy(yield* openIn(connection, url, at(2)))
      const inside = yield* readPolicy(yield* openIn(connection, url, at(0)))
      const withoutPersona = yield* readPolicy(yield* openIn(connection, url))
      assert.isFalse(unloadDenied("localhost", 80, 2))
      assert.isTrue(unloadDenied("localhost", 80, 0))
      assert.isTrue(outside.frame, "bucket 2")
      assert.isFalse(inside.frame, "bucket 0")
      assert.isFalse(withoutPersona.frame, "no Persona")
      for (const policy of [outside, inside, withoutPersona]) assert.isFalse(policy.page, "127.0.0.1, on the list")
    }))

  // Patch "Present Chrome stable's field-trial state". From Chromium 159,
  // HTTPS-First's balanced mode is on for a profile whose HTTPS-First
  // settings are unset, as an off-the-record context's, and so a Session's, are,
  // unless the state turns it off.
  it.effect("a site that answers only over HTTP loads with no HTTPS-First warning", () =>
    Effect.gen(function*() {
      const shown = yield* readHttpsFirst()
      assert.strictEqual(shown.ended, "200")
      assert.strictEqual(shown.title, "http-only")
    }))

  // Patch "Present Chrome stable's field-trial state". The control: the
  // launch restores Chromium's default, and the warning shows.
  it.effect("the site gets HTTPS-First's warning when the launch turns balanced mode back on", () =>
    Effect.gen(function*() {
      const shown = yield* readHttpsFirst(withFeatures(["HttpsFirstBalancedModeAutoEnable"]))
      assert.strictEqual(shown.ended, "net::ERR_BLOCKED_BY_CLIENT")
      assert.deepStrictEqual(shown.requests, [], "the warning holds the fallback to HTTP")
    }))

  // Patch "Present Chrome stable's field-trial state". Chromium suppresses a
  // file picker in a window smaller than 400x300 by default; Chrome's stable
  // configuration turns that off for every user, so a page's picker opens.
  it.effect("a file picker opens in a window smaller than 400x300, with no warning that it was suppressed", () =>
    Effect.gen(function*() {
      const pickers = yield* readFilePickers()
      assert.strictEqual(pickers.fileInput, "cancel")
      assert.strictEqual(pickers.showOpenFilePicker.name, "AbortError", pickers.showOpenFilePicker.message)
      assert.deepStrictEqual(yield* pickers.warnedWithin(), [])
    }))

  // Patch "Present Chrome stable's field-trial state". The control: the
  // launch restores Chromium's default, and both pickers are suppressed.
  it.effect("both file pickers are suppressed, with a warning each, when the launch restores the minimum size", () =>
    Effect.gen(function*() {
      const pickers = yield* readFilePickers(withFeatures(["FileChooserMinWindowSize"]))
      assert.strictEqual(pickers.fileInput, "cancel")
      assert.strictEqual(pickers.showOpenFilePicker.name, "AbortError", pickers.showOpenFilePicker.message)
      assert.deepStrictEqual(yield* pickers.warnedTwice(), [pickerSuppressed, pickerSuppressed])
    }))
})
