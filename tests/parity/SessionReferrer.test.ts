// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openPageIn } from "../SessionPage.ts"
import { launch } from "./Launch.ts"
import { crossSite, headerValue, listen } from "./Server.ts"

// The referring page: one link, where a click lands, to the page its query
// names, under Chrome's default referrer policy.
const referringPage = (to: string) =>
  `<!doctype html><a href="${to}" style="position:fixed;left:0;top:0;width:400px;height:200px">a result</a>`

// The page arrived at, which reports what its scripts read of how it was reached.
const arrivedPage = `<!doctype html><script>
  fetch("/report?" + new URLSearchParams({
    arrival: location.search.slice(1),
    referrer: document.referrer,
    historyLength: history.length,
    navigationType: navigation.activation.navigationType
  }));
</script>`

/** The referring page on 127.0.0.1's `port`, with a link to `target`. */
const referringUrl = (port: number, arrival: string, target: string) =>
  `http://127.0.0.1:${port}/from?${new URLSearchParams({ arrival, to: target }).toString()}`

/** The referer a link on `referring` sends to another origin under Chrome's default policy: its origin alone. */
const refererFrom = (referring: string) => `${new URL(referring).origin}/`

/** What the scripts of a page arrived at read of how it was reached. */
interface View {
  readonly referrer: string
  readonly historyLength: string
  readonly navigationType: string
}

interface Received {
  /** The path and query. */
  readonly target: string
  /** Names and values alternating, in the order the request sent them. */
  readonly headers: ReadonlyArray<string>
}

/**
 * Two servers on loopback with the same pages: `site`, whose pages are
 * arrived at, and `other`, on another port. A link to `site`'s `localhost`
 * from its 127.0.0.1 is cross-site; one to its 127.0.0.1 from `other`'s is
 * same-site, since a site leaves out the port.
 */
const fixture = Effect.fn("SessionReferrer.fixture")(function*() {
  const received: Array<Received> = []
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    const target = request.url ?? "/"
    received.push({ target, headers: [...request.rawHeaders] })
    const [path, query = ""] = target.split("?")
    const body = path === "/from"
      ? referringPage(new URLSearchParams(query).get("to") ?? "")
      : path === "/to"
      ? arrivedPage
      : ""
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(body)
  }
  const site = yield* listen(createServer(answer))
  const other = yield* listen(createServer(answer))
  const to = (arrival: string) => `http://127.0.0.1:${site}/to?${arrival}`

  /** Every request for the page arrived at as `arrival`, once `count` have come. */
  const arrivals = Effect.fn("SessionReferrer.arrivals")(function*(arrival: string, count: number) {
    const sent = () => received.filter((request) => request.target === `/to?${arrival}`)
    for (let polls = 0; polls < 100 && sent().length < count; polls++) yield* Effect.sleep("50 millis")
    assert.lengthOf(sent(), count, `requests for ${arrival}`)
    return sent().map((request) => request.headers)
  })

  /** What the page arrived at as `arrival` first read of how it was reached. */
  const viewOf = Effect.fn("SessionReferrer.viewOf")(function*(arrival: string) {
    const report = () =>
      received.map((request) => request.target.split("?"))
        .filter(([path]) => path === "/report")
        .map(([, query]) => new URLSearchParams(query))
        .find((fields) => fields.get("arrival") === arrival)
    for (let polls = 0; polls < 100 && report() === undefined; polls++) yield* Effect.sleep("50 millis")
    const fields = report()
    if (fields === undefined) return assert.fail(`no report from ${arrival}`)
    const view: View = {
      referrer: fields.get("referrer") ?? "",
      historyLength: fields.get("historyLength") ?? "",
      navigationType: fields.get("navigationType") ?? ""
    }
    return view
  })

  return {
    received,
    arrivals,
    viewOf,
    /** The page to arrive at as `arrival`, and a page of another site with a link to it. */
    fromAnotherSite: (arrival: string) => {
      const target = crossSite(to(arrival))
      return { target, referring: referringUrl(site, arrival, target) }
    },
    /** The same, from a page of the same site on another port. */
    fromTheSameSite: (arrival: string) => ({
      target: to(arrival),
      referring: referringUrl(other, arrival, to(arrival))
    })
  }
})

