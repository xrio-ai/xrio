// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { headerValue, listen } from "./Server.ts"

class SyncPageFixtureError extends Schema.TaggedError<SyncPageFixtureError>()("SyncPageFixtureError", {
  message: Schema.String
}) {}

const formDocument = `<!doctype html><form action="/submit">
<input name="username" autocomplete="username" spellcheck="false">
<input name="password" type="password" autocomplete="current-password">
<input name="address" autocomplete="street-address" spellcheck="false">
<button>Submit</button></form><pre id="report"></pre>
<script>
  const inputs = [], beforeInputs = [];
  let credentials = 'pending', echo = null;
  // A restored entry must supply its own state; a fresh back navigation must
  // not recreate the value whose survival the native history control checks.
  if (location.pathname !== '/second' && performance.getEntriesByType('navigation')[0].type !== 'back_forward') {
    history.replaceState({local: location.pathname}, '');
  }
  const publish = () => document.querySelector('#report').setAttribute('data-result', btoa(JSON.stringify({
    path: location.pathname, history: history.state, secure: isSecureContext,
    language: navigator.language, languages: Array.from(navigator.languages),
    credentials, echo,
    inputs, beforeInputs,
    values: Object.fromEntries(Array.from(document.querySelectorAll('input'), field => [field.name, field.value]))
  })));
  document.addEventListener('input', event => {inputs.push(event.isTrusted); publish();});
  document.addEventListener('beforeinput', event => {beforeInputs.push(event.isTrusted); publish();});
  navigator.credentials.get({password: true, mediation: 'silent'}).then(
    value => {credentials = value === null ? 'empty' : 'present'; publish();},
    error => {credentials = 'error:' + error.name; publish();}
  );
  fetch('/echo').then(response => response.json()).then(value => {echo = value; publish();});
  addEventListener('pageshow', publish);
  publish();
  setInterval(publish, 20);
</script>`

const fixture = Effect.fn("SyncPages.fixture")(function*() {
  const requests: Array<{ readonly url: string; readonly headers: ReadonlyArray<string> }> = []
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", headers: [...request.rawHeaders] })
    if (request.url === "/echo") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        cookie: request.headers.cookie ?? ""
      }))
      return
    }
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "local-session=fixture; HttpOnly; SameSite=Strict; Path=/"
    }).end(formDocument)
  })
  const port = yield* listen(server)
  return { url: `http://127.0.0.1:${port}`, requests }
})

