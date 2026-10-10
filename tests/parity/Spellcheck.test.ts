// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio/driver"
import { Effect, FileSystem, Schema } from "effect"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { trustDirectory } from "./Trust.ts"

const editorDocument = `<!doctype html><div id="editor" contenteditable spellcheck="true" autofocus></div>
<pre id="report"></pre><script>
  const editor = document.querySelector('#editor');
  const report = document.querySelector('#report');
  let version = 0;
  const publish = () => {
    const selection = getSelection();
    report.setAttribute('data-result', JSON.stringify({
      version: ++version, text: editor.textContent, active: document.activeElement === editor,
      owned: editor.contains(selection.anchorNode) && editor.contains(selection.focusNode),
      selected: selection.toString(), anchor: selection.anchorOffset, focus: selection.focusOffset
    }));
  };
  addEventListener('selectionchange', publish);
  editor.addEventListener('input', publish);
  editor.focus();
  publish();
  setInterval(publish, 20);
</script>`

const dictionaryPath = "/edgedl/chrome/dict/en-us-10-2.bdic"
const dictionary = readFileSync(new URL("./fixtures/spellcheck.bdic", import.meta.url))
const fixture = Effect.fn("Spellcheck.fixture")(function*() {
  const requests: Array<string> = []
  const http = createServer((request, response) => {
    const body = request.url === "/ordinary"
      ? "<!doctype html><title>Local page</title>"
      : request.url === "/empty" || request.url === "/prefilled"
      ? `<!doctype html><textarea autofocus spellcheck="true">${
        request.url === "/prefilled" ? "hello water automatic" : ""
      }</textarea>`
      : request.url === "/edit"
      ? editorDocument
      : undefined
    if (body === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": "text/html" }).end(body)
  })
  const https = createHttpsServer({
    // Share the intentionally public leaf key and local CA used by HTTPS controls.
    key: readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url)),
    cert: readFileSync(new URL("./fixtures/spellcheck-download.pem", import.meta.url))
  }, (request, response) => {
    requests.push(request.url ?? "")
    response.writeHead(200, { "content-type": "application/octet-stream" }).end(dictionary)
  })
  return { url: `http://127.0.0.1:${yield* listen(http)}`, dictionaryPort: yield* listen(https), requests }
})

