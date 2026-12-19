// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-ai/driver"
import { Clock, Context, Duration, Effect, Exit, Fiber, Layer, Logger, Option, Schema, Scope } from "effect"
import { createServer } from "node:http"
import { toErrorBody } from "xrio-contract"
import * as Cost from "../src/Cost.ts"
import { DiagnosticOptions } from "../src/Diagnostic.ts"
import * as Fetcher from "../src/Fetcher.ts"
import type { SiteLimitsSettings } from "../src/Politeness.ts"
import { page } from "./BlockSite.ts"
import { alternatingBrowsers, browserWith, isXrioBrowserAt } from "./Browsers.ts"
import {
  arrival,
  assertSameHops,
  engineLayer,
  executablePath,
  fetcherDiagnose,
  headersOf,
  html,
  logging,
  paragraph,
  redirectChains,
  request,
  retryMessage,
  unlimited,
  waitsOf
} from "./Fetchers.ts"
import { pageRendersOf } from "./Renders.ts"
import {
  eventually,
  type FailingExit,
  listen,
  makeCriticalHintSite,
  makeEarlyHintsSite,
  makeFakeProxy,
  makeNelSite,
  makeTextSite,
  makeTlsRefusingSite,
  makeTlsTextSite,
  unusedPort
} from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"
import { afterMs, hour, steppingBy } from "./WallClock.ts"

// The Fetcher's tests with a browser of a site over HTTPS, and a Proxy Source.
// What they share with the other Fetcher files is in Fetchers.ts.

/**
 * The Fetcher of an Engine whose Proxy Source is a stand-in proxy, whose
 * first exits fail as `failingExits` says, in front of an IP echo endpoint
 * and a site, each over HTTPS on a port of its own, which the browser trusts
 * by their certificates. The endpoint answers with 93.184.216.34. `nowhere`
 * is a URL the proxy opens no tunnel to, where the site's `/away` redirects.
 * The Engine has `siteLimits`, or else none, and `rates`, or else none.
 */
