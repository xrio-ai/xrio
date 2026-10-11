// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { createSocket } from "node:dgram"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { unloadDenied } from "../persona/FieldTrials.ts"
import { windowsSession } from "../persona/Sessions.ts"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"

/**
 * The parity tests for the field-trial state Chrome 154's stable
 * configuration gives every Windows and Linux user, which Xrio Browser
 * presents itself, and for each Session's `unload` bucket and rollout
 * percent. Each control restores Chromium's default with a launch switch,
 * which keeps precedence over the state, and so shows the test notices it
 * missing. Payment Request's check that its dialog fits the window needs a
 * payment handler and a headed window, so the native unit tests alone read it.
 */

class FixtureFailure extends Schema.TaggedError<FixtureFailure>()("FixtureFailure", { message: Schema.String }) {}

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

const Policy = Schema.Struct({ xslt: Schema.NullOr(Schema.String), page: Schema.Boolean, frame: Schema.Boolean })

/**
 * Serves a page on 127.0.0.1, a host on Chrome's list, which frames one on
 * localhost, a host off it. The page reports the first element of an XSLT
 * result, and whether the permissions policy allows `unload` handlers in
 * itself and in its frame.
 */
const policySite = Effect.fn("FieldTrialState.policySite")(function*() {
  const server = createServer()
  const port = yield* listen(server)
  server.on("request", (request, response) => {
    const body = request.url === "/frame"
      ? `<!doctype html><script>parent.postMessage(document.featurePolicy.allowsFeature("unload"), "*")</script>`
      : `<!doctype html><script>
const frame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)));
const processor = new XSLTProcessor();
const parser = new DOMParser();
processor.importStylesheet(parser.parseFromString(
  '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:output method="html"/>' +
    '<xsl:template match="/"><html><body><p>result</p></body></html></xsl:template></xsl:stylesheet>',
  "application/xml"));
const result = processor.transformToDocument(parser.parseFromString("<root/>", "application/xml"));
window.report = frame.then((frame) => ({
  xslt: result.body?.firstElementChild?.localName ?? null,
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

/** Port 10080 is on Chromium's list of ports restricted for every scheme, STUN included. */
const restrictedPort = 10080

/**
 * How many datagrams a STUN server on a restricted port receives while a page
 * gathers ICE candidates with it.
 */
const stunDatagrams = Effect.fn("FieldTrialState.stunDatagrams")(function*(settings?: Browser.RequestSettings) {
  const datagrams = createSocket("udp4")
  let received = 0
  datagrams.on("message", () => received++)
  yield* Effect.acquireRelease(
    Effect.callback<void, FixtureFailure>((resume) => {
      const onError = (error: Error) => resume(Effect.fail(new FixtureFailure({ message: error.message })))
      datagrams.once("error", onError)
      datagrams.bind(restrictedPort, "127.0.0.1", () => {
        datagrams.removeListener("error", onError)
        resume(Effect.void)
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        datagrams.close(() => resume(Effect.void))
      })
  )
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
window.gather = (async () => {
  const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${restrictedPort}" }] });
  peer.createDataChannel("fixture");
  await peer.setLocalDescription(await peer.createOffer());
  await new Promise((resolve) => setTimeout(resolve, 2500));
  peer.close();
  return true;
})();
</script>`)
  })
  const port = yield* listen(server)
  const page = yield* open(`http://127.0.0.1:${port}/`, settings)
  assert.isTrue(yield* evaluate(page, "window.gather"))
  return received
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
  it.effect("an XSLT result has no warning banner", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* launchAndReadPolicy()).xslt, "p")
    }))

  // Patch "Present Chrome stable's field-trial state". The control.
  it.effect("an XSLT result has Chromium's warning banner when the launch turns it back on", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* launchAndReadPolicy(withFeatures(["GenerateXSLTWarningBanner"]))).xslt, "div")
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
  it.effect("each Session decides hosts off the list by its own bucket and rollout percent", () =>
    Effect.gen(function*() {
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
  it.effect("WebRTC reaches a STUN server on a port Chromium restricts", () =>
    Effect.gen(function*() {
      assert.isAbove(yield* stunDatagrams(), 0)
    }))

  // Patch "Present Chrome stable's field-trial state". The control.
  it.effect("WebRTC sends nothing to a restricted port when the launch enforces the restriction", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* stunDatagrams(withFeatures(["EnforceP2PSocketPortRestrictions"])), 0)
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