/** A trusted click with `button` on the referring page's link. */
const click = Effect.fn("SessionReferrer.click")(function*(page: Page.Page, button: "left" | "middle") {
  for (const type of ["mousePressed", "mouseReleased"] as const) {
    yield* page.send("Input.dispatchMouseEvent", { type, x: 200, y: 100, button, clickCount: 1 })
  }
})

/** Headers without `name`, names and values alternating. */
const without = (headers: ReadonlyArray<string>, name: string) =>
  headers.filter((_, index) => headers[index - (index % 2)]?.toLowerCase() !== name)

/** Checks that no request the fixture received sent a referer with `Sec-Fetch-Site: none`. */
const noRefererWithNone = (received: ReadonlyArray<Received>) => {
  for (const { target, headers } of received) {
    if (headerValue(headers, "referer") !== undefined) {
      assert.notStrictEqual(headerValue(headers, "sec-fetch-site"), "none", target)
    }
  }
}

layer(NodeServices.layer, { excludeTestServices: true })("Session referrer", (it) => {
  it.effect(
    "a Session's navigation given a referrer sends a click's request on its link but for revalidation, and reads as the link opened in a new tab",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch()
        for (
          const [kind, pagesFor] of [["cross-site", served.fromAnotherSite], [
            "same-site",
            served.fromTheSameSite
          ]] as const
        ) {
          // A click on the link, and a reload of the page it reaches.
          const clicked = pagesFor(`clicked-${kind}`)
          const clicking = yield* openPageIn(yield* BrowserContext.make(connection), clicked.referring)
          yield* click(clicking, "left")
          yield* served.viewOf(`clicked-${kind}`)
          yield* clicking.send("Page.reload", {})
          const [byClick = [], byClickReload = []] = yield* served.arrivals(`clicked-${kind}`, 2)

          // The link opened in a new tab, which a middle click opens.
          const opened = pagesFor(`tab-${kind}`)
          yield* click(yield* openPageIn(yield* BrowserContext.make(connection), opened.referring), "middle")
          const inNewTab = yield* served.viewOf(`tab-${kind}`)
          const [byNewTab = []] = yield* served.arrivals(`tab-${kind}`, 1)

          // The navigation given a referrer, in a page opened as the Engine
          // opens one, and a reload of the page it reaches.
          const referred = pagesFor(`referred-${kind}`)
          const page = yield* Page.open(yield* BrowserContext.make(connection))
          yield* page.send("Page.navigate", { url: referred.target, referrer: referred.referring })
          const view = yield* served.viewOf(`referred-${kind}`)
          yield* page.send("Page.reload", {})
          const [request = [], reload = []] = yield* served.arrivals(`referred-${kind}`, 2)

          assert.strictEqual(headerValue(request, "sec-fetch-site"), kind, kind)
          assert.strictEqual(headerValue(request, "referer"), refererFrom(referred.referring), kind)
          // A click's request, header for header and in order, but for the
          // validation a Session's navigations from DevTools ask for, where a
          // reload of the clicked page puts it; and its reload is that reload.
          assert.strictEqual(headerValue(request, "cache-control"), "max-age=0", kind)
          assert.isUndefined(headerValue(byClick, "cache-control"), kind)
          assert.deepStrictEqual(without(request, "cache-control"), byClick, kind)
          assert.deepStrictEqual(byNewTab, byClick, kind)
          assert.deepStrictEqual(request, byClickReload, kind)
          assert.deepStrictEqual(reload, byClickReload, kind)
          // What its page reads of how it was reached is a new tab's.
          assert.deepStrictEqual(view, inNewTab, kind)
          assert.deepStrictEqual(view, {
            referrer: refererFrom(referred.referring),
            historyLength: "1",
            navigationType: "replace"
          }, kind)
        }
        noRefererWithNone(served.received)
      })
  )

  it.effect(
    "a Session's navigation given a referrer in a tab that has shown a page adds to its history, and going back keeps its Sec-Fetch-Site",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        // Without the back/forward cache, so that going back asks the server
        // for the page again.
        const connection = yield* launch(["--disable-back-forward-cache"])
        const page = yield* openPageIn(yield* BrowserContext.make(connection), served.fromAnotherSite("first").target)
        const later = served.fromAnotherSite("later")
        yield* page.send("Page.navigate", { url: later.target, referrer: later.referring })
        // The tab's blank page, its first page and this one, as a click pushes it.
        assert.deepStrictEqual(yield* served.viewOf("later"), {
          referrer: refererFrom(later.referring),
          historyLength: "3",
          navigationType: "push"
        })
        yield* Page.navigate(page, served.fromAnotherSite("onward").target, { until: "load", maxWait: "10 seconds" })
        const { currentIndex, entries } = yield* page.send("Page.getNavigationHistory")
        const back = entries[currentIndex - 1]
        assert.strictEqual(back?.url, later.target)
        yield* page.send("Page.navigateToHistoryEntry", { entryId: back?.id ?? 0 })
        const [first = [], again = []] = yield* served.arrivals("later", 2)
        for (const [which, request] of [["navigation", first], ["back", again]] as const) {
          assert.strictEqual(headerValue(request, "sec-fetch-site"), "cross-site", which)
          assert.strictEqual(headerValue(request, "referer"), refererFrom(later.referring), which)
        }
        noRefererWithNone(served.received)
      })
  )

  it.effect("a Session's navigation given a referrer to a page that is neither http nor https keeps its own origin", () =>
    Effect.gen(function*() {
      const served = yield* fixture()
      const connection = yield* launch()
      const { referring } = served.fromAnotherSite("blank")
      const page = yield* Page.open(yield* BrowserContext.make(connection))
      const { loaderId } = yield* page.send("Page.navigate", { url: "about:blank", referrer: referring })
      // Once the navigation has committed, a blank page started from the
      // referrer's origin would have taken that origin as its own, which its
      // scripts read as `self.origin`. The frame's `securityOrigin` in
      // `Page.getFrameTree` reads the same with or without that origin, so
      // the test asks the page.
      for (let polls = 0; polls < 100; polls++) {
        const { frameTree: { frame } } = yield* page.send("Page.getFrameTree")
        if (frame.loaderId === loaderId) {
          const { result } = yield* page.send("Runtime.evaluate", { expression: "self.origin", returnByValue: true })
          assert.strictEqual(result.value, "null")
          return
        }
        yield* Effect.sleep("50 millis")
      }
      assert.fail("the blank page did not commit")
    }))

  it.effect("a Session's navigation without a referrer stays as Chrome's", () =>
    Effect.gen(function*() {
      const served = yield* fixture()
      const connection = yield* launch()
      const { target } = served.fromAnotherSite("typed")
      yield* Page.navigate(yield* Page.open(yield* BrowserContext.make(connection)), target, {
        until: "load",
        maxWait: "10 seconds"
      })
      const [request = []] = yield* served.arrivals("typed", 1)
      assert.strictEqual(headerValue(request, "sec-fetch-site"), "none")
      assert.isUndefined(headerValue(request, "referer"))
      // The blank page the tab opened with stays in its history.
      assert.deepStrictEqual(yield* served.viewOf("typed"), {
        referrer: "",
        historyLength: "2",
        navigationType: "push"
      })
    }))

  it.effect("the regular profile's navigation given a referrer stays as Chrome's", () =>
    Effect.gen(function*() {
      const served = yield* fixture()
      const connection = yield* launch()
      const { target, referring } = served.fromAnotherSite("regular")
      const page = yield* openRegularPage(connection, referring)
      yield* page.send("Page.navigate", { url: target, referrer: referring })
      const [request = []] = yield* served.arrivals("regular", 1)
      assert.strictEqual(headerValue(request, "sec-fetch-site"), "none")
      assert.strictEqual(headerValue(request, "referer"), refererFrom(referring))
    }))
})
