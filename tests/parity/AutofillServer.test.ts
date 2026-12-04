// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"

/** Chromium's Autofill server, which its queries and vote uploads go to. */
const autofillHost = "content-autofill.googleapis.com"

// This certificate and key belong only to the loopback fixture. The override
// accepts any chain with this exact public key, for whatever host it answers,
// which lets the fixture answer for the Autofill host. Other certificates are
// checked as usual. The key protects nothing and is safe to publish.
const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const publicKeyHash = createHash("sha256")
  .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
  .digest("base64")

/** Values for the form's fields, by name, as typed into them. */
const typed = {
  name: "Jane Doe",
  email: "jane@example.com",
  street: "1 Main Street",
  city: "Springfield",
  zip: "12345",
  message: "hello"
}

/** A form Autofill asks the server about once it sees it, and votes on once it is submitted with values. */
const formDocument = `<!doctype html><form method="post" action="/submitted">
<input name="name" autocomplete="name"><input name="email" type="email" autocomplete="email">
<input name="street" autocomplete="street-address"><input name="city" autocomplete="address-level2">
<input name="zip" autocomplete="postal-code"><textarea name="message"></textarea>
</form>`

const fixture = Effect.fn("AutofillServer.fixture")(function*() {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const serverRequests: Array<{ method: string; path: string; elapsedMs: number }> = []
  const submissions: Array<{ body: string; elapsedMs: number }> = []
  const site = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/submitted") {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        submissions.push({ body: Buffer.concat(chunks).toString(), elapsedMs: elapsed() })
        response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Sent</title>")
      })
      return
    }
    response.writeHead(200, { "content-type": "text/html" }).end(formDocument)
  })
  const autofillServer = createHttpsServer({ key: certificate, cert: certificate }, (request, response) => {
    serverRequests.push({ method: request.method ?? "", path: request.url ?? "", elapsedMs: elapsed() })
    // An empty reply is a successful one with no predictions, so the browser
    // does not retry the request.
    request.resume()
    request.on("end", () => response.writeHead(200, { "content-type": "application/x-protobuf" }).end())
  })
  const sitePort = yield* listen(site)
  return {
    url: `http://127.0.0.1:${sitePort}/form`,
    switches: [
      `--host-resolver-rules=MAP ${autofillHost} 127.0.0.1:${yield* listen(autofillServer)}`,
      `--ignore-certificate-errors-spki-list=${publicKeyHash}`
    ],
    elapsed,
    serverRequests,
    queries: () => serverRequests.filter((request) => request.path.startsWith("/v1/pages")),
    uploads: () => serverRequests.filter((request) => request.path.startsWith("/v1/forms:vote")),
    submissions
  }
})

const openPage = Effect.fn("AutofillServer.openPage")(
  function*(connection: Connection.Connection, regular: boolean, url: string) {
    if (regular) {
      const page = yield* openRegularPage(connection, url)
      assert.strictEqual(page.navigation.response?.status, 200)
      return page
    }
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    const navigation = yield* Page.navigate(page, url, { until: "load", maxWait: browserEventBound })
    assert.strictEqual(navigation.response?.status, 200)
    return page
  }
)

const evaluate = Effect.fn("AutofillServer.evaluate")(function*(page: Page.Page, expression: string) {
  const evaluation = yield* page.send("Runtime.evaluate", { expression, returnByValue: true })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return evaluation.result.value
})

/**
 * Inserts each value into its field as trusted text input, and returns what
 * the page reads: the form's values, and how many fields Autofill filled.
 */
const fill = Effect.fn("AutofillServer.fill")(function*(connection: Connection.Connection, page: Page.Page) {
  yield* connection.send("Target.activateTarget", { targetId: page.targetId })
  for (const [name, value] of Object.entries(typed)) {
    yield* evaluate(page, `document.querySelector('[name=${name}]').focus()`)
    yield* page.send("Input.insertText", { text: value })
  }
  return yield* evaluate(
    page,
    `({ values: Object.fromEntries(new FormData(document.forms[0])),
      autofilled: document.querySelectorAll(':autofill').length })`
  )
})

/** Waits until `ready` returns true, for at most the suite's `browserEventBound`. */
const until = Effect.fn("AutofillServer.until")(function*(ready: () => boolean) {
  while (!ready()) yield* Effect.sleep("100 millis")
}, Effect.timeout(browserEventBound))

// The controls turn server communication back on, keeping the other settings.
const communicatingSettings: Browser.RequestSettings = {
  ...Browser.requestSettings,
  disabledFeatures: Browser.requestSettings.disabledFeatures.filter((feature) =>
    feature !== "AutofillServerCommunication"
  )
}

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Autofill server", (it) => {
  // The browser never asks Autofill's server about a page's forms, nor
  // uploads votes on what was typed into them: each would be a request of
  // its own, which tells Google the forms of the page, and the regular
  // profile sends it from the host. The server's host is mapped to a local
  // one, so either request shows. Off-the-record profiles upload no votes,
  // so only the regular profile's control waits for one, and the Session's
  // checks that it sends none. On 2026-10-14, the controls' queries arrived
  // within 3 ms of the page's load and the upload within 3 ms of the
  // submission, in Xrio Browser and in Chrome of the same version: the
  // five-second waits are far longer.
  for (const communicating of [false, true]) {
    for (const regular of [true, false]) {
      const where = regular ? "the regular profile" : "a Session"
      const sends = communicating ? "queries the server" : "sends the server nothing"
      it.effect(`with server communication ${communicating ? "on" : "off"}, ${where} ${sends} for a form`, () =>
        Effect.gen(function*() {
          const site = yield* fixture()
          const connection = yield* launch(
            site.switches,
            undefined,
            {},
            communicating ? communicatingSettings : undefined
          )
          const page = yield* openPage(connection, regular, site.url)
          const loadedMs = site.elapsed()
          if (communicating) {
            yield* until(() => site.queries().length > 0)
          } else {
            yield* Effect.sleep("5 seconds")
          }
          assert.deepStrictEqual(yield* fill(connection, page), { values: typed, autofilled: 0 })
          yield* evaluate(page, "document.forms[0].requestSubmit()")
          yield* until(() => site.submissions.length > 0)
          assert.include(site.submissions[0]?.body, "street=1+Main+Street")
          if (communicating && regular) {
            yield* until(() => site.uploads().length > 0)
          } else {
            yield* Effect.sleep("5 seconds")
          }
          yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
          assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
          yield* Effect.logInfo(
            JSON.stringify({
              communicating,
              regular,
              loadedMs,
              submittedMs: site.submissions[0]?.elapsedMs,
              queryMs: site.queries().map((request) => request.elapsedMs),
              uploadMs: site.uploads().map((request) => request.elapsedMs)
            })
          )
          if (!communicating) assert.deepStrictEqual(site.serverRequests, [], "Autofill server requests")
          else if (!regular) assert.deepStrictEqual(site.uploads(), [], "a Session's vote uploads")
        }))
    }
  }
})
