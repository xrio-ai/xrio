// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Page } from "@xrio/driver"
import { Effect } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { launch } from "./Launch.ts"
import { headerValue, listen } from "./Server.ts"

// A page that makes seven kinds of request of its own: a stylesheet, a script,
// an image, a frame, a fetch, an XHR, and once the fetch and the XHR have
// answered, a navigation of its own.
const page = `<!doctype html><link rel="stylesheet" href="/style.css"><script src="/script.js"></script>
<img src="/image.png"><iframe src="/frame"></iframe><script>
  Promise.all([
    fetch("/fetch"),
    new Promise((done) => { const xhr = new XMLHttpRequest(); xhr.onloadend = done; xhr.open("GET", "/xhr"); xhr.send(); })
  ]).then(() => setTimeout(() => { location.href = "/own"; }, 200));
</script>`

// A page that has a service worker control its scope, and the worker, which
// answers each navigation with the cache mode its request came with and
// whether it is a reload.
const controlled = `<!doctype html><script>
  navigator.serviceWorker.register("/worker.js").then(() => navigator.serviceWorker.ready)
    .then(() => document.body.setAttribute("data-ready", ""));
</script>`
const worker = `self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(new Response("<!doctype html><p id=cache>" + event.request.cache + " "
    + event.request.isReloadNavigation + "</p>", { headers: { "content-type": "text/html" } }));
});`

const html = (body: string) => ({ type: "text/html", body })
const answers: Readonly<Record<string, { readonly type: string; readonly body: string }>> = {
  "/page": html(page),
  "/own": html("<!doctype html><p>own</p>"),
  "/controlled": html(controlled),
  "/worker.js": { type: "text/javascript", body: worker }
}

interface Site {
  readonly url: (target: string) => string
  /** Every request's raw headers, by path and query, in arrival order. */
  readonly requests: ReadonlyMap<string, ReadonlyArray<ReadonlyArray<string>>>
}

const fixture = Effect.fn("SessionRevalidation.fixture")(function*() {
  const requests = new Map<string, Array<ReadonlyArray<string>>>()
  const server = createServer((request, response) => {
    const target = request.url ?? "/"
    requests.set(target, [...(requests.get(target) ?? []), [...request.rawHeaders]])
    const [path = "/", query = ""] = target.split("?")
    if (path === "/hop") {
      response.writeHead(302, { location: `/page?${query}` }).end()
      return
    }
    const answer = answers[path] ?? { type: "text/plain", body: "" }
    // Not stored, so that going back asks the server for the page again.
    response.writeHead(200, { "content-type": answer.type, "cache-control": "no-store" }).end(answer.body)
  })
  const port = yield* listen(server)
  const site: Site = { url: (target) => `http://127.0.0.1:${port}${target}`, requests }
  return site
})

/** Waits until the fixture has received `count` requests for `target`. */
const requested = Effect.fn("SessionRevalidation.requested")(function*(site: Site, target: string, count: number = 1) {
  for (let polls = 0; polls < 100 && (site.requests.get(target)?.length ?? 0) < count; polls++) {
    yield* Effect.sleep("50 millis")
  }
  const sent = site.requests.get(target) ?? []
  assert.isAtLeast(sent.length, count, `requests for ${target}`)
  return sent
})

/** Header names, lowercased, in the order the request sent them. */
const names = (raw: ReadonlyArray<string>) =>
  raw.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase())

const navigate = (opened: Page.Page, url: string) =>
  Page.navigate(opened, url, { until: "load", maxWait: "10 seconds" })

/** Waits until the element `selector` is in the page, and returns its text. */
const textOf = Effect.fn("SessionRevalidation.textOf")(function*(opened: Page.Page, selector: string) {
  for (let polls = 0; polls < 100; polls++) {
    const { root } = yield* opened.send("DOM.getDocument", {})
    const { nodeId } = yield* opened.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    if (nodeId > 0) {
      const { outerHTML } = yield* opened.send("DOM.getOuterHTML", { nodeId })
      return outerHTML.replace(/<[^>]*>/g, "")
    }
    yield* Effect.sleep("50 millis")
  }
  return assert.fail(`no ${selector} in the page`)
})

