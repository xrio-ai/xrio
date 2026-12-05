// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { unloadDenied } from "../persona/FieldTrials.ts"
import { windowsSession } from "../persona/Sessions.ts"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { personasHere, skipUnless, withoutPersonas } from "./Skips.ts"

/**
 * The parity tests for the field-trial state Chrome 156's stable
 * configuration gives every Windows and Linux user, which Xrio Browser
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

/** Evaluates `expression` in the page and returns its value. */
const evaluate = Effect.fn("FieldTrialState.evaluate")(function*(page: Page.Page, expression: string) {
  const evaluation = yield* page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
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
  settings: Browser.RequestSettings = Browser.requestSettings,
  extraSwitches: ReadonlyArray<string> = []
) {
  return yield* openIn(yield* launch(extraSwitches, undefined, {}, settings), url)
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
 * What a page on 127.0.0.1 can see of the state's other features: which of the
 * APIs it removes exist, and the error text of the XML parser it chooses.
 */
const PageFeatures = Schema.Struct({
  hasProtectedAudience: Schema.Boolean,
  hasTopics: Schema.Boolean,
  hasAttributionReporting: Schema.Boolean,
  xmlError: Schema.String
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
      hasProtectedAudience: "joinAdInterestGroup" in navigator && "runAdAuction" in navigator,
      hasTopics: "browsingTopics" in document,
      hasAttributionReporting: "attributionSrc" in HTMLAnchorElement.prototype,
      xmlError: new DOMParser().parseFromString("<a><b></a>", "text/xml").querySelector("parsererror").textContent
    })`
    )
  )
})

const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const publicKeyHash = createHash("sha256")
  .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
  .digest("base64")

/**
 * What happens when a service worker on `https://<host>`, served from
 * loopback, starts a Background Fetch: `refused` when its origin is off the
 * list of those allowed to, `started` when the fetch starts, or the error it
 * failed with otherwise.
 */
const backgroundFetch = Effect.fn("FieldTrialState.backgroundFetch")(function*(
  host: string,
  settings?: Browser.RequestSettings
) {
  const server = createHttpsServer({ key: certificate, cert: certificate }, (request, response) => {
    if (request.url === "/worker.js") {
      response.writeHead(200, { "content-type": "text/javascript" }).end(`
addEventListener("message", (event) => {
  event.waitUntil(self.registration.backgroundFetch.fetch("fixture", ["/resource"]).then(
    () => "started",
    (error) => error.name === "NotAllowedError" && error.message.includes("service worker environments")
      ? "refused" : error.name + ": " + error.message
  ).then((outcome) => event.source.postMessage(outcome)));
});`)
      return
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html><script>
window.report = (async () => {
  await navigator.serviceWorker.register("/worker.js");
  const { active } = await navigator.serviceWorker.ready;
  const outcome = new Promise((resolve) => navigator.serviceWorker.addEventListener("message", (event) => resolve(event.data)));
  active.postMessage("fetch");
  return outcome;
})();
</script>`)
  })
  const port = yield* listen(server)
  const page = yield* open(`https://${host}/`, settings, [
    `--host-resolver-rules=MAP ${host} 127.0.0.1:${port}`,
    `--ignore-certificate-errors-spki-list=${publicKeyHash}`
  ])
  return yield* evaluate(page, "window.report")
})

layer(NodeServices.layer, { excludeTestServices: true })("Field-trial state", (it) => {
  // Patch "Present Chrome stable's field-trial state".
  it.effect("Protected Audience, Topics and Attribution Reporting are gone from pages", () =>
    Effect.gen(function*() {
      const features = yield* readPageFeatures()
      assert.isFalse(features.hasProtectedAudience)
      assert.isFalse(features.hasTopics)
      assert.isFalse(features.hasAttributionReporting)
    }))

  // Patch "Present Chrome stable's field-trial state". The control.
  it.effect("those APIs are back when the launch turns their features back on", () =>
    Effect.gen(function*() {
      const features = yield* readPageFeatures(
        withFeatures(["AdInterestGroupAPI", "Fledge", "BrowsingTopics", "ConversionMeasurement"])
      )
      assert.isTrue(features.hasProtectedAudience)
      assert.isTrue(features.hasTopics)
      assert.isTrue(features.hasAttributionReporting)
    }))

  // Patch "Present Chrome stable's field-trial state". libxml's message, as
  // Chrome for Testing 156.0.8078.80 gives it with the feature off.
  it.effect("a page reads libxml's XML errors", () =>
    Effect.gen(function*() {
      assert.include((yield* readPageFeatures()).xmlError, "Opening and ending tag mismatch: b line 1 and a")
    }))

  // Patch "Present Chrome stable's field-trial state". The control: the Rust
  // parser's message.
  it.effect("a page reads the Rust parser's XML errors when the launch turns it back on", () =>
    Effect.gen(function*() {
      const { xmlError } = yield* readPageFeatures(withFeatures(["XMLRustForNonXslt"]))
      assert.include(xmlError, "Unexpected closing tag: a != b")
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
      skipUnless(test, personasHere, withoutPersonas)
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

  // Patch "Present Chrome stable's field-trial state".
  it.effect("a listed origin's service worker may start a Background Fetch, and another may not", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* backgroundFetch("whatpwacando.today"), "started")
      assert.strictEqual(yield* backgroundFetch("unlisted.test"), "refused")
    }))

  // Patch "Present Chrome stable's field-trial state". The control: the
  // switch's empty allowlist, Chromium's default, lists no origin.
  it.effect("a listed origin's service worker is refused when the launch sets Chromium's empty list", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* backgroundFetch("whatpwacando.today", withFeatures(["RestrictBackgroundFetchFromServiceWorker"])),
        "refused"
      )
    }))
})