const throughProxy = (
  failingExits: ReadonlyArray<FailingExit> = [],
  siteLimits?: SiteLimitsSettings,
  rates?: Cost.RatesSettings
) =>
  Effect.gen(function*() {
    const nowhere = `https://127.0.0.1:${unusedPort}/`
    const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
    const httpsSite = yield* makeTlsTextSite({
      "/article": html(200, page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)),
      "/blank": html(200, page("")),
      "/refused": html(403, page("<h1>Request refused</h1>")),
      // A page that shows no words, long enough to be read in a worker.
      "/blank-long": html(200, page(`<!-- ${"filler ".repeat(4_000)} -->`)),
      "/away": { status: 302, body: "", headers: { location: nowhere } },
      // Loads, and then its script sends the page where the proxy opens no tunnel.
      "/away-once-loaded": html(
        200,
        page(
          `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>` +
            `<script>addEventListener("load", () => location.assign(${JSON.stringify(nowhere)}))</script>`
        )
      ),
      ...redirectChains
    })
    const refusingSite = yield* makeTlsRefusingSite
    const proxy = yield* makeFakeProxy({
      tunnels: {
        [`127.0.0.1:${echo.port}`]: echo.port,
        [`127.0.0.1:${httpsSite.port}`]: httpsSite.port,
        [`127.0.0.1:${refusingSite.port}`]: refusingSite.port
      },
      failingExits
    })
    const engine = yield* Layer.build(engineLayer({
      browser: yield* browserWith(executablePath ?? "", [
        `--ignore-certificate-errors-spki-list=${echo.pin},${httpsSite.pin},${refusingSite.pin}`
      ]),
      echoEndpoint: `${echo.origin}/trace`,
      proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` },
      ...(siteLimits === undefined ? {} : { siteLimits }),
      ...(rates === undefined ? {} : { rates })
    }))
    return { fetcher: Context.get(engine, Fetcher.Fetcher), proxy, httpsSite, refusingSite, nowhere }
  })

/** Whether the client hints come after `Sec-Fetch-Dest`, where Chrome sends them on the request after a redirect. */
const afterRedirect = (headers: ReadonlyArray<string>) => {
  const hints = headers.findIndex((header) => header.startsWith("sec-ch-ua:"))
  const destination = headers.findIndex((header) => header.startsWith("sec-fetch-dest:"))
  assert.isTrue(hints >= 0 && destination >= 0, `sec-ch-ua and sec-fetch-dest both sent: ${headers.join("\n")}`)
  return hints > destination
}

/**
 * A site that serves its page only to a visit from Google's results, and
 * refuses any other with 429, with the referer each request for the page
 * carried, in order.
 */
const servingResultsOnly = Effect.fn("test.servingResultsOnly")(function*() {
  const referers: Array<string | undefined> = []
  const server = createServer((incoming, response) => {
    // The browser's own requests, such as for a favicon, are not the page's.
    if (incoming.url !== "/") {
      response.writeHead(404).end()
      return
    }
    referers.push(incoming.headers.referer)
    const served = incoming.headers.referer === "https://www.google.com/"
    response.writeHead(served ? 200 : 429, { "content-type": "text/html; charset=utf-8" })
    response.end(served ? page("<h1>Rivers</h1>") : page("<h1>Too many requests</h1>"))
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, referers }
})

/** The header with which the Relay passes `user` and the password on to the Proxy Source. */
const credentials = (user: string) => `Proxy-Authorization: Basic ${Buffer.from(`${user}:secret`).toString("base64")}`

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("and a site over HTTPS", (it) => {
    it.effect.skipIf(process.platform === "win32")(
      "arrives from Google's results unless asked otherwise, in Xrio Browser alone",
      () =>
        Effect.gen(function*() {
          const httpsSite = yield* makeTlsTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\n" },
            ...Object.fromEntries(
              ["/arrival-default", "/arrival-diagnosed", "/arrival-none"].map((path) => [path, arrival])
            )
          })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${httpsSite.pin}`
            ]),
            echoEndpoint: `${httpsSite.origin}/trace`
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const textOf = Effect.fn("test.textOf")(function*(fields: Readonly<Record<string, unknown>>) {
            const { data } = yield* fetcher.fetch(yield* request({ formats: ["text"], fullPage: true, ...fields }))
            return data.text ?? ""
          })
          const asDefault = yield* textOf({ url: `${httpsSite.origin}/arrival-default` })
          const { html: diagnosed } = yield* fetcher.diagnose(
            yield* request({ url: `${httpsSite.origin}/arrival-diagnosed` }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          const asNone = yield* textOf({ url: `${httpsSite.origin}/arrival-none`, referer: null })

          // Asked for none, any browser arrives from no page, as before.
          assert.include(asNone, "Arrived from () as page 2 of its tab")
          const none = headersOf(httpsSite.received, "/arrival-none")
          assert.isUndefined(none.find((header) => header.startsWith("referer:")))
          assert.include(none, "sec-fetch-site: none")

          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          // Google's results send their origin alone; any other Chrome would
          // send it with `Sec-Fetch-Site: none`, so it sends nothing there.
          const read = xrioBrowser
            ? "Arrived from (https://www.google.com/) as page 1 of its tab"
            : "Arrived from () as page 2 of its tab"
          assert.include(asDefault, read)
          assert.include(diagnosed, read)
          for (const path of ["/arrival-default", "/arrival-diagnosed"]) {
            const headers = headersOf(httpsSite.received, path)
            const referer = headers.find((header) => header.startsWith("referer:"))
            assert.strictEqual(referer, xrioBrowser ? "referer: https://www.google.com/" : undefined, path)
            assert.include(headers, xrioBrowser ? "sec-fetch-site: cross-site" : "sec-fetch-site: none", path)
          }
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "arrives from Google's results through its redirecting page, which the browser answers itself, in Xrio Browser alone",
      () =>
        Effect.gen(function*() {
          // The page arrived at, which also writes how many redirects its navigation timing counts.
          const arrived = html(
            200,
            page(
              "<p id='arrival'></p><script>document.getElementById('arrival').textContent = 'Arrived from (' + document.referrer + ') as page ' + history.length + ' of its tab after ' + performance.getEntriesByType('navigation')[0].redirectCount + ' redirects'</script>"
            )
          )
          const paths = ["http", "headless", "diagnosed", "named", "none", "hop-2", "spelled"]
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const site = yield* makeTlsTextSite({
            ...Object.fromEntries(paths.map((path) => [`/through-${path}`, arrived])),
            "/through-hop-1": { status: 302, body: "", headers: { location: "/through-hop-2" } }
          })
          const proxy = yield* makeFakeProxy({
            tunnels: { [`127.0.0.1:${echo.port}`]: echo.port, [`127.0.0.1:${site.port}`]: site.port }
          })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${echo.pin},${site.pin}`
            ]),
            echoEndpoint: `${echo.origin}/trace`,
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const fetched = Effect.fn("test.fetched")(function*(fields: Readonly<Record<string, unknown>>) {
            const { data } = yield* fetcher.fetch(yield* request({ formats: ["text"], fullPage: true, ...fields }))
            return { url: data.url, text: data.text ?? "" }
          })
          const urlOf = (path: string) => `${site.origin}/through-${path}`
          const http = yield* fetched({ url: urlOf("http"), mode: "http" })
          const headless = yield* fetched({ url: urlOf("headless"), mode: "headless" })
          const { html: diagnosed } = yield* fetcher.diagnose(
            yield* request({ url: urlOf("diagnosed") }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          // Another site's results page; only Xrio Browser takes a referer.
          const namedReferer = `${echo.origin.replace("127.0.0.1", "localhost")}/results?q=rivers`
          const named = xrioBrowser ? yield* fetched({ url: urlOf("named"), referer: namedReferer }) : undefined
          const none = yield* fetched({ url: urlOf("none"), referer: null })
          const hops = yield* fetched({ url: urlOf("hop-1") })
          // A URL the WHATWG parser reads as the site's, though spelled without its slashes: the redirect must lead
          // to the site, not to a path of the redirecting page's own origin.
          const spelled = yield* fetched({ url: urlOf("spelled").replace("https://", "https:") })

          // Nothing went to Google: no tunnel was asked for to any of its hosts.
          assert.deepStrictEqual(proxy.received.filter(({ line }) => /google/i.test(line)), [])
          // Each Fetch's result names the page it asked for, or where that page's own redirect led.
          assert.deepStrictEqual(
            [http.url, headless.url, none.url, hops.url],
            [urlOf("http"), urlOf("headless"), urlOf("none"), urlOf("hop-2")]
          )
          const fromGoogle = "Arrived from (https://www.google.com/) as page 1 of its tab after 0 redirects"
          // http Mode runs no script, so its page writes nothing: its request alone is read.
          const reads: ReadonlyArray<readonly [string, string | undefined]> = [
            ["http", undefined],
            ["headless", headless.text],
            ["diagnosed", diagnosed]
          ]
          for (const [path, read] of reads) {
            const headers = headersOf(site.received, `/through-${path}`)
            if (xrioBrowser) {
              // A click on a result: the request after Google's redirect, and a page that reads as one.
              if (read !== undefined) assert.include(read, fromGoogle, path)
              assert.include(headers, "referer: https://www.google.com/", path)
              assert.include(headers, "sec-fetch-site: cross-site", path)
              assert.include(headers, "sec-fetch-user: ?1", path)
              assert.isTrue(afterRedirect(headers), `${path}: ${headers.join("\n")}`)
            } else {
              // Any other Chrome arrives from no page, as before.
              if (read !== undefined) assert.include(read, "Arrived from () as page 2 of its tab", path)
              assert.include(headers, "sec-fetch-site: none", path)
            }
          }
          // A page whose own redirect the Session follows after Google's: both requests come after a redirect.
          for (const path of ["hop-1", "hop-2"]) {
            const headers = headersOf(site.received, `/through-${path}`)
            assert.strictEqual(
              headers.find((header) => header.startsWith("referer:")),
              xrioBrowser ? "referer: https://www.google.com/" : undefined,
              path
            )
            if (xrioBrowser) assert.isTrue(afterRedirect(headers), `${path}: ${headers.join("\n")}`)
          }
          if (xrioBrowser) assert.include(hops.text, fromGoogle)
          // The URL spelled without its slashes reached the site itself, as a click through Google's page.
          const spelledHeaders = headersOf(site.received, "/through-spelled")
          assert.include(spelledHeaders, xrioBrowser ? "referer: https://www.google.com/" : "sec-fetch-site: none")
          if (xrioBrowser) assert.include(spelled.text, fromGoogle)
          // A referer the caller names, and none, are sent as before: a first request, with no redirect.
          if (named !== undefined) {
            const namedHeaders = headersOf(site.received, "/through-named")
            assert.strictEqual(named.url, urlOf("named"))
            assert.include(named.text, `Arrived from (${new URL(namedReferer).origin}/) as page 1 of its tab`)
            assert.include(namedHeaders, `referer: ${new URL(namedReferer).origin}/`)
            assert.include(namedHeaders, "sec-fetch-site: cross-site")
            assert.isFalse(afterRedirect(namedHeaders), namedHeaders.join("\n"))
          }
          const noneHeaders = headersOf(site.received, "/through-none")
          assert.include(none.text, "Arrived from () as page 2 of its tab after 0 redirects")
          assert.include(noneHeaders, "sec-fetch-site: none")
          assert.isFalse(afterRedirect(noneHeaders), noneHeaders.join("\n"))
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "arrives by each Session's own browser, and refuses a referer in one that is not Xrio Browser, when the pool's browsers differ",
      () =>
        Effect.gen(function*() {
          const xrio = executablePath ?? ""
          const reference = process.env["XRIO_REFERENCE_PATH"]
          if (reference === undefined || reference === xrio || !(yield* isXrioBrowserAt(xrio))) return
          const paths = [
            "xrio-1",
            "chrome-2",
            "xrio-3",
            "chrome-4",
            "xrio-5",
            "chrome-6",
            "xrio-7",
            "chrome-8",
            "xrio-9"
          ]
          const site = yield* makeTlsTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\n" },
            ...Object.fromEntries([...paths, "chrome-a", "xrio-b"].map((path) => [`/${path}`, arrival]))
          })
          const trusting = (path: string) => browserWith(path, [`--ignore-certificate-errors-spki-list=${site.pin}`])
          /** An Engine whose pool starts these browsers in turn, one Session each. */
          const engineOf = Effect.fn("test.engineOf")(function*(browsers: ReadonlyArray<string>) {
            const engine = yield* Layer.build(engineLayer({
              browser: yield* alternatingBrowsers(xrio, browsers),
              echoEndpoint: `${site.origin}/trace`,
              browserLimits: { sessionsPerBrowser: 1 }
            }))
            return Context.get(engine, Fetcher.Fetcher)
          })
          const fetchOf = (fetcher: Fetcher.Fetcher["Service"]) =>
            Effect.fn("test.fetchOf")(function*(path: string, fields: Readonly<Record<string, unknown>> = {}) {
              return yield* fetcher.fetch(yield* request({ url: `${site.origin}/${path}`, ...fields }))
            })
          const refererOf = (path: string) =>
            headersOf(site.received, `/${path}`).find((header) => header.startsWith("referer:"))

          // Xrio Browser first, then Chrome for Testing, in turn.
          const xrioFirstFetcher = yield* engineOf([yield* trusting(xrio), yield* trusting(reference)])
          const xrioFirst = fetchOf(xrioFirstFetcher)
          for (const path of ["xrio-1", "chrome-2", "xrio-3"]) yield* xrioFirst(path)
          // A referer, which the pool's first browser takes, refused in a Session of Chrome's.
          const refused = yield* Effect.flip(xrioFirst("chrome-4", { referer: `${site.origin}/results` }))
          // In http Mode too, whose Session of Chrome's is told nothing of Early Hints, which only Xrio Browser takes.
          yield* xrioFirst("xrio-5")
          yield* xrioFirst("chrome-6", { mode: "http" })
          yield* xrioFirst("xrio-7")
          const refusedInHttp = yield* Effect.flip(
            xrioFirst("chrome-8", { mode: "http", referer: `${site.origin}/results` })
          )
          yield* xrioFirst("xrio-9")
          // A first attempt in Chrome's Session, which arrives from no page and is refused, then a second in Xrio
          // Browser's, which arrives from Google's results: only an attempt that arrived from them is followed by
          // one from no page.
          const picky = yield* servingResultsOnly()
          const retried = yield* Effect.exit(xrioFirstFetcher.fetch(
            yield* request({ url: `${picky.origin}/`, retryRules: { maxAttempts: 2, blocked: ["new-session"] } })
          ))
          // Chrome for Testing first, then Xrio Browser.
          const chromeFirst = fetchOf(yield* engineOf([yield* trusting(reference), yield* trusting(xrio)]))
          for (const path of ["chrome-a", "xrio-b"]) yield* chromeFirst(path)

          for (const path of ["xrio-1", "xrio-3", "xrio-5", "xrio-7", "xrio-9", "xrio-b"]) {
            assert.strictEqual(refererOf(path), "referer: https://www.google.com/", path)
            // Sent through Google's redirecting page, where the browser knows the command.
            assert.isTrue(afterRedirect(headersOf(site.received, `/${path}`)), path)
          }
          for (const path of ["chrome-2", "chrome-6", "chrome-a"]) {
            assert.isUndefined(refererOf(path), path)
            assert.include(headersOf(site.received, `/${path}`), "sec-fetch-site: none", path)
          }
          for (const error of [refused, refusedInHttp]) {
            assert.deepInclude(error, {
              _tag: "InvalidRequest",
              message: "A referer needs Xrio Browser: this browser would send it as no visit from a link does"
            })
          }
          for (const path of ["chrome-4", "chrome-8"]) {
            assert.isFalse(site.received.some(({ line }) => line.startsWith(`GET /${path} `)), path)
          }
          assert.deepStrictEqual([Exit.isSuccess(retried), picky.referers], [true, [
            undefined,
            "https://www.google.com/"
          ]])
        }).pipe(Effect.scoped),
      { timeout: 120_000 }
    )

    it.effect.skipIf(process.platform === "win32")(
      "leaves the redirect from the page a navigation is sent through to the browser for that navigation alone, and to its URL alone, in Xrio Browser alone",
      () =>
        Effect.gen(function*() {
          if (!(yield* isXrioBrowserAt(executablePath ?? ""))) return
          const site = yield* makeTlsTextSite({
            "/arrived": html(200, page("<p>Arrived</p>")),
            "/empty": { status: 204, body: "" },
            // Its server copies the reason the browser gives its own redirect, on a redirect elsewhere.
            "/goto": {
              status: 302,
              body: "",
              headers: { location: "/elsewhere", "non-authoritative-reason": "Answered" }
            },
            "/elsewhere": html(200, page("<p>Elsewhere</p>"))
          })
          // `/middle` asks for a client hint critically, so the browser starts the navigation again from its first URL.
          const hinting = yield* makeCriticalHintSite
          const { connection } = yield* Browser.launch({
            executablePath: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${site.pin},${hinting.pin}`
            ]),
            headless: true,
            screen: { width: 1280, height: 720 },
            webRtcPolicy: "default",
            environment: Browser.environmentFrom(process.env)
          })
          const browserContext = yield* BrowserContext.make(connection)
          const referred = { referrer: "https://www.google.com/", referrerPolicy: "origin" } as const
          /**
           * A new page whose document bodies are read, for a navigation to `to` sent through `through`, with a
           * judge that refuses every redirect from `through`.
           */
          const readPage = Effect.fn("test.readPage")(function*(through: string, to: string) {
            const opened = yield* Page.open(browserContext)
            const asked: Array<string> = []
            const bodies = yield* Page.readDocumentBodies(opened, {
              decide: () => "unread",
              maxBodyBytes: Page.BodyBytes.make(1024 * 1024),
              through: { from: through, to },
              mayFollow: ({ url }) => Effect.sync(() => asked.push(url) > 0 && url !== through)
            })
            return { opened, asked, bodies }
          })
          const got = (path: string) => site.received.filter(({ line }) => line.startsWith(`GET ${path} `)).length
          const through = `${site.origin}/goto`

          // Arrived, then the page's own later visit there, whose server redirects: the site's redirect, refused.
          const committed = yield* readPage(through, `${site.origin}/arrived`)
          const arrived = yield* Page.navigate(committed.opened, `${site.origin}/arrived`, {
            maxWait: "10 seconds",
            ...referred,
            through: { url: through, browserContext }
          })
          assert.deepStrictEqual([arrived.url, committed.asked, got("/goto")], [`${site.origin}/arrived`, [], 0])
          yield* Effect.exit(Page.navigate(committed.opened, through, { maxWait: "10 seconds" }))
          assert.deepStrictEqual([committed.asked, got("/goto"), got("/elsewhere")], [[through], 1, 0])
          assert.deepInclude(Option.getOrUndefined(committed.bodies.stopped()), {
            _tag: "RedirectRefused",
            url: through
          })

          // The same after a navigation that ends with no content, a 204, which commits no document.
          const empty = yield* readPage(through, `${site.origin}/empty`)
          yield* Effect.exit(Page.navigate(empty.opened, `${site.origin}/empty`, {
            maxWait: "10 seconds",
            ...referred,
            through: { url: through, browserContext }
          }))
          assert.deepStrictEqual([empty.asked, got("/empty"), got("/goto")], [[], 1, 1])
          yield* Effect.exit(Page.navigate(empty.opened, through, { maxWait: "10 seconds" }))
          assert.deepStrictEqual([empty.asked, got("/goto"), got("/elsewhere")], [[through], 2, 0])

          // The same after a navigation sent through the page that the browser refuses before it starts, as one to
          // the page sent through itself: it makes no redirect of its own, and the later visit's is the server's,
          // asked of though it carries the browser's reason, since it leads elsewhere.
          const refusedFirst = yield* readPage(through, through)
          yield* Effect.exit(Page.navigate(refusedFirst.opened, through, {
            maxWait: "10 seconds",
            ...referred,
            through: { url: through, browserContext }
          }))
          assert.deepStrictEqual([refusedFirst.asked, got("/goto")], [[], 2])
          yield* Effect.exit(Page.navigate(refusedFirst.opened, through, { maxWait: "10 seconds" }))
          assert.deepStrictEqual([refusedFirst.asked, got("/goto"), got("/elsewhere")], [[through], 3, 0])

          // A restart for a critical client hint goes back through the page, which the browser answers again, for
          // the same navigation: it is never asked of, and the navigation arrives. The site's own redirects are.
          const hintThrough = `${hinting.origin}/goto`
          const restarted = yield* readPage(hintThrough, `${hinting.origin}/start`)
          const final = yield* Page.navigate(restarted.opened, `${hinting.origin}/start`, {
            maxWait: "10 seconds",
            ...referred,
            through: { url: hintThrough, browserContext }
          }).pipe(Effect.exit)
          assert.deepStrictEqual(
            [
              Exit.isSuccess(final) ? final.value.url : final,
              restarted.asked.includes(hintThrough),
              restarted.asked.includes(`${hinting.origin}/middle`),
              hinting.received.some(({ path }) => path === "/goto"),
              // The restart sent the first URL's request again, with the hint.
              hinting.received.some(({ path, hinted }) => path === "/start" && hinted)
            ],
            [`${hinting.origin}/final`, false, true, false, true]
          )
        }).pipe(Effect.scoped)
    )

    it.effect.skipIf(process.platform === "win32")(
      "acts on a site's Early Hints in headless Mode, as Chrome does, and in http Mode, in Xrio Browser, on none",
      () =>
        Effect.gen(function*() {
          // Four hinted requests: the held page, the headless page, and the
          // auto Fetch's two attempts, each naming a preconnect of its own.
          const hinting = yield* makeEarlyHintsSite(4)
          // Each Session checks its Exit IP on a site of its own, whose page
          // loads a favicon, so that every request the hinting site gets is a
          // Fetch's, and the checks count the Sessions.
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${hinting.pin}`]),
            echoEndpoint: `${echo.origin}/trace`,
            // Every Session checks its Exit IP, so that the checks count them.
            directExitIpMaxAgeMs: 0,
            // auto tries http first, so that its http attempt reads the
            // script's page as empty and escalates to headless in its Session.
            playbooks: { probeShare: 1 }
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          const checks = () => echo.received.filter(({ line }) => line.startsWith("GET /trace ")).length
          // What the site got while a Fetch ran and for a second after it,
          // long enough for any request or connection a 103 started to
          // arrive, sorted, and how many Sessions checked their Exit IP.
          const fetchIn = (mode: "http" | "headless" | "auto", name: string) =>
            Effect.gen(function*() {
              const from = hinting.events.length
              const checksBefore = checks()
              const { meta } = yield* Effect.flatMap(
                request({
                  url: `${hinting.origin}/hinted-${name}`,
                  mode,
                  ...(mode === "auto" ? { httpInAuto: true } : {}),
                  formats: ["text"]
                }),
                fetcher.fetch
              )
              yield* Effect.sleep("1 second")
              const got = hinting.events.slice(from).flatMap((event) =>
                event.startsWith("GET ") ? [event.slice(4)] : []
              )
              return { meta, got: got.toSorted(), sessions: checks() - checksBefore }
            })
          const preconnected = (k: number) => hinting.preconnects[k]?.connections ?? 0
          // Whether each of `resources` came before the site sent `path`'s headers.
          const beforeHeaders = (path: string, resources: ReadonlyArray<string>) =>
            resources.every((resource) => {
              const got = hinting.events.indexOf(`GET ${resource}`)
              return got >= 0 && got < hinting.events.indexOf(`200 ${path}`)
            })
          // Every request a held navigation sent, in full: no page names the
          // 103's resources in its HTML, and a held page loads nothing else.
          // Xrio Browser ignores its 103, its preconnect too. Any other Chrome
          // acts on it, outside DevTools, before the site's headers, where the
          // hold cannot stop it.
          const held = yield* fetchIn("http", "held")
          assert.strictEqual(held.meta.mode, "http")
          if (xrioBrowser) {
            assert.deepStrictEqual(held.got, ["/hinted-held"], hinting.events.join(", "))
            assert.strictEqual(preconnected(0), 0)
          } else {
            assert.deepStrictEqual(held.got, ["/held-1.css", "/held-1.js", "/hinted-held"])
            assert.isTrue(beforeHeaders("/hinted-held", ["/held-1.css", "/held-1.js"]))
            assert.isAbove(preconnected(0), 0)
          }
          // A page that is not held acts on its 103 as Chrome does, before the
          // site sends the page's own headers. It comes after the held page,
          // so that a setting left on in the browser would show.
          const headless = yield* fetchIn("headless", "headless")
          assert.strictEqual(headless.meta.mode, "headless")
          assert.includeMembers(headless.got, ["/headless-1.css", "/headless-1.js", "/hinted-headless"])
          assert.isTrue(beforeHeaders("/hinted-headless", ["/headless-1.css", "/headless-1.js"]))
          assert.isAbove(preconnected(1), 0)
          // In one Session, which checked its Exit IP once, the held attempt's
          // 103 names `-1` resources and the headless attempt's `-2`: Xrio
          // Browser ignores the first and acts on the second, so the setting
          // was cleared after the hold.
          const escalated = yield* fetchIn("auto", "written")
          assert.deepStrictEqual([escalated.meta.mode, escalated.meta.attempts, escalated.sessions], ["headless", 2, 1])
          assert.deepStrictEqual(
            escalated.got.filter((path) => path.startsWith("/written-") || path.startsWith("/hinted-")),
            xrioBrowser
              ? ["/hinted-written", "/hinted-written", "/written-2.css", "/written-2.js"]
              : [
                "/hinted-written",
                "/hinted-written",
                "/written-1.css",
                "/written-1.js",
                "/written-2.css",
                "/written-2.js"
              ]
          )
          if (xrioBrowser) assert.strictEqual(preconnected(2), 0, "the held attempt's preconnect")
          else assert.isAbove(preconnected(2), 0, "the held attempt's preconnect")
          assert.isAbove(preconnected(3), 0)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "warns once, at Warning level, of a held page's Early Hints in a browser that acts on them, and of nothing else",
      () =>
        Effect.gen(function*() {
          // The browser under test, and Chrome for Testing where CI names it,
          // so that both the warning and its absence are checked there.
          const browsers = [
            ...new Set([executablePath ?? "", process.env["XRIO_REFERENCE_PATH"] ?? executablePath ?? ""])
          ]
          for (const browserPath of browsers) {
            const hinting = yield* makeEarlyHintsSite(0)
            const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
            const engine = yield* Layer.build(engineLayer({
              browser: yield* browserWith(browserPath, [`--ignore-certificate-errors-spki-list=${hinting.pin}`]),
              echoEndpoint: `${echo.origin}/trace`
            }))
            const fetcher = Context.get(engine, Fetcher.Fetcher)
            const xrioBrowser = yield* isXrioBrowserAt(browserPath)
            // The Engine's warnings of Early Hints while `path` is fetched in
            // `mode`, with their levels. A held page's listener ends with its
            // attempt, before the Fetch returns.
            const warnedIn = (mode: "http" | "headless", path: string) =>
              Effect.gen(function*() {
                const levels: Array<string> = []
                const logger = Logger.make(({ logLevel, message }) => {
                  const text = String(Array.isArray(message) ? message[0] : message)
                  if (text.startsWith("The site sent Early Hints")) levels.push(logLevel)
                })
                yield* Effect.flatMap(
                  request({ url: `${hinting.origin}${path}`, mode, formats: ["text"] }),
                  fetcher.fetch
                ).pipe(Effect.provide(Logger.layer([logger])))
                return levels
              })
            // A held page whose site sends two 103s: one warning, in any other
            // Chrome, at Warning level; none in Xrio Browser, which ignores them.
            assert.deepStrictEqual(yield* warnedIn("http", "/hinted-twice"), xrioBrowser ? [] : ["Warn"], browserPath)
            // A held page that sends no 103, and a page that is not held: none.
            assert.deepStrictEqual(yield* warnedIn("http", "/unhinted"), [], browserPath)
            assert.deepStrictEqual(yield* warnedIn("headless", "/hinted-headless"), [], browserPath)
          }
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "sends the navigation's requests again from its first URL, with the client hints a redirect asks for, during a hold, and nothing else",
      () =>
        Effect.gen(function*() {
          // Chrome's Critical-CH throttle acts on a redirect's response as on a
          // final one: the navigation restarts once for the origin, from its
          // first URL, and sends its requests again with the hint. They are
          // the document's own requests, which the hold's DevTools
          // interception sees.
          const hintSite = yield* makeCriticalHintSite
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const proxy = yield* makeFakeProxy({
            tunnels: { [`127.0.0.1:${echo.port}`]: echo.port, [`127.0.0.1:${hintSite.port}`]: hintSite.port }
          })
          const engine = yield* Layer.build(engineLayer({
            browser: yield* browserWith(executablePath ?? "", [
              `--ignore-certificate-errors-spki-list=${echo.pin},${hintSite.pin}`
            ]),
            echoEndpoint: `${echo.origin}/trace`,
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const { meta } = yield* Effect.flatMap(
            request({ url: `${hintSite.origin}/start`, mode: "http", formats: ["text"] }),
            Context.get(engine, Fetcher.Fetcher).fetch
          )
          yield* Effect.sleep("1 second")
          assert.strictEqual(meta.mode, "http")
          assert.deepStrictEqual(hintSite.received, [
            { path: "/start", hinted: false },
            { path: "/middle", hinted: false },
            { path: "/start", hinted: true },
            { path: "/middle", hinted: true },
            { path: "/final", hinted: true }
          ])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "sends no Network Error Logging report from a Session, where a context without a proxy sends one before the final response",
      () =>
        Effect.gen(function*() {
          // The redirect's report is due 100 ms after it, under
          // --short-reporting-delay, and the final response comes 3 seconds
          // after the redirect, so a report would come while the page is held.
          const nelSite = yield* makeNelSite(3_000)
          const echo = yield* makeTlsTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          const proxy = yield* makeFakeProxy({
            tunnels: { [`127.0.0.1:${echo.port}`]: echo.port, [`127.0.0.1:${nelSite.port}`]: nelSite.port }
          })
          const browser = yield* browserWith(executablePath ?? "", [
            `--ignore-certificate-errors-spki-list=${echo.pin},${nelSite.pin}`,
            "--short-reporting-delay"
          ])
          const reports = () => nelSite.received.filter(({ path }) => path === "/report")
          // A Session, through the stand-in proxy: Chrome sets no NEL policy
          // from a response that came through a proxy, so it makes no report.
          // Every request the site gets comes through the proxy.
          const engine = yield* Layer.build(engineLayer({
            browser,
            echoEndpoint: `${echo.origin}/trace`,
            proxySource: { url: `http://user-session-abc123:secret@127.0.0.1:${proxy.port}` }
          }))
          const { meta } = yield* Effect.flatMap(
            request({ url: `${nelSite.origin}/start`, mode: "http", formats: ["text"] }),
            Context.get(engine, Fetcher.Fetcher).fetch
          )
          yield* Effect.sleep("1 second")
          assert.strictEqual(meta.mode, "http")
          assert.deepStrictEqual(nelSite.received.map(({ path }) => path), ["/start", "/slow"])
          assert.deepStrictEqual(reports(), [])
          const tunneled = proxy.tunnelPorts()
          for (const { path, remotePort } of nelSite.received) assert.include(tunneled, remotePort, path)
          // A context without a proxy, in a second browser of the same build
          // and switches: the site's NEL policy is set from the redirect, and
          // its report comes before the final response, straight from the
          // machine.
          const controlFrom = nelSite.events.length
          const { connection } = yield* Browser.launch({
            executablePath: browser,
            headless: true,
            screen: { width: 1920, height: 1080 },
            webRtcPolicy: "default",
            environment: Browser.environmentFrom(process.env)
          })
          const controlPage = yield* Page.open(yield* BrowserContext.make(connection, {}))
          const navigation = yield* Effect.forkScoped(
            Page.navigate(controlPage, `${nelSite.origin}/start`, { maxWait: Duration.seconds(10) })
          )
          // Before the site sends the final response's headers, 3 seconds
          // after the redirect.
          yield* eventually(() => reports().length > 0, "10 seconds")
          const control = nelSite.events.slice(controlFrom)
          const answered = control.indexOf("200 /slow")
          assert.isTrue(answered === -1 || control.indexOf("POST /report") < answered, control.join(", "))
          assert.notInclude(tunneled, reports()[0]?.remotePort)
          yield* Fiber.join(navigation).pipe(Effect.ignore)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "lets its Engine close soon after Fetches whose pages failed on the site's certificate",
      () =>
        Effect.gen(function*() {
          const echo = yield* makeTextSite({ "/trace": { status: 200, body: "ip=93.184.216.34\n" } })
          // A certificate the browser does not trust: the page fails before it
          // commits, and the browser may report its URL only once the Fetch
          // has failed, as the Session's page closes. The browser never
          // answers a command sent to the page then, and the Engine's close
          // must not wait for one. Each Fetch is another chance of that.
          const untrusted = yield* makeTlsTextSite({ "/article": html(200, page(`<p>${paragraph}</p>`)) })
          // Its own scope, closed by the test or else with the test's.
          const scope = yield* Scope.fork(yield* Scope.Scope)
          const engine = yield* Layer.buildWithScope(engineLayer({ echoEndpoint: `${echo.origin}/trace` }), scope)
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const failing = yield* request({ url: `${untrusted.origin}/article` })
          const errors = yield* Effect.all(
            Array.from({ length: 24 }, () => Effect.flip(fetcher.fetch(failing))),
            { concurrency: 8 }
          )
          assert.deepStrictEqual(
            new Set(errors.map((error) => `${error._tag} ${error._tag === "NavigationFailed" ? error.reason : ""}`)),
            new Set(["NavigationFailed ERR_CERT_AUTHORITY_INVALID"])
          )
          const closeStartedAt = yield* Clock.currentTimeMillis
          yield* Scope.close(scope, Exit.void)
          // A close that waits for an unanswered command takes the
          // connection's 30 seconds; the driver itself gives a browser slow
          // to exit up to about 10, 5 to close and 5 more before it is
          // killed, so 20 tells the two apart.
          assert.isBelow((yield* Clock.currentTimeMillis) - closeStartedAt, 20_000)
        })
    )
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a Proxy Source", (it) => {
    it.effect.skipIf(process.platform === "win32")(
      "loads the page again in a new Session when its exit breaks after the Session's check, and counts both",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["breaking"])
          const { value: { data, meta }, messages } = yield* logging(
            fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article` }))
          )
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.include(messages, retryMessage)
          // The new Session's own exit, the second, with its Exit IP checked.
          const [, second, ...others] = proxy.exits()
          assert.deepStrictEqual(
            [second, others.length, meta.session.exitCountry, meta.attempts],
            [credentials(`user-session-${meta.session.id}`), 0, "DE", 2]
          )
          // Once every connection has closed, what each exit carried is known:
          // the cost holds the first exit's bytes beside the second's.
          yield* eventually(() => proxy.open() === 0)
          assert.isAbove(meta.cost.bytes, proxy.exchanged(second))
          assert.isAtMost(meta.cost.bytes, proxy.exchanged())
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "takes a new exit for a page that gives no answer, within half the page's time, and counts the attempts",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["stalling"])
          const timeoutMs = 20_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article`, timeoutMs }))
          assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts, proxy.exits().length], [200, "ok", 2, 2])
          // The first page waited for its answer for half the time it had, not all of it.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
          // The first Session's check and its wait count, and the second's time adds to them.
          // The check takes at most 30% of the time; the page has 90%, a tenth being kept for
          // rendering, so the wait is at least half of the rest, 30%. Together, at least 45%,
          // where the second Session alone takes a few seconds at most.
          assert.isAtLeast(meta.cost.browserMs, timeoutMs * 0.35)
          assert.isAtMost(meta.cost.browserMs, meta.timingsMs.total)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "waits half the page's time for a first answer though the wall clock steps an hour forward as the Session is prepared",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["stalling"])
          const live = yield* Clock.Clock
          const timeoutMs = 20_000 * timeScale
          // The step comes as the first Session is prepared, before the page's first answer's share is read.
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article`, timeoutMs })).pipe(
            Effect.provideService(Clock.Clock, steppingBy(live, hour, afterMs(live, 50)))
          )
          assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts, proxy.exits().length], [200, "ok", 2, 2])
          // The first page waited for its answer for half the time it had, as with a steady clock, not none of it.
          assert.isAtLeast(meta.cost.browserMs, timeoutMs * 0.35)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "diagnoses a page that gives no answer from a new exit, within half the page's time, and notes it",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["stalling"])
          const timeoutMs = 20_000 * timeScale
          // A load budget as long as the request's, which the first exit would take whole.
          const result = yield* fetcher.diagnose(
            yield* request({ url: `${httpsSite.origin}/article`, timeoutMs }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: timeoutMs,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          assert.deepStrictEqual([result.status, result.verdict, proxy.exits().length], [200, "ok", 2])
          assert.match(result.notes[0] ?? "", /^attempt 1 ended timeout after \d+ ms; the Retry Rules took new-exit$/)
          // A load budget that ends first, with an assertion that would wait out the rest of the page's time.
          const again = yield* throughProxy(["stalling"])
          const shortLoad = yield* again.fetcher.diagnose(
            yield* request({ url: `${again.httpsSite.origin}/article`, timeoutMs }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 1_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: timeoutMs,
              selector: "article"
            })
          )
          assert.deepStrictEqual([shortLoad.status, shortLoad.verdict, again.proxy.exits().length], [200, "ok", 2])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "prices a result's bytes through the Proxy Source and its browser time under the Engine's rates",
      () =>
        Effect.gen(function*() {
          const rates = { perGigabyte: 8, perBrowserHour: 0.09 }
          const { fetcher, httpsSite } = yield* throughProxy([], undefined, rates)
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article` }))
          const { price, ...counts } = meta.cost
          assert.strictEqual(price, Cost.priced(counts, rates, { direct: false }).price)
          assert.isAbove(price ?? 0, Cost.priced(counts, rates, { direct: true }).price ?? 0)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "reports what every attempt of a Fetch that ends blocked used, beside its error, priced",
      () =>
        Effect.gen(function*() {
          const rates = { perGigabyte: 8, perBrowserHour: 0.09 }
          const { fetcher, httpsSite, proxy } = yield* throughProxy([], undefined, rates)
          // Each refusal takes a new exit, up to the four attempts the request allows.
          const error = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${httpsSite.origin}/refused`,
              mode: "headless",
              retryRules: { maxAttempts: 4, blocked: ["new-exit"] }
            })
          ))
          const blocked = error._tag === "Blocked" ? error : undefined
          const meta = blocked?.meta
          const exits = proxy.exits()
          assert.deepStrictEqual(
            [error._tag, blocked?.attempts, meta?.attempts, meta?.mode, exits.length],
            ["Blocked", 4, 4, "headless", 4]
          )
          // The last attempt's Session, on the last exit.
          assert.strictEqual(credentials(`user-session-${meta?.session?.id ?? ""}`), exits.at(-1))
          // Once every connection has closed, what each exit carried is known: the
          // cost holds more than any three exits carried, so some of each of the four,
          // and no more than all four did.
          yield* eventually(() => proxy.open() === 0)
          const bytes = meta?.cost.bytes ?? 0
          assert.isAbove(bytes, proxy.exchanged() - Math.min(...exits.map((exit) => proxy.exchanged(exit))))
          assert.isAtMost(bytes, proxy.exchanged())
          // Four Sessions' browser time, each until it closed, within the Fetch's. Each Session
          // holds the browser for at least as long as its exit had a connection open, as the
          // proxy timed it, so the four together hold it for at least those four spans: a
          // Session left out would take its whole span, hundreds of milliseconds, with it.
          // 25 ms for each Session covers rounding down to whole milliseconds and its
          // connections' ends reaching the proxy after the Session has closed.
          const browserMs = meta?.cost.browserMs ?? 0
          const total = meta?.timingsMs.total ?? 0
          const spans = exits.map((exit) => proxy.heldMs(exit))
          const held = spans.reduce((sum, span) => sum + span, 0)
          const perSession = 25 * timeScale
          const slack = exits.length * perSession
          assert.isAtLeast(browserMs, held - slack)
          assert.isAtMost(browserMs, total)
          // And the bound would catch any one Session left out. The Sessions run one after
          // another, each closed before the next is prepared, within the Fetch's total, so
          // three of them hold at most the total less the fourth's own time, which is at least
          // its span less its 25 ms. That is below the bound when the time no exit had a
          // connection open is shorter than the shortest span, less the slack and 25 ms more.
          assert.isBelow(total - held, Math.min(...spans) - slack - perSession)
          const { price, ...counts } = meta?.cost ?? { bytes: 0, browserMs: 0 }
          assert.strictEqual(price, Cost.priced(counts, rates, { direct: false }).price)
          // The error's body gives it beside the error, not in its details.
          const body = toErrorBody(error, "r1")
          assert.deepStrictEqual(body.meta, meta)
          assert.notProperty(body.error.details ?? {}, "meta")
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "counts the bytes of a Session prepared for an attempt that got no turn",
      () =>
        Effect.gen(function*() {
          // Ten minutes between two of a Site's requests leave the second no turn.
          const { fetcher, httpsSite, proxy } = yield* throughProxy([], { ...unlimited, intervalMs: 600_000 })
          const blank = yield* request({ url: `${httpsSite.origin}/blank`, retryRules: { empty: ["new-session"] } })
          const { notBegun, started, value: { meta } } = yield* waitsOf(() => fetcher.fetch(blank))
          // Logged, with the Mode it would have run in, and never as begun: only the first attempt's page was asked for.
          assert.deepStrictEqual(notBegun, [{ attempt: 2, mode: "headless", reason: "NoTurnInTime" }])
          assert.deepStrictEqual(started.map(({ attempt }) => attempt), [1])
          const [first, second] = proxy.exits()
          assert.deepStrictEqual([meta.verdict, meta.attempts, second === undefined], ["empty", 1, false])
          // The second Session checked its Exit IP through its own exit before its page got no turn.
          yield* eventually(() => proxy.open() === 0)
          assert.isAbove(meta.cost.bytes, proxy.exchanged(first))
          assert.isAtMost(meta.cost.bytes, proxy.exchanged())
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "renders the page of an attempt whose retry got no turn from the parse its Verdict was read from",
      () =>
        Effect.gen(function*() {
          // Ten minutes between two of a Site's requests leave the retry no turn,
          // so the first attempt's page is the result, read in a worker for its length.
          const { fetcher, httpsSite } = yield* throughProxy([], { ...unlimited, intervalMs: 600_000 })
          const { value: { meta }, parsedAgain } = yield* pageRendersOf(fetcher.fetch(
            yield* request({ url: `${httpsSite.origin}/blank-long`, retryRules: { empty: ["new-session"] } })
          ))
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["empty", 1])
          assert.deepStrictEqual(parsedAgain, [false])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "loads the page again in http Mode in a new Session when its exit breaks after the Session's check",
      () =>
        Effect.gen(function*() {
          // Under a long backoff, so that a failure on the exit counted as the Site's error
          // would hold the Site, and the new Session would get no turn.
          const { fetcher, httpsSite } = yield* throughProxy(["breaking"], {
            ...unlimited,
            backoffMs: 600_000,
            maxBackoffMs: 600_000
          })
          const { value: { data, meta }, messages } = yield* logging(
            fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article`, mode: "http" }))
          )
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.strictEqual(meta.mode, "http")
          assert.include(messages, retryMessage)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "sends in http Mode what a headless Fetch sends through a Proxy Source, through each redirect",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite } = yield* throughProxy()
          for (const mode of ["http", "headless"] as const) {
            const fetched = yield* fetcher.fetch(yield* request({ url: `${httpsSite.origin}/${mode}-hop-1`, mode }))
            assert.strictEqual(fetched.data.url, `${httpsSite.origin}/${mode}-hop-3`)
          }
          const reference = yield* fetcherDiagnose(`${httpsSite.origin}/reference-hop-1`).pipe(
            Effect.provideService(Fetcher.Fetcher, fetcher)
          )
          assert.strictEqual(reference.url, `${httpsSite.origin}/reference-hop-3`)
          assertSameHops(httpsSite.received, yield* isXrioBrowserAt(executablePath ?? ""))
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "loads a page whose tunnel did not open again, on another exit each time, up to the attempt limit, and fails with the last error",
      () =>
        Effect.gen(function*() {
          const { fetcher, nowhere, proxy } = yield* throughProxy()
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: nowhere })))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : "", proxy.exits().length],
            ["NavigationFailed", "ERR_TUNNEL_CONNECTION_FAILED", 4]
          )
          // Each attempt began, so the error says how many there were and what the four Sessions used.
          const meta = error._tag === "NavigationFailed" ? error.meta : undefined
          const last = proxy.exits().at(-1)
          assert.deepStrictEqual(
            [meta?.attempts, last],
            [4, meta === undefined ? "no meta" : credentials(`user-session-${meta.session?.id ?? ""}`)]
          )
          yield* eventually(() => proxy.open() === 0)
          assert.isAbove(meta?.cost.bytes ?? 0, proxy.exchanged(last))
          assert.isAtMost(meta?.cost.bytes ?? 0, proxy.exchanged())
          const once = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: nowhere, retryRules: { maxAttempts: 2 } }))
          )
          assert.deepStrictEqual([once._tag, proxy.exits().length], ["NavigationFailed", 6])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "counts each attempt as a new request of its Site, and ends with the one before an attempt that gets no turn",
      () =>
        Effect.gen(function*() {
          // Ten minutes between two of a Site's requests leave the second no turn.
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["breaking"], { ...unlimited, intervalMs: 600_000 })
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${httpsSite.origin}/article` })))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : "", proxy.exits().length],
            ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR", 2]
          )
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "loads a page again on another exit when its TLS failed after the site read the request, unless the request's rules say otherwise",
      () =>
        Effect.gen(function*() {
          const { fetcher, proxy, refusingSite } = yield* throughProxy()
          const outcome = (error: { readonly _tag: string }) => [
            error._tag,
            error._tag === "NavigationFailed" && "reason" in error ? error.reason : "",
            refusingSite.requests(),
            proxy.exits().length
          ]
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${refusingSite.origin}/` })))
          assert.deepStrictEqual(outcome(error), ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR", 4, 4])
          const once = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${refusingSite.origin}/`, retryRules: { error: [] } }))
          )
          assert.deepStrictEqual(outcome(once), ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR", 5, 5])
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "takes a new exit as the request's rules say for a page that failed after a redirect",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy()
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${httpsSite.origin}/away`, retryRules: { maxAttempts: 2 } }))
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : "", proxy.exits().length],
            ["NavigationFailed", "ERR_TUNNEL_CONNECTION_FAILED", 2]
          )
          assert.lengthOf(httpsSite.received.filter(({ line }) => line.startsWith("GET /away ")), 2)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "takes a new exit for a page that loaded and then went on to an address its route could not reach",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy()
          // Chrome's error page stands in for the document the page went on to, once it had loaded: the page's
          // Verdict is `error`, whose rule takes a new exit, and the Fetch ends as a page that could not be loaded.
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({ url: `${httpsSite.origin}/away-once-loaded`, retryRules: { maxAttempts: 2 } })
            )
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : error.message, proxy.exits().length],
            ["NavigationFailed", "ERR_TUNNEL_CONNECTION_FAILED", 2]
          )
          assert.lengthOf(httpsSite.received.filter(({ line }) => line.startsWith("GET /away-once-loaded ")), 2)
        })
    )

    it.effect.skipIf(process.platform === "win32")(
      "diagnoses the page from a new Session when its exit breaks after the Session's check, and notes it",
      () =>
        Effect.gen(function*() {
          const { fetcher, httpsSite, proxy } = yield* throughProxy(["breaking"])
          const result = yield* fetcher.diagnose(
            yield* request({ url: `${httpsSite.origin}/article` }),
            yield* Schema.decodeUnknownEffect(DiagnosticOptions)({
              loadTimeoutMs: 5_000,
              networkIdleTimeoutMs: 0,
              assertionTimeoutMs: 0
            })
          )
          assert.deepStrictEqual(
            [result.status, result.error, result.session.exitCountry, proxy.exits()[1]],
            [200, undefined, "DE", credentials(`user-session-${result.session.id}`)]
          )
          assert.match(result.notes[0] ?? "", /^attempt 1 ended error after \d+ ms; the Retry Rules took new-exit$/)
        })
    )
  })
})