const Report = Schema.Struct({
  version: Schema.Int,
  text: Schema.String,
  active: Schema.Boolean,
  owned: Schema.Boolean,
  selected: Schema.String,
  anchor: Schema.Int,
  focus: Schema.Int
})
const readReport = Effect.fn("Spellcheck.readReport")(function*(page: Page.Page, after = -1) {
  while (true) {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
    if (nodeId > 0) {
      const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
      const index = attributes.indexOf("data-result")
      const value = index < 0 ? undefined : attributes[index + 1]
      if (value !== undefined) {
        const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(value)
        if (report.version > after) return report
      }
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout("10 seconds"))

const command = Effect.fn("Spellcheck.command")(function*(page: Page.Page, name: string) {
  // This embedder command calls the real native word checker on Linux even
  // though that platform has no visible spelling panel. ToggleSpellPanel
  // selects the next misspelled word, which the fixture publishes.
  yield* page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "F2", code: "F2", commands: [name] })
  yield* page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F2", code: "F2" })
  const before = yield* readReport(page)
  return yield* readReport(page, before.version)
})

const spelling = Effect.fn("Spellcheck.spelling")(function*(page: Page.Page) {
  yield* page.send("Input.insertText", { text: "hello forglobantic water" })
  let mixed = yield* readReport(page)
  assert.strictEqual(mixed.text, "hello forglobantic water")
  assert.isTrue(mixed.active)
  for (let attempt = 0; attempt < 30; attempt++) {
    const start = yield* command(page, "MoveToBeginningOfDocument")
    assert.strictEqual(start.text, "hello forglobantic water")
    assert.isTrue(start.active)
    assert.isTrue(start.owned)
    assert.strictEqual(start.anchor, 0)
    assert.strictEqual(start.focus, 0)
    mixed = yield* command(page, "ToggleSpellPanel")
    if (mixed.selected !== "") break
    yield* Effect.sleep("100 millis")
  }
  assert.strictEqual(mixed.selected, "forglobantic")
  assert.strictEqual(mixed.anchor, 6)
  assert.strictEqual(mixed.focus, 18)
  yield* command(page, "SelectAll")
  yield* page.send("Input.insertText", { text: "hello water automatic forglobantic" })
  const start = yield* command(page, "MoveToBeginningOfDocument")
  assert.isTrue(start.owned)
  assert.strictEqual(start.anchor, 0)
  assert.strictEqual(start.focus, 0)
  const correct = yield* command(page, "ToggleSpellPanel")
  assert.strictEqual(correct.text, "hello water automatic forglobantic")
  assert.isTrue(correct.active)
  assert.isTrue(correct.owned)
  assert.strictEqual(correct.selected, "forglobantic")
  assert.strictEqual(correct.anchor, 22)
  assert.strictEqual(correct.focus, 34)
})

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Native spelling", (it) => {
  // Each context starts uncached independently: the original-profile service
  // is shared, so testing both pages after one download could mask demand.
  // This fixture pins en-US to test one selected native dictionary.
  for (const disableSync of [true, false]) {
    for (const cached of [true, false]) {
      // Uncached sync-on cases supply the baseline; cached cases cover the
      // selected flag without repeating the already active native checker.
      if (cached && !disableSync) continue
      for (const regular of [true, false]) {
        it.effect(`disable-sync=${disableSync}, cached=${cached}, ${regular ? "regular profile" : "Session"} loads native spelling`, () =>
          Effect.gen(function*() {
            const fileSystem = yield* FileSystem.FileSystem
            const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-spellcheck-" })
            if (cached) {
              yield* fileSystem.makeDirectory(`${directory}/Dictionaries`)
              yield* fileSystem.writeFile(`${directory}/Dictionaries/en-US-10-2.bdic`, dictionary)
            }
            const site = yield* fixture()
            const connection = yield* launch(
              [
                "--lang=en-US",
                `--host-resolver-rules=MAP redirector.gvt1.com 127.0.0.1:${site.dictionaryPort}`
              ],
              directory,
              { XDG_DATA_HOME: yield* trustDirectory() },
              disableSync ? undefined : { ...Browser.requestSettings, sync: true }
            )
            const beforeTyping = !cached && !disableSync ? [dictionaryPath] : []
            if (beforeTyping.length > 0) {
              yield* Effect.gen(function*() {
                while (site.requests.length === 0) yield* Effect.sleep("20 millis")
              }).pipe(Effect.timeout("15 seconds"))
            }
            // Keep idle and each page resident for their own demand window.
            // These finite waits cover only the mapped dictionary host.
            yield* Effect.sleep("5 seconds")
            assert.deepEqual(site.requests, beforeTyping, "idle dictionary requests")
            const regularPage = regular ? yield* openRegularPage(connection, `${site.url}/ordinary`) : undefined
            const page = regularPage ?? (yield* Page.open(yield* BrowserContext.make(connection)))
            for (const route of ["ordinary", "empty", "prefilled", "edit"]) {
              const navigation = route === "ordinary" && regularPage !== undefined
                ? regularPage.navigation
                : yield* Page.navigate(page, `${site.url}/${route}`, {
                  until: "load",
                  maxWait: "10 seconds"
                })
              assert.strictEqual(navigation.response?.status, 200)
              assert.isFalse(navigation.errorPage)
              yield* Effect.sleep("5 seconds")
              assert.deepEqual(site.requests, beforeTyping, `${route} page dictionary requests before typing`)
            }
            yield* connection.send("Target.activateTarget", { targetId: page.targetId })
            yield* spelling(page)
            const expected = cached ? [] : [dictionaryPath]
            assert.deepEqual(site.requests, expected, "successful loading retains native spelling")
            yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
            assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
            assert.deepEqual(site.requests, expected, "clean shutdown makes no additional download")
          }))
      }
    }
  }
})