/**
 * Once the page's service worker controls its scope, the cache mode and
 * reload flag the worker reports for a navigation from DevTools to another
 * page in it.
 */
const workerSees = Effect.fn("SessionRevalidation.workerSees")(function*(site: Site, opened: Page.Page) {
  yield* textOf(opened, "body[data-ready]")
  yield* navigate(opened, site.url("/controlled?again"))
  return yield* textOf(opened, "#cache")
})

const pageRequests = ["/style.css", "/script.js", "/image.png", "/frame", "/fetch", "/xhr", "/own"]

layer(NodeServices.layer, { excludeTestServices: true })("Session revalidation", (it) => {
  it.effect("a Session's navigation from DevTools revalidates as a reload, and the page's own requests do not", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch()
      yield* openSessionPage(connection, site.url("/hop?session"))
      yield* requested(site, "/own")
      // The navigation and its redirect each ask for validation, as Chrome's reload does.
      for (const target of ["/hop?session", "/page?session"]) {
        const sent = site.requests.get(target) ?? []
        assert.strictEqual(sent.length, 1, target)
        assert.strictEqual(headerValue(sent[0] ?? [], "cache-control"), "max-age=0", target)
        assert.isUndefined(headerValue(sent[0] ?? [], "pragma"), target)
      }
      for (const target of pageRequests) {
        const sent = site.requests.get(target) ?? []
        assert.isNotEmpty(sent, target)
        for (const raw of sent) assert.isUndefined(headerValue(raw, "cache-control"), target)
      }
      // In a reload's place: the same header names in the same order as a
      // reload of the page sends, in a page of its own that navigates nowhere.
      const reloaded = yield* openSessionPage(connection, site.url("/own?reload"))
      yield* reloaded.send("Page.reload", {})
      const [first, reload] = yield* requested(site, "/own?reload", 2)
      assert.deepStrictEqual(names(first ?? []), names(reload ?? []))
    }))

  it.effect("a Session's history navigation from DevTools asks for no validation, as Chrome's", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      // Without the back/forward cache, so that going back always asks the
      // server for the page.
      const connection = yield* launch(["--disable-back-forward-cache"])
      const opened = yield* openSessionPage(connection, site.url("/own?first"))
      yield* navigate(opened, site.url("/own?second"))
      const { currentIndex, entries } = yield* opened.send("Page.getNavigationHistory")
      const back = entries[currentIndex - 1]
      assert.isDefined(back)
      yield* opened.send("Page.navigateToHistoryEntry", { entryId: back?.id ?? 0 })
      const [first, again] = yield* requested(site, "/own?first", 2)
      assert.strictEqual(headerValue(first ?? [], "cache-control"), "max-age=0")
      assert.isUndefined(headerValue(again ?? [], "cache-control"))
    }))

  it.effect("a service worker controlling a Session's page sees a reload's cache mode, and Chrome's elsewhere", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch()
      const session = yield* openSessionPage(connection, site.url("/controlled?session"))
      assert.strictEqual(yield* workerSees(site, session), "no-cache false")
      const regular = yield* openRegularPage(connection, site.url("/controlled?regular"))
      assert.strictEqual(yield* workerSees(site, regular), "default false")
    }))

  it.effect("the regular profile's navigation from DevTools asks for no validation, as Chrome's", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch()
      const opened = yield* openRegularPage(connection, site.url("/page?regular"))
      assert.isFalse(opened.navigation.errorPage)
      const sent = site.requests.get("/page?regular")?.[0] ?? []
      assert.isNotEmpty(sent)
      assert.isUndefined(headerValue(sent, "cache-control"))
    }))
})
