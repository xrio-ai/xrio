// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page, Targets } from "@xrio-ai/driver"
import { Deferred, Effect, Exit, FileSystem, Option, Schema } from "effect"
import { createServer } from "node:http"
import { linuxSessionsFor } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { standIns } from "./ProgramStandIns.ts"
import { attributeOf, reportOf } from "./Report.ts"
import { listen } from "./Server.ts"
import { buildPersonaSkip, onLinux, personasHere, withoutPersonas } from "./Skips.ts"

/**
 * Chrome registers `google-chrome:` as the browser's own direct-launch
 * scheme, whose addresses a page may not open, and a build without Chrome's
 * branding registers `chromium:`. A page in a Session that presents a Persona,
 * whose brand lists name Google Chrome, meets the two schemes as a page in
 * Chrome does; a page anywhere else, whose brand lists are Chromium's own,
 * meets them as a page in Chromium does. Both but for the focus a prompt
 * takes where a browser on Linux shows one for an address it hands on, which
 * this browser does not (`expected`).
 */
const schemes = ["google-chrome", "chromium"] as const
type Scheme = typeof schemes[number]

/** Every way a page can try an address: from its own script, or on a person's click (`-trusted`). */
const ways = [
  "link-click-trusted",
  "link-blank-click-trusted",
  "link-click-script",
  "location-href-trusted",
  "location-href-script",
  "location-assign-script",
  "location-replace-script",
  "window-open-trusted",
  "window-open-script",
  "iframe-src-set",
  "iframe-created-with-src",
  "form-submit-script",
  "meta-refresh-script"
] as const
type Way = typeof ways[number]

const addressOf = (scheme: Scheme) => `${scheme}://example.com/path`

/**
 * A page that tries the address in its query the way its query names: at
 * once from its own script, or on the first click on a link or button that
 * covers the page; later clicks do nothing. Two and a half seconds after the
 * try it writes what its script read to `#report`'s `data-reading`, and on
 * the click it marks `#report` with `data-clicked`.
 */
const page = String.raw`<!doctype html><meta charset=utf-8>
<style>#hit{position:fixed;left:0;top:0;width:400px;height:200px;display:block;background:#ccc}</style>
<pre id="report"></pre><script>
const query = new URLSearchParams(location.search)
const address = query.get("address"), way = query.get("way")
const report = document.querySelector("#report")
const reading = { navigations: [], beforeunload: 0, hidden: false, blur: false }
if (window.navigation) navigation.addEventListener("navigate", (e) => reading.navigations.push(e.navigationType + " " + e.destination.url))
addEventListener("beforeunload", () => reading.beforeunload++)
addEventListener("blur", () => { reading.blur = true }, true)
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") reading.hidden = true })
const watchWindow = (opened) => {
  reading.opened = opened === null ? "null" : "window"
  if (opened !== null) setTimeout(() => { reading.closedAfter2s = opened.closed }, 2000)
}
const watchFrame = (frame) => {
  reading.frameLoads = 0
  frame.addEventListener("load", () => reading.frameLoads++)
}
const finish = () => setTimeout(() => {
  reading.hasFocus = document.hasFocus()
  report.setAttribute("data-reading", JSON.stringify(reading))
}, 2500)
const act = () => {
  try {
    switch (way) {
      case "link-click-script": { const a = document.createElement("a"); a.href = address; document.body.append(a); a.click(); break }
      case "location-href-trusted": case "location-href-script": location.href = address; break
      case "location-assign-script": location.assign(address); break
      case "location-replace-script": location.replace(address); break
      case "window-open-trusted": case "window-open-script": watchWindow(window.open(address)); break
      case "iframe-src-set": { const f = document.createElement("iframe"); document.body.append(f); watchFrame(f); f.src = address; break }
      case "iframe-created-with-src": { const d = document.createElement("div"); d.innerHTML = '<iframe src="' + address + '"></iframe>'; const f = d.firstChild; watchFrame(f); document.body.append(f); break }
      case "form-submit-script": { const form = document.createElement("form"); form.method = "get"; form.action = address; document.body.append(form); form.submit(); break }
      case "meta-refresh-script": { const m = document.createElement("meta"); m.httpEquiv = "refresh"; m.content = "0;url=" + address; document.head.append(m); break }
    }
  } catch (e) { reading.threw = e && e.name }
  finish()
}
if (way.endsWith("-trusted")) {
  const link = way.startsWith("link-")
  const hit = document.createElement(link ? "a" : "button")
  hit.id = "hit"
  hit.textContent = "hit"
  if (link) { hit.href = address; if (way === "link-blank-click-trusted") hit.target = "_blank" }
  let clicked = false
  hit.addEventListener("click", (e) => {
    if (clicked) { e.preventDefault(); return }
    clicked = true
    report.setAttribute("data-clicked", "true")
    if (link) finish(); else act()
  })
  document.body.append(hit)
} else {
  addEventListener("load", () => setTimeout(act, 200))
}
</script>`