const Report = Schema.Struct({
  path: Schema.String,
  history: Schema.NullOr(Schema.Struct({ local: Schema.String })),
  secure: Schema.Boolean,
  language: Schema.String,
  languages: Schema.Array(Schema.String),
  credentials: Schema.String,
  echo: Schema.NullOr(Schema.Struct({ cookie: Schema.String })),
  inputs: Schema.Array(Schema.Boolean),
  beforeInputs: Schema.Array(Schema.Boolean),
  values: Schema.Struct({ username: Schema.String, password: Schema.String, address: Schema.String })
})
const read = Effect.fn("SyncPages.read")(function*(page: Page.Page, path: string) {
  while (true) {
    // The existing reader handles document replacement during native submit
    // and history navigation. Base64 keeps fixture JSON intact in HTML.
    const html = yield* Page.content(page)
    const value = html.match(/data-result="([A-Za-z0-9+/=]+)"/)?.[1]
    if (value !== undefined) {
      const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(
        Buffer.from(value, "base64").toString("utf8")
      )
      if (report.path === path && report.credentials !== "pending" && report.echo !== null) return report
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout(browserEventBound))

const insert = Effect.fn("SyncPages.insert")(function*(page: Page.Page, name: string, text: string) {
  const { root } = yield* page.send("DOM.getDocument", {})
  const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: `[name="${name}"]` })
  assert.isAbove(nodeId, 0)
  yield* page.send("DOM.focus", { nodeId })
  yield* page.send("Input.insertText", { text })
})

const controls = Effect.fn("SyncPages.controls")(function*(regular: boolean, disableSync: boolean) {
  const site = yield* fixture()
  const connection = yield* launch(
    [],
    undefined,
    {},
    disableSync ? undefined : { ...Browser.requestSettings, sync: true }
  )
  const regularPage = regular ? yield* openRegularPage(connection, `${site.url}/`) : undefined
  const page = regularPage ?? (yield* Page.open(yield* BrowserContext.make(connection)))
  const initialNavigation = regularPage?.navigation
    ?? (yield* Page.navigate(page, `${site.url}/`, { until: "load", maxWait: browserEventBound }))
  assert.strictEqual(initialNavigation.response?.status, 200)
  assert.isFalse(initialNavigation.errorPage)
  const first = yield* read(page, "/")
  // Fixture sanity: the native credential API needs a secure context.
  assert.isTrue(first.secure)
  assert.strictEqual(first.credentials, "empty", "the blank native password store is available")
  assert.deepEqual(first.echo, { cookie: "local-session=fixture" })
  yield* connection.send("Target.activateTarget", { targetId: page.targetId })
  const values = { username: "local-user", password: "test-only", address: "123 Test Lane" }
  for (const [name, text] of Object.entries(values)) yield* insert(page, name, text)
  const edited = yield* read(page, "/")
  assert.deepEqual(edited.values, values)
  assert.deepEqual(edited.inputs, [true, true, true])
  assert.deepEqual(edited.beforeInputs, [true, true, true])
  yield* page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    text: "\r"
  })
  yield* page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13
  })
  const submitted = yield* read(page, "/submit")
  assert.strictEqual(submitted.credentials, "empty")
  assert.deepEqual(submitted.history, { local: "/submit" })
  assert.deepEqual(submitted.echo, { cookie: "local-session=fixture" })
  const request = site.requests.find((entry) => entry.url.startsWith("/submit?"))
  if (request === undefined) return yield* new SyncPageFixtureError({ message: "No native form request" })
  assert.deepEqual(Object.fromEntries(new URLSearchParams(request.url.split("?")[1])), values)
  assert.strictEqual(headerValue(request.headers, "cookie"), "local-session=fixture")
  // Request identity and history restoration are local baseline guards.
  assert.include(headerValue(request.headers, "user-agent") ?? "", "Chrome/")
  const { entries, currentIndex } = yield* page.send("Page.getNavigationHistory", {})
  const submittedEntry = entries[currentIndex]
  if (submittedEntry === undefined) return yield* new SyncPageFixtureError({ message: "No submitted history entry" })
  const navigation = yield* Page.navigate(page, `${site.url}/second`, { until: "load", maxWait: browserEventBound })
  assert.strictEqual(navigation.response?.status, 200)
  yield* read(page, "/second")
  yield* page.send("Page.navigateToHistoryEntry", { entryId: submittedEntry.id })
  const restored = yield* read(page, "/submit")
  assert.deepEqual(restored.history, { local: "/submit" })
  const { frameTree } = yield* page.send("Page.getFrameTree", {})
  assert.strictEqual(frameTree.frame.url, submittedEntry.url)
  yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
  assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
  return { language: first.language, languages: first.languages }
})

layer(NodeServices.layer, { excludeTestServices: true })("Sync flag page controls", (it) => {
  for (const regular of [true, false]) {
    it.effect(`disable-sync retains local page behavior in ${regular ? "the regular profile" : "a Session"}`, () =>
      Effect.gen(function*() {
        const baseline = yield* controls(regular, false).pipe(Effect.scoped)
        const disabled = yield* controls(regular, true).pipe(Effect.scoped)
        // Compare the setting's effect within each browser. Native default
        // language lists can differ between browser distributions.
        assert.deepEqual(disabled, baseline)
      }))
  }
})
