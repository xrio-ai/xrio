// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Schema, Stream } from "effect"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { createServer as createTcpServer } from "node:net"
import { openRegularPage } from "../RegularPage.ts"
import { openPageIn } from "../SessionPage.ts"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { NetLog, preconnectGroups } from "./NetLog.ts"
import { crossSite, headerValue, listen } from "./Server.ts"
import { onLinux } from "./Skips.ts"
import { trustDirectory } from "./Trust.ts"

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
    navigationType: navigation.activation.navigationType,
    redirectCount: performance.getEntriesByType("navigation")[0].redirectCount
  }));
</script>`

// A service worker, active as soon as it is installed, that answers a
// navigation to its origin's `/goto` with a page of its own, and the first
// navigation to its origin's `/sw-back` with a redirect back to the fixture's
// TLS page on 127.0.0.1 it was sent through.
const serviceWorker = `self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))
let returned = false
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url)
  if (url.pathname === "/goto") {
    event.respondWith(new Response("<!doctype html><title>worker</title>", { headers: { "content-type": "text/html" } }))
  } else if (url.pathname === "/sw-back" && !returned) {
    returned = true
    const back = "https://127.0.0.1:" + url.port + "/goto?" + new URLSearchParams({ url: event.request.url }).toString()
    event.respondWith(Response.redirect(back, 302))
  }
})`

// A page that registers the worker, titled "ready" once it is active.
const workerPage = `<!doctype html><script>
  navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => {
    document.title = "ready"
  });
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
  readonly redirectCount: string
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
    if (path === "/goto") {
      const location = new URLSearchParams(query).get("url") ?? ""
      response.writeHead(302, { location, "cache-control": "no-store" }).end()
      return
    }
    if (path === "/hinted" && request.headers["sec-ch-ua-platform-version"] === undefined) {
      response.writeHead(200, {
        "content-type": "text/html",
        "cache-control": "no-store",
        "accept-ch": "Sec-CH-UA-Platform-Version",
        "critical-ch": "Sec-CH-UA-Platform-Version"
      }).end("")
      return
    }
    if (path === "/back") {
      const self = `https://${request.headers.host ?? ""}${target}`
      response.writeHead(302, {
        location: `/goto?${new URLSearchParams({ url: self }).toString()}`,
        "cache-control": "no-store"
      })
        .end()
      return
    }
    if (path === "/sw.js") {
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(serviceWorker)
      return
    }
    const body = path === "/from"
      ? referringPage(new URLSearchParams(query).get("to") ?? "")
      : path === "/to"
      ? arrivedPage
      : path === "/worker"
      ? workerPage
      : ""
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(body)
  }
  const site = yield* listen(createServer(answer))
  const other = yield* listen(createServer(answer))
  // The same pages over TLS, with a certificate for 127.0.0.1 that a browser
  // launched with `trustDirectory` trusts.
  const secure = yield* listen(createHttpsServer({
    key: readFileSync(new URL("./fixtures/network-time-key.pem", import.meta.url)),
    cert: readFileSync(new URL("./fixtures/network-time-valid.pem", import.meta.url))
  }, answer))
  const secureUrl = (target: string) => `https://127.0.0.1:${secure}${target}`
  /** The https page a navigation to `target` is sent through, at `path` on the fixture's TLS origin. */
  const throughSecure = (path: string, target: string) =>
    secureUrl(`${path}?${new URLSearchParams({ url: target }).toString()}`)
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
      navigationType: fields.get("navigationType") ?? "",
      redirectCount: fields.get("redirectCount") ?? ""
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
    /**
     * The page to arrive at as `arrival`, from another site, through a
     * redirect of a third page, `goto`, on the referring page's site, which
     * the referring page links to.
     */
    throughRedirect: (arrival: string) => {
      const target = crossSite(to(arrival))
      const goto = `http://127.0.0.1:${other}/goto?${new URLSearchParams({ url: target }).toString()}`
      // The same redirecting page over https, as a navigation is sent through it, which nothing reaches.
      const through = `https://127.0.0.1:${other}/goto?${new URLSearchParams({ url: target }).toString()}`
      return { target, goto, through, referring: referringUrl(site, arrival, goto) }
    },
    /** A page of the fixture's TLS origin, at `path`. */
    secureUrl,
    /**
     * The page to arrive at as `arrival`, from another site, sent through the
     * fixture's TLS origin at `path`, as `/goto` or a page that stays.
     */
    throughSecure: (arrival: string, path: string) => {
      const target = crossSite(to(arrival))
      return { target, through: throughSecure(path, target) }
    },
    /**
     * A page of the fixture's TLS origin that redirects back to the page a
     * navigation to it is sent through, its origin's `/goto` for it, as
     * `arrival`.
     */
    backThroughSecure: (arrival: string) => {
      const target = secureUrl(`/back?${arrival}`)
      return { target, through: throughSecure("/goto", target) }
    },
    /**
     * The page to arrive at as `arrival`, from another site, through the
     * fixture's https `/goto` on 127.0.0.1's TLS origin, which the referring
     * page links to.
     */
    throughSecureRedirect: (arrival: string) => {
      const target = crossSite(to(arrival))
      const through = throughSecure("/goto", target)
      return { target, through, referring: referringUrl(site, arrival, through) }
    },
    /** A page of the fixture's TLS server on `localhost`, another origin than 127.0.0.1's, at `path`. */
    secureLocalhostUrl: (path: string) => `https://localhost:${secure}${path}`,
    /**
     * A page on `localhost`'s TLS origin, whose worker redirects the
     * navigation back to the page it was sent through on 127.0.0.1's, as
     * `arrival`.
     */
    swBackThroughSecure: (arrival: string) => {
      const target = `https://localhost:${secure}/sw-back?${arrival}`
      return { target, through: throughSecure("/goto", target) }
    },
    /** A page of another site that asks for a client hint critically, sent through the fixture's TLS origin. */
    hintedThroughSecure: (arrival: string) => {
      const target = crossSite(`http://127.0.0.1:${site}/hinted?${arrival}`)
      return { target, through: throughSecure("/goto", target) }
    },
    /** The page to arrive at as `arrival` on the fixture's TLS origin, through its own `/goto`. */
    sameOrigin: (arrival: string) => {
      const target = secureUrl(`/to?${arrival}`)
      return { target, through: throughSecure("/goto", target) }
    },
    /**
     * A page of another site that asks for a client hint critically, as
     * `arrival`, through a redirect of a third page, `goto`.
     */
    hintedThroughRedirect: (arrival: string) => {
      const target = crossSite(`http://127.0.0.1:${site}/hinted?${arrival}`)
      const goto = `http://127.0.0.1:${other}/goto?${new URLSearchParams({ url: target }).toString()}`
      const through = `https://127.0.0.1:${other}/goto?${new URLSearchParams({ url: target }).toString()}`
      return { target, goto, through }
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

/**
 * A browser that keeps its NetLog, with Google's host mapped to a loopback
 * listener that counts the connections opened to it and closes each, and,
 * once the browser has closed, the preconnects it asked for to Google's
 * origin and the connections it opened there.
 */
const withGoogleCounted = Effect.fn("SessionReferrer.withGoogleCounted")(function*() {
  let connections = 0
  const google = yield* listen(createTcpServer((socket) => {
    connections++
    socket.destroy()
  }))
  const fileSystem = yield* FileSystem.FileSystem
  const logPath = `${yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-session-referrer-" })}/netlog.json`
  const connection = yield* launch([
    `--log-net-log=${logPath}`,
    `--host-resolver-rules=MAP www.google.com 127.0.0.1:${google}, EXCLUDE 127.0.0.1, EXCLUDE localhost`
  ])
  const closed = Effect.fn("SessionReferrer.closed")(function*() {
    // Whatever the browser would open at a navigation's start has been asked for once the page has loaded.
    yield* connection.send("Browser.close").pipe(Effect.ignore)
    assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    const log = yield* Schema.decodeEffect(NetLog)(yield* fileSystem.readFileString(logPath))
    return { preconnects: yield* preconnectGroups(log, "www.google.com"), connections }
  })
  return { connection, closed }
})

/** The page's title, once it is `expected`, or what it is after a few seconds. */
const titleOf = Effect.fn("SessionReferrer.titleOf")(function*(page: Page.Page, expected: string) {
  let title = ""
  for (let polls = 0; polls < 100 && title !== expected; polls++) {
    const read = yield* page.send("Runtime.evaluate", { expression: "document.title", returnByValue: true })
    title = typeof read.result.value === "string" ? read.result.value : ""
    if (title !== expected) yield* Effect.sleep("50 millis")
  }
  return title
})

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
    "a Session's navigation given a referrer sends a click's request on its link, and reads as the link opened in a new tab",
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
          // The page's script reports before the browser may have made it the
          // tab's active page, which a reload needs.
          yield* Page.untilActive(clicking)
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
          yield* Page.untilActive(page)
          yield* page.send("Page.reload", {})
          const [request = [], reload = []] = yield* served.arrivals(`referred-${kind}`, 2)

          assert.strictEqual(headerValue(request, "sec-fetch-site"), kind, kind)
          assert.strictEqual(headerValue(request, "referer"), refererFrom(referred.referring), kind)
          // A click's request, header for header and in order, without the
          // validation a Session's other navigations from DevTools ask for;
          // and its reload is the clicked page's.
          assert.isUndefined(headerValue(request, "cache-control"), kind)
          assert.deepStrictEqual(request, byClick, kind)
          assert.deepStrictEqual(byNewTab, byClick, kind)
          assert.deepStrictEqual(reload, byClickReload, kind)
          // What its page reads of how it was reached is a new tab's.
          assert.deepStrictEqual(view, inNewTab, kind)
          assert.deepStrictEqual(view, {
            referrer: refererFrom(referred.referring),
            historyLength: "1",
            navigationType: "replace",
            redirectCount: "0"
          }, kind)
        }
        noRefererWithNone(served.received)
      })
  )

  it.effect(
    "a navigation sent through a page the browser answers sends the redirect's next request as a click through a redirect does",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch()
        // A click on the link, which the site's own redirect sends on.
        const clicked = served.throughRedirect("clicked")
        yield* click(yield* openPageIn(yield* BrowserContext.make(connection), clicked.referring), "left")
        yield* served.viewOf("clicked")
        const [byClick = []] = yield* served.arrivals("clicked", 1)
        // The link opened in a new tab.
        const opened = served.throughRedirect("tab")
        yield* click(yield* openPageIn(yield* BrowserContext.make(connection), opened.referring), "middle")
        const inNewTab = yield* served.viewOf("tab")
        const [byNewTab = []] = yield* served.arrivals("tab", 1)
        assert.deepStrictEqual(byNewTab, byClick)

        // The navigation sent through the redirecting page, given the referrer,
        // whose request the browser answers with the redirect before it is
        // sent: alone, and beside a pattern that holds every document at its
        // response, as the Engine's navigation that reads a document does.
        for (const responses of [false, true]) {
          const name = responses ? "answered-beside-responses" : "answered"
          const referred = served.throughRedirect(name)
          const page = yield* Page.open(yield* BrowserContext.make(connection))
          const paused: Array<{ readonly url: string; readonly status: number | undefined }> = []
          if (responses) {
            const pausedEvents = yield* page.listen("Fetch.requestPaused")
            yield* pausedEvents.pipe(
              Stream.runForEach((event) => {
                paused.push({ url: event.request.url, status: event.responseStatusCode })
                return page.send("Fetch.continueRequest", { requestId: event.requestId })
              }),
              Effect.forkScoped
            )
            yield* page.send("Fetch.enable", {
              patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }]
            })
          }
          yield* connection.send("Xrio.navigateThrough", {
            targetId: page.targetId,
            url: referred.target,
            through: referred.through,
            referrer: referred.referring
          })
          // Fetch is shown the responses as for a redirect from the network: the page sent through's 302, which
          // is sent on, then the page's own. Nothing of the request for the page sent through was sent.
          assert.deepStrictEqual(
            paused,
            responses ? [{ url: referred.through, status: 302 }, { url: referred.target, status: 200 }] : [],
            name
          )
          const view = yield* served.viewOf(name)
          const [request = []] = yield* served.arrivals(name, 1)
          // No request reached the redirecting page.
          assert.isUndefined(served.received.find(({ target }) => target.startsWith("/goto?") && target.includes(name)))
          assert.deepStrictEqual(request, byClick, name)
          assert.deepStrictEqual(view, inNewTab, name)
          assert.deepStrictEqual(view, {
            referrer: refererFrom(referred.referring),
            historyLength: "1",
            navigationType: "replace",
            redirectCount: "0"
          }, name)
        }
        noRefererWithNone(served.received)
      })
  )

  it.effect(
    "a navigation sent through a page the browser answers opens no connection to that page's origin",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const { connection, closed } = yield* withGoogleCounted()
        // A link on Google's results, through its redirecting page, which the browser answers.
        const { target } = served.fromAnotherSite("through-google")
        const goto = `https://www.google.com/goto?${new URLSearchParams({ url: target }).toString()}`
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through: goto,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.strictEqual((yield* served.viewOf("through-google")).referrer, "https://www.google.com/")
        const [request = []] = yield* served.arrivals("through-google", 1)
        assert.strictEqual(headerValue(request, "sec-fetch-site"), "cross-site")
        assert.deepStrictEqual(yield* closed(), { preconnects: [], connections: 0 })
      })
  )

  it.effect(
    "a navigation sent through a page the browser answers is answered again when the site asks for a client hint critically, as the network's redirect is followed again",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch()
        // Through the site's own redirect, from the network.
        const network = served.hintedThroughRedirect("critical-network")
        const networkPage = yield* Page.open(yield* BrowserContext.make(connection))
        assert.isUndefined(
          (yield* networkPage.send("Page.navigate", {
            url: network.goto,
            referrer: "https://www.google.com/",
            referrerPolicy: "origin"
          })).errorText
        )
        // Through the page the browser answers.
        const answered = served.hintedThroughRedirect("critical-answered")
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: answered.target,
          through: answered.through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        const hints = (arrival: string) =>
          served.received.filter((request) => request.target === `/hinted?${arrival}`)
            .map((request) => headerValue(request.headers, "sec-ch-ua-platform-version") !== undefined)
        const sentThrough = (arrival: string) =>
          served.received.filter(({ target: sent }) => sent.startsWith("/goto?") && sent.includes(arrival)).length
        // The first request, then the restart's from the page sent through, as after the network's redirect.
        assert.lengthOf(hints("critical-network"), 2)
        assert.deepStrictEqual(hints("critical-answered"), hints("critical-network"))
        // The network's redirect page was asked twice; the page the browser answers, never.
        assert.deepStrictEqual([sentThrough("critical-network"), sentThrough("critical-answered")], [2, 0])
      })
  )

  it.effect(
    "a navigation sent through a page the browser answers is reported as a redirect from that page",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch()
        const referred = served.throughRedirect("reported")
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const sent = yield* page.listen("Network.requestWillBeSent")
        const reports: Array<{ readonly url: string; readonly redirectStatus: number | undefined }> = []
        yield* sent.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "Document") {
                reports.push({ url: event.request.url, redirectStatus: event.redirectResponse?.status })
              }
            })
          ),
          Effect.forkScoped
        )
        yield* page.send("Network.enable", {})
        yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: referred.target,
          through: referred.through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.deepStrictEqual(reports, [
          { url: referred.through, redirectStatus: undefined },
          { url: referred.target, redirectStatus: 302 }
        ])
      })
  )

  // The trust store for the fixture's TLS origin is an NSS store, which Linux alone reads.
  it.effect.skipIf(!onLinux)(
    "a navigation sent through a page the browser answers is answered before a service worker for that page sees it",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const context = yield* BrowserContext.make(connection)
        // A worker active for the page's origin, which answers a navigation to it from DevTools itself.
        assert.strictEqual(yield* titleOf(yield* openPageIn(context, served.secureUrl("/worker")), "ready"), "ready")
        const { target, through } = served.throughSecure("worker", "/goto")
        const plain = yield* Page.open(context)
        yield* plain.send("Page.navigate", { url: through })
        assert.strictEqual(yield* titleOf(plain, "worker"), "worker")
        // Sent through that page, the navigation is answered first, and arrives.
        const page = yield* Page.open(context)
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        assert.strictEqual((yield* served.viewOf("worker")).redirectCount, "0")
        // Neither navigation reached the page's server.
        assert.isUndefined(served.received.find(({ target: sent }) => sent.startsWith("/goto?")))
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through a page the browser answers leaves a site's redirect back to that page to its service worker",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const context = yield* BrowserContext.make(connection)
        assert.strictEqual(yield* titleOf(yield* openPageIn(context, served.secureUrl("/worker")), "ready"), "ready")
        // The page arrived at redirects back to the page the navigation was sent through.
        const { target, through } = served.backThroughSecure("back")
        const page = yield* Page.open(context)
        yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        // The first request for that page was answered, the site's redirect back to it was the worker's.
        assert.strictEqual(yield* titleOf(page, "worker"), "worker")
        assert.lengthOf(served.received.filter(({ target: sent }) => sent === "/back?back"), 1)
        assert.isUndefined(served.received.find(({ target: sent }) => sent.startsWith("/goto?")))
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through a page the browser answers leaves a service worker's redirect back to that page to the network",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const context = yield* BrowserContext.make(connection)
        // The destination's worker, on another origin than the page the navigation is sent through.
        assert.strictEqual(
          yield* titleOf(yield* openPageIn(context, served.secureLocalhostUrl("/worker")), "ready"),
          "ready"
        )
        const { target, through } = served.swBackThroughSecure("sw-back")
        const page = yield* Page.open(context)
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        // The first request was answered; the worker's redirect back went to the server, whose redirect led to the
        // destination, which the worker sent on the second time.
        assert.lengthOf(served.received.filter(({ target: sent }) => sent.startsWith("/goto?")), 1)
        assert.lengthOf(served.received.filter(({ target: sent }) => sent === "/sw-back?sw-back"), 1)
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through a page the browser answers is answered again past that page's service worker when the site asks for a client hint critically",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const context = yield* BrowserContext.make(connection)
        assert.strictEqual(yield* titleOf(yield* openPageIn(context, served.secureUrl("/worker")), "ready"), "ready")
        const { target, through } = served.hintedThroughSecure("critical-worker")
        const page = yield* Page.open(context)
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        // The restart went back through the page, answered again, past the worker, and carried the hint.
        const hints = served.received.filter((request) => request.target === "/hinted?critical-worker")
          .map((request) => headerValue(request.headers, "sec-ch-ua-platform-version") !== undefined)
        assert.deepStrictEqual(hints, [false, true])
        assert.notStrictEqual(yield* titleOf(page, "worker"), "worker")
        assert.isUndefined(served.received.find(({ target: sent }) => sent.startsWith("/goto?")))
      })
  )

  it.effect(
    "a navigation sent through a page the browser answers shows a client's own Request-stage pattern that page's request, and is answered when the client continues it",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch()
        const referred = served.throughRedirect("continued")
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const paused: Array<{ readonly url: string; readonly status: number | undefined }> = []
        const pausedEvents = yield* page.listen("Fetch.requestPaused")
        yield* pausedEvents.pipe(
          Stream.runForEach((event) => {
            paused.push({ url: event.request.url, status: event.responseStatusCode })
            return page.send("Fetch.continueRequest", { requestId: event.requestId })
          }),
          Effect.forkScoped
        )
        yield* page.send("Fetch.enable", {
          patterns: [
            {
              urlPattern: referred.through.replace(/[*?\\]/g, "\\$&"),
              resourceType: "Document",
              requestStage: "Request"
            },
            { urlPattern: "*", resourceType: "Document", requestStage: "Response" }
          ]
        })
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: referred.target,
          through: referred.through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        yield* served.viewOf("continued")
        // The request, continued, then its 302, which the browser made, then the page's own response.
        assert.deepStrictEqual(paused, [
          { url: referred.through, status: undefined },
          { url: referred.through, status: 302 },
          { url: referred.target, status: 200 }
        ])
        assert.isUndefined(served.received.find(({ target: sent }) => sent.startsWith("/goto?")))
      })
  )

  it.effect(
    "a navigation sent through a page the browser answers is answered when a client's own Request-stage pattern changes only that page's request's headers",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch()
        const referred = served.throughRedirect("headers-changed")
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const continued: Array<{ readonly url: string; readonly stage: string; readonly sent: boolean }> = []
        const pausedEvents = yield* page.listen("Fetch.requestPaused")
        yield* pausedEvents.pipe(
          Stream.runForEach((event) =>
            page.send("Fetch.continueRequest", {
              requestId: event.requestId,
              headers: [
                ...Object.entries(event.request.headers).map(([name, value]) => ({ name, value: String(value) })),
                { name: "x-changed", value: "1" }
              ]
            }).pipe(
              Effect.exit,
              Effect.map((exit) =>
                continued.push({
                  url: event.request.url,
                  stage: event.responseStatusCode === undefined ? "request" : "response",
                  sent: exit._tag === "Success"
                })
              )
            )
          ),
          Effect.forkScoped
        )
        yield* page.send("Fetch.enable", {
          patterns: [{
            urlPattern: referred.through.replace(/[*?\\]/g, "\\$&"),
            resourceType: "Document",
            requestStage: "Request"
          }]
        })
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: referred.target,
          through: referred.through,
          referrer: referred.referring
        })
        assert.isUndefined(navigated.errorText)
        yield* served.viewOf("headers-changed")
        // Paused at the Request stage, and continued with the header added.
        assert.deepStrictEqual(continued, [{ url: referred.through, stage: "request", sent: true }])
        // Its URL unchanged, the request was answered, and nothing of it reached a server.
        assert.isUndefined(served.received.find(({ target }) => target.startsWith("/goto?")))
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through a page the browser answers sends the request a client's own Request-stage pattern changes as changed",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const { target, through } = served.throughSecure("overridden", "/goto")
        // Another page of the same origin, which the server redirects to the destination too.
        const changed = `${through}&changed`
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const pausedEvents = yield* page.listen("Fetch.requestPaused")
        yield* pausedEvents.pipe(
          Stream.runForEach((event) =>
            event.request.url === through
              ? page.send("Fetch.continueRequest", { requestId: event.requestId, url: changed })
              : page.send("Fetch.continueRequest", { requestId: event.requestId })
          ),
          Effect.forkScoped
        )
        yield* page.send("Fetch.enable", {
          patterns: [{
            urlPattern: through.replace(/[*?\\]/g, "\\$&"),
            resourceType: "Document",
            requestStage: "Request"
          }]
        })
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        yield* served.viewOf("overridden")
        // The changed request went to the server, which the browser does not answer.
        assert.lengthOf(
          served.received.filter(({ target: sent }) => sent.startsWith("/goto?") && sent.endsWith("&changed")),
          1
        )
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through an https page the browser answers sends the redirect's next request as a click through that same page does",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        // A click on the link, through the https page's own redirect, and the link opened in a new tab.
        const clicked = served.throughSecureRedirect("tls-clicked")
        yield* click(yield* openPageIn(yield* BrowserContext.make(connection), clicked.referring), "left")
        yield* served.viewOf("tls-clicked")
        const [byClick = []] = yield* served.arrivals("tls-clicked", 1)
        const opened = served.throughSecureRedirect("tls-tab")
        yield* click(yield* openPageIn(yield* BrowserContext.make(connection), opened.referring), "middle")
        const inNewTab = yield* served.viewOf("tls-tab")
        const [byNewTab = []] = yield* served.arrivals("tls-tab", 1)
        assert.deepStrictEqual(byNewTab, byClick)
        // The navigation sent through that same https page, given the referring page.
        const referred = served.throughSecureRedirect("tls-answered")
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: referred.target,
          through: referred.through,
          referrer: referred.referring
        })
        assert.isUndefined(navigated.errorText)
        const [request = []] = yield* served.arrivals("tls-answered", 1)
        assert.deepStrictEqual(request, byClick)
        assert.deepStrictEqual(yield* served.viewOf("tls-answered"), inNewTab)
        // The clicks' redirecting page was asked; the one the browser answered, never.
        const sentThrough = (arrival: string) =>
          served.received.filter(({ target: sent }) => sent.startsWith("/goto?") && sent.includes(arrival)).length
        assert.deepStrictEqual([sentThrough("tls-clicked"), sentThrough("tls-tab"), sentThrough("tls-answered")], [
          1,
          1,
          0
        ])
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through the page a tab shows is answered all the same",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        const { target, through } = served.throughSecure("shown", "/stay")
        // The tab shows the page first, from its server.
        const page = yield* openPageIn(yield* BrowserContext.make(connection), through)
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: target,
          through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        yield* served.viewOf("shown")
        // The server was asked for the page once, by the tab's first visit.
        assert.lengthOf(served.received.filter(({ target: sent }) => sent.startsWith("/stay?")), 1)
      })
  )

  it.effect.skipIf(!onLinux)(
    "a navigation sent through a page of its URL's own origin the browser answers reads as the network's redirect on that origin",
    () =>
      Effect.gen(function*() {
        const served = yield* fixture()
        const connection = yield* launch([], undefined, { XDG_DATA_HOME: yield* trustDirectory() })
        // Through the origin's own redirect, from the network.
        const network = served.sameOrigin("same-network")
        const networkPage = yield* Page.open(yield* BrowserContext.make(connection))
        assert.isUndefined(
          (yield* networkPage.send("Page.navigate", {
            url: network.through,
            referrer: "https://www.google.com/",
            referrerPolicy: "origin"
          })).errorText
        )
        // Through the same page, which the browser answers.
        const answered = served.sameOrigin("same-answered")
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const navigated = yield* connection.send("Xrio.navigateThrough", {
          targetId: page.targetId,
          url: answered.target,
          through: answered.through,
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        assert.isUndefined(navigated.errorText)
        const [byNetwork = []] = yield* served.arrivals("same-network", 1)
        const [byAnswer = []] = yield* served.arrivals("same-answered", 1)
        assert.deepStrictEqual(byAnswer, byNetwork)
        const view = yield* served.viewOf("same-answered")
        assert.deepStrictEqual(view, yield* served.viewOf("same-network"))
        // A redirect on the page's own origin counts, as the network's does.
        assert.strictEqual(view.redirectCount, "1")
        const sentThrough = (arrival: string) =>
          served.received.filter(({ target: sent }) => sent.startsWith("/goto?") && sent.includes(arrival)).length
        assert.deepStrictEqual([sentThrough("same-network"), sentThrough("same-answered")], [1, 0])
      })
  )

  it.effect(
    "a Session's navigation given a referrer of its own origin, which no client of DevTools answers, keeps Chrome's preconnects",
    () =>
      Effect.gen(function*() {
        const { connection, closed } = yield* withGoogleCounted()
        // A link on Google's results to another page of Google's, which goes to the network: only a navigation
        // sent through a page the browser answers starts without Chrome's preconnects.
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        yield* page.send("Page.navigate", {
          url: "https://www.google.com/search?q=rivers",
          referrer: "https://www.google.com/",
          referrerPolicy: "origin"
        })
        const { preconnects, connections } = yield* closed()
        // The navigation's own preconnects, as Chrome starts them: at least one socket asked for ahead of it.
        assert.isAbove(preconnects.length, 0, `preconnects ${JSON.stringify(preconnects)}, connections ${connections}`)
        assert.isAbove(connections, 0)
      })
  )

  it.effect(
    "a Session's navigation given a referrer of its own origin, which a client of DevTools pauses before it is sent and sends on, keeps Chrome's preconnects",
    () =>
      Effect.gen(function*() {
        const { connection, closed } = yield* withGoogleCounted()
        // Paused before it is sent, and sent on: it goes to the network, so it starts as Chrome's does.
        const url = "https://www.google.com/search?q=rivers"
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        const paused = yield* page.listen("Fetch.requestPaused")
        yield* paused.pipe(
          Stream.runForEach((event) => page.send("Fetch.continueRequest", { requestId: event.requestId })),
          Effect.forkScoped
        )
        yield* page.send("Fetch.enable", {
          patterns: [{ urlPattern: url.replace(/[*?\\]/g, "\\$&"), resourceType: "Document", requestStage: "Request" }]
        })
        yield* page.send("Page.navigate", { url, referrer: "https://www.google.com/", referrerPolicy: "origin" })
        const { preconnects, connections } = yield* closed()
        assert.isAbove(preconnects.length, 0, `preconnects ${JSON.stringify(preconnects)}, connections ${connections}`)
        assert.isAbove(connections, 0)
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
          navigationType: "push",
          redirectCount: "0"
        })
        yield* Page.navigate(page, served.fromAnotherSite("onward").target, {
          until: "load",
          maxWait: browserEventBound
        })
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
        maxWait: browserEventBound
      })
      const [request = []] = yield* served.arrivals("typed", 1)
      assert.strictEqual(headerValue(request, "sec-fetch-site"), "none")
      assert.isUndefined(headerValue(request, "referer"))
      // The blank page the tab opened with stays in its history.
      assert.deepStrictEqual(yield* served.viewOf("typed"), {
        referrer: "",
        historyLength: "2",
        navigationType: "push",
        redirectCount: "0"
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