/**
 * What the page writes to `data-reading`. `threw` is kept, so that a try that
 * threw differs from every expected reading, none of which has it.
 */
const Reading = Schema.Struct({
  navigations: Schema.Array(Schema.String),
  beforeunload: Schema.Int,
  hidden: Schema.Boolean,
  blur: Schema.Boolean,
  hasFocus: Schema.Boolean,
  opened: Schema.optionalKey(Schema.Literals(["null", "window"])),
  closedAfter2s: Schema.optionalKey(Schema.Boolean),
  frameLoads: Schema.optionalKey(Schema.Int),
  threw: Schema.optionalKey(Schema.String)
})

const readingOf = (reading: Partial<Omit<typeof Reading.Type, "threw">>): typeof Reading.Type => ({
  navigations: [],
  beforeunload: 0,
  hidden: false,
  blur: false,
  hasFocus: true,
  ...reading
})

type Where = "Session with a Persona" | "Session without a Persona" | "regular profile"

/**
 * What a page's script reads of a try in `where`, as a page in Chrome reads it
 * for `google-chrome:` and `chromium:`, and as a page in Chromium reads it with
 * the two swapped (`registered` is the scheme the browser registers).
 */
const expected = (scheme: Scheme, way: Way, registered: Scheme, where: Where) => {
  const refused = scheme === registered
  const window = way === "window-open-trusted" || way === "window-open-script"
  const frame = way === "iframe-src-set" || way === "iframe-created-with-src"
  if (refused) {
    // Refused before any event fires: the page reads that nothing happened.
    return readingOf({
      ...(window ? { opened: "null" as const } : {}),
      ...(frame ? { frameLoads: 0 } : {})
    })
  }
  // Handed on as any scheme the browser does not load itself. Where a browser
  // on Linux asks the system and shows its prompt, the prompt takes the page's
  // focus: a `blur`, and `hasFocus()` false, on every trusted try and on the
  // first try of a script's or a frame's. This browser asks the system nothing
  // and shows no prompt for any scheme, so its page keeps its focus there:
  // these focus readings are this browser's, for every scheme it hands on.
  switch (way) {
    case "link-blank-click-trusted":
      // The new tab opens and takes the focus.
      return readingOf({ hidden: true, blur: true, hasFocus: false })
    case "window-open-trusted":
      // The new window opens, stays open and takes the focus. A Session's
      // window is one of its own; the regular profile's opens as a tab of the
      // page's own window, which hides the page.
      return readingOf({
        opened: "window",
        closedAfter2s: false,
        hasFocus: false,
        ...(where === "regular profile" ? { hidden: true, blur: true } : {})
      })
    case "window-open-script":
      // No window without a click, whatever the scheme.
      return readingOf({ opened: "null" })
    case "iframe-src-set":
    case "iframe-created-with-src":
      return readingOf({ frameLoads: 0 })
    case "location-replace-script":
    case "meta-refresh-script":
      return readingOf({ navigations: [`replace ${addressOf(scheme)}`], beforeunload: 1 })
    case "form-submit-script":
      // A form sent by GET gives its address an empty query.
      return readingOf({ navigations: [`push ${addressOf(scheme)}?`], beforeunload: 1 })
    default:
      return readingOf({ navigations: [`push ${addressOf(scheme)}`], beforeunload: 1 })
  }
}

