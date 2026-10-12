// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { Connection, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { installableIcon, installableManifest } from "../Installable.ts"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"

/**
 * Serves an installable page. Each page's `run` reaches its manifest and icon, so the
 * requests show which page's browser fetched them.
 */
const fixture = Effect.fn("InstallPrompt.fixture")(function*() {
  const requests: Array<string> = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    requests.push(`${url.pathname}${url.search}`)
    const run = encodeURIComponent(url.searchParams.get("run") ?? "")
    if (url.pathname === "/manifest.json") {
      response.writeHead(200, { "content-type": "application/manifest+json" })
        .end(installableManifest(`/icon.png?run=${run}`))
    } else if (url.pathname === "/icon.png") {
      response.writeHead(200, { "content-type": "image/png" }).end(installableIcon)
    } else if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
        <link rel="manifest" href="/manifest.json?run=${run}">
        <button id="install" style="position:fixed;left:20px;top:20px;width:200px;height:80px">Install</button>
        <pre id="report"></pre><script>
          const report = document.querySelector('#report');
          let deferred;
          addEventListener('beforeinstallprompt', event => {
            event.preventDefault();
            deferred = event;
            report.setAttribute('data-event', JSON.stringify({platforms: event.platforms}));
          });
          document.querySelector('#install').onclick = async () => {
            const settled = promise => Promise.race([
              promise.then(() => 'settled', () => 'settled'),
              new Promise(resolve => setTimeout(() => resolve('pending'), 3000))
            ]);
            const [prompt, choice] = await Promise.all([settled(deferred.prompt()), settled(deferred.userChoice)]);
            report.setAttribute('data-prompt', JSON.stringify({prompt, choice}));
          };
        </script>`)
    } else {
      response.writeHead(404).end()
    }
  })
  const port = yield* listen(server)
  return { url: (run: string) => `http://127.0.0.1:${port}/?run=${run}`, requests }
})

const attribute = Effect.fn("InstallPrompt.attribute")(function*(page: Page.Page, name: string) {
  while (true) {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
    if (nodeId > 0) {
      const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
      const index = attributes.indexOf(name)
      const value = index < 0 ? undefined : attributes[index + 1]
      if (value !== undefined) return value
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout("10 seconds"))

const Offer = Schema.fromJsonString(Schema.Struct({ platforms: Schema.Array(Schema.String) }))
const Answer = Schema.fromJsonString(Schema.Struct({
  prompt: Schema.Literals(["settled", "pending"]),
  choice: Schema.Literals(["settled", "pending"])
}))

/**
 * The platforms the page's `beforeinstallprompt` event offered, or "never"
 * when it has not fired within ten seconds.
 */
const offer = Effect.fn("InstallPrompt.offer")(function*(page: Page.Page) {
  const event = yield* attribute(page, "data-event").pipe(
    Effect.catchTag("TimeoutError", () => Effect.succeed(undefined))
  )
  return event === undefined ? "never" : (yield* Schema.decodeEffect(Offer)(event)).platforms
})

/** Clicks the page's button, which calls `prompt()` with the activation the click gives. */
const prompt = Effect.fn("InstallPrompt.prompt")(function*(connection: Connection.Connection, page: Page.Page) {
  yield* connection.send("Target.activateTarget", { targetId: page.targetId })
  yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 80, y: 50, button: "left", clickCount: 1 })
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 80, y: 50, button: "left", clickCount: 1 })
  return yield* Schema.decodeEffect(Answer)(yield* attribute(page, "data-prompt"))
})

/**
 * Whether the browser checks DCHECKs. Closing a regular window while its
 * install dialog is open fails one of Chromium's own: the dialog's dismissal
 * sends the page the prompt again, through a frame that is already gone
 * (`RenderFrameHostImpl::GetRemoteInterfaces`, from
 * `AppBannerManager::SendBannerDismissed`). A Session opens no dialog.
 */
const checksDchecks = ["dcheck", "asan"].includes(process.env["XRIO_BROWSER_VARIANT"] ?? "")

/**
 * Loads the installable page in a browser of its own, in the regular profile
 * or a Session, requires its `beforeinstallprompt`, clicks its install button,
 * then closes the browser, which must exit cleanly. Returns what `prompt()`
 * and `userChoice` did.
 */
const promptAlone = Effect.fn("InstallPrompt.promptAlone")(function*<E, R>(
  open: (connection: Connection.Connection, url: string) => Effect.Effect<Page.Page, E, R>,
  url: string
) {
  const connection = yield* launch()
  const page = yield* open(connection, url)
  // The click calls prompt() on the event, so the page must have had it.
  assert.deepEqual(yield* offer(page), ["web"])
  const answer = yield* prompt(connection, page)
  yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
  assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
  return answer
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true })("Install prompt", (it) => {
  it.effect("a Session offers an installable page's install prompt, as a regular profile does", () =>
    Effect.gen(function*() {
      const server = yield* fixture()
      const connection = yield* launch()
      const regular = yield* openRegularPage(connection, server.url("regular"))
      const session = yield* openSessionPage(connection, server.url("session"))
      const offered = { regular: yield* offer(regular), session: yield* offer(session) }
      assert.deepEqual(offered, { regular: ["web"], session: ["web"] })
      // The installability check fetches the manifest's icon.
      assert.includeMembers(server.requests, ["/icon.png?run=regular", "/icon.png?run=session"])
    }))

  // A headless screen leaves the install dialog open, so neither promise
  // settles; a Session has nothing to install into and answers the same.
  const waiting = { prompt: "pending", choice: "pending" } as const

  it.effect("a Session's install prompt waits for a person, as a regular profile's does", () =>
    Effect.gen(function*() {
      const server = yield* fixture()
      assert.deepEqual(yield* promptAlone(openSessionPage, server.url("session")), waiting)
    }))

  it.effect.skipIf(checksDchecks)(
    "a regular profile's install prompt waits for a person",
    () =>
      Effect.gen(function*() {
        const server = yield* fixture()
        assert.deepEqual(yield* promptAlone(openRegularPage, server.url("regular")), waiting)
      })
  )
})