/**
 * What a case's name says of the focus readings: for a scheme the browser
 * hands on, they are this browser's, which shows no prompt, and not those of
 * a browser on Linux that does.
 */
const focusExceptFor = (scheme: Scheme, registered: Scheme) =>
  scheme === registered ? "" : ", but for the focus a prompt on Linux takes"

const fixture = Effect.fn("DirectLaunchScheme.fixture")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(page)
  })
  return `http://127.0.0.1:${yield* listen(server)}`
})

/** Clicks `page` where the page's link or button covers it, until the page marks the click. */
const clickThrough = Effect.fn("DirectLaunchScheme.clickThrough")(
  function*(connection: Connection.Connection, target: Page.Page) {
    yield* Effect.gen(function*() {
      while (true) {
        yield* connection.send("Target.activateTarget", { targetId: target.targetId })
        for (const type of ["mousePressed", "mouseReleased"] as const) {
          yield* target.send("Input.dispatchMouseEvent", { type, x: 100, y: 100, button: "left", clickCount: 1 })
        }
        // A page drops input until its first frame is shown, which its load does not wait for.
        if (
          Option.isSome(
            yield* attributeOf(target, { attribute: "data-clicked" }).pipe(Effect.timeoutOption("1 second"))
          )
        ) {
          return
        }
      }
    }).pipe(Effect.timeout(browserEventBound))
  }
)

/** Starts the browser with the stand-ins first on its `PATH`, and gives it with the stand-ins' record. */
const launchWithStandIns = Effect.fn("DirectLaunchScheme.launchWithStandIns")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-direct-launch-" })
  const { path, calls } = yield* standIns(directory)
  const browser = yield* launch([], undefined, { PATH: path })
  return { browser, standInCalls: fileSystem.readFileString(calls) }
})

/** Opens `url` in a page of `where`, and waits for its load. */
const openIn = Effect.fn("DirectLaunchScheme.openIn")(
  function*(browser: Connection.Connection, where: Where, url: string) {
    if (where === "regular profile") return yield* openRegularPage(browser, url)
    const { product } = yield* browser.send("Browser.getVersion", {})
    const [persona] = linuxSessionsFor(product.slice(product.indexOf("/") + 1))
    const context = yield* BrowserContext.make(
      browser,
      where === "Session with a Persona" ? { session: persona! } : {}
    )
    // Every target of the Session followed, a window it opens included, as the Engine follows them.
    yield* (yield* Targets.make(browser)).follow(context)
    const target = yield* Page.open(context)
    yield* Page.navigate(target, url, { until: "load", maxWait: "10 seconds" })
    return target
  }
)

/**
 * Starts the browser with the stand-ins first on its `PATH`, opens the page
 * in `where`, tries `scheme` the way `way` names, and returns what the page
 * read and the stand-ins' record.
 */
const attempt = Effect.fn("DirectLaunchScheme.attempt")(function*(where: Where, scheme: Scheme, way: Way) {
  const { browser, standInCalls } = yield* launchWithStandIns()
  const origin = yield* fixture()
  const target = yield* openIn(browser, where, `${origin}/?address=${encodeURIComponent(addressOf(scheme))}&way=${way}`)
  if (way.endsWith("-trusted")) yield* clickThrough(browser, target)
  const reading = yield* reportOf(target, Reading, { attribute: "data-reading" })
  return { reading, calls: yield* standInCalls }
})

/**
 * A page that, once loaded, goes to `/redirect`, which its server answers
 * with a redirect to the address, and a second later, if it is still there,
 * asks its server for `/stayed`.
 */
const redirectedPage = String.raw`<!doctype html><script>
addEventListener("load", () => setTimeout(() => {
  setTimeout(() => fetch("/stayed"), 1000)
  location.href = "/redirect"
}, 200))
</script>`

/**
 * Opens `redirectedPage` in `where` with its server redirecting to an
 * address of `scheme`, and returns whether the page was still there to ask
 * for `/stayed` within three seconds, and the stand-ins' record. A redirect
 * reaches the browser's check of an address of its scheme with the page's
 * own document as the navigation's initiator, as an address the page sent
 * would: where the scheme is the one the page's renderer refuses, the
 * browser ends that renderer, the page with it, and the tab shows the
 * navigation's error.
 */
const redirect = Effect.fn("DirectLaunchScheme.redirect")(function*(where: Where, scheme: Scheme) {
  const { browser, standInCalls } = yield* launchWithStandIns()
  const stayed = yield* Deferred.make<void>()
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1")
    if (pathname === "/redirect") {
      response.writeHead(302, { location: addressOf(scheme), "cache-control": "no-store" }).end()
    } else if (pathname === "/stayed") {
      Deferred.doneUnsafe(stayed, Exit.void)
      response.writeHead(204).end()
    } else {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(redirectedPage)
    }
  })
  yield* openIn(browser, where, `http://127.0.0.1:${yield* listen(server)}/`)
  const pageStayed = Option.isSome(yield* Deferred.await(stayed).pipe(Effect.timeoutOption("3 seconds")))
  return { pageStayed, calls: yield* standInCalls }
})

layer(NodeServices.layer, { excludeTestServices: true })("The browser's own direct-launch scheme", (it) => {
  for (const scheme of schemes) {
    for (const way of ways) {
      it.effect(
        `a ${scheme}: address by ${way} reads as in Chrome${
          focusExceptFor(scheme, "google-chrome")
        }, in a Session that presents a Persona`,
        (test) =>
          Effect.gen(function*() {
            const skip = yield* buildPersonaSkip
            test.skip(skip !== undefined, skip)
            test.skip(!personasHere, withoutPersonas)
            const { reading, calls } = yield* attempt("Session with a Persona", scheme, way)
            assert.deepStrictEqual(reading, expected(scheme, way, "google-chrome", "Session with a Persona"))
            // Neither scheme reaches a program of the system, whichever the browser registers.
            assert.strictEqual(calls, "")
          }).pipe(Effect.scoped)
      )
    }
  }

  // A context that presents no Persona keeps Chromium's brand lists, and so
  // Chromium's scheme: the regular profile, and a Session made without a
  // Persona, as every Session is where the browser applies none. The focus
  // readings these cases hold are Linux's.
  for (const where of ["Session without a Persona", "regular profile"] as const) {
    for (const scheme of schemes) {
      for (const way of ["location-href-script", "window-open-trusted"] as const) {
        it.effect.skipIf(!onLinux)(
          `a ${scheme}: address by ${way} reads as in Chromium${focusExceptFor(scheme, "chromium")}, in a ${where}`,
          () =>
            Effect.gen(function*() {
              const { reading, calls } = yield* attempt(where, scheme, way)
              assert.deepStrictEqual(reading, expected(scheme, way, "chromium", where))
              assert.strictEqual(calls, "")
            }).pipe(Effect.scoped)
        )
      }
    }
  }

  // A server's redirect of a page's own navigation reaches the browser's
  // check as an address the page sent would. The page whose renderer refuses
  // the address's scheme loses its renderer, as in a browser whose own scheme
  // that is; for the other scheme the page stays, as it does for any address
  // the browser hands on.
  for (
    const [where, registered] of [
      ["Session with a Persona", "google-chrome"],
      ["Session without a Persona", "chromium"]
    ] as const
  ) {
    for (const scheme of schemes) {
      const ends = scheme === registered
      it.effect(
        `a server's redirect of a page's navigation to a ${scheme}: address ${
          ends ? "ends the page's renderer" : "leaves the page where it was"
        }, in a ${where}`,
        (test) =>
          Effect.gen(function*() {
            if (where === "Session with a Persona") {
              const skip = yield* buildPersonaSkip
              test.skip(skip !== undefined, skip)
              test.skip(!personasHere, withoutPersonas)
            }
            const { pageStayed, calls } = yield* redirect(where, scheme)
            assert.strictEqual(pageStayed, !ends)
            assert.strictEqual(calls, "")
          }).pipe(Effect.scoped)
      )
    }
  }
})
