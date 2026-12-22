// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Effect, Logger, References } from "effect"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks } from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { page } from "./BlockSite.ts"
import { executablePath, fetcherLayer, paragraph, request } from "./Fetchers.ts"
import { listen } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of how long a page with no wait condition
// and no actions is waited on before it is read: an app that draws its page
// from data it asks for after its load is read once that data has come.

/**
 * How long the app's site takes to answer each request for its data on `/app`:
 * well past the page's load and its network's going quiet, half a second
 * after it, and, in every browser variant, within the 5 seconds the attempt
 * waits at most for its network to go idle (`Fetcher.idleWaitMs`), with time
 * to spare for the page's load.
 */
const dataMs = Math.min(2_000 * timeScale, Fetcher.idleWaitMs - 1_500)

/**
 * How long it takes on `/app-soon`, which a page goes on to during the wait on
 * its own network: past that page's network going quiet, and, with the time
 * the first page takes to go on to it (`goMs`), within the same 5 seconds.
 */
const soonMs = 1_500

/** How long after its load `/goes-to-app` goes on to `/app-soon`: once the attempt has first judged it, in every variant. */
const goMs = Math.min(1_500 * timeScale, 2_000)

/** How long the Retry Rules wait on the check of `/check-clears-in-place`. */
const checkWaitMs = 3_000 * timeScale

/**
 * How long after its load the check of `/check-clears-in-place` clears in
 * place: within the Retry Rules' wait, which began half a second after the
 * load at the soonest, and half a second before its end at least.
 */
const clearsMs = checkWaitMs - 500 * timeScale

/**
 * How long the site takes to answer each of the requests for its data the
 * app makes once the check has cleared in place: past the end of the Retry
 * Rules' wait, and within the 5 seconds the attempt waits for its network.
 */
const afterCheckMs = 3_000

/**
 * How long the site takes to answer each of the requests for its data the
 * app of `/check-clears-then-leaves` makes once the check has cleared in
 * place, after which it goes on to `/arrives-late`: 2 seconds past the
 * soonest end of the Retry Rules' wait on the check, `checkWaitMs` after it
 * began half a second after the load, in every variant, so that the wait's
 * last read finds the app's frame with its data still in flight, and the
 * attempt then waits on its network; and, with `arrivesMs`, within the 5
 * seconds it waits at most.
 */
const leaveDataMs = 500 * timeScale + 2_500

/**
 * How long the site takes to answer the navigation to `/arrives-late`: well
 * past the half second after which the page it leaves, its own requests
 * ended, would read as idle were it not leaving.
 */
const arrivesMs = 1_500

/**
 * How long after `/fills-then-refused` draws its frame it goes on to
 * `/refused-then-clears`: once the Retry Rules' wait for its content has read
 * the frame, and within the wait on its network that follows.
 */
const refuseMs = 1_000 * timeScale

/** How long after its load `/refused-then-clears` goes on to `/static`: past the read that finds the refusal. */
const refusalClearsMs = 2_000 * timeScale

/**
 * How long the site takes to answer the picture of `/shell-app`, which holds
 * its load: past the Retry Rules' wait for content's first read of its shell,
 * read every quarter of a second.
 */
const pictureMs = 1_500

/**
 * How long the site takes to answer each of the requests for its data that
 * `/shell-app` makes once it has loaded: with `pictureMs`, within the 5
 * seconds the attempt waits at most for its network to go idle.
 */
const shellDataMs = 1_000

/**
 * How long after its load `/limited-then-blank-shell` goes on to
 * `/blank-shell`: about when its navigation settles, its network quiet half
 * a second after its load, so that the attempt's first read can land on the
 * app before it has loaded.
 */
const limitedLeavesMs = 500

/** How long after it begins `/blank-shell` draws its frame: past the attempt's first read of it, blank. */
const blankShellFrameMs = 500 * timeScale

/**
 * How long the site takes to answer the picture that holds `/blank-shell`'s
 * load: past the Retry Rules' wait for content's read of its frame, read
 * every quarter of a second, and, with `shellDataMs`, within the 5 seconds
 * the attempt waits at most from that read for its network to go idle.
 */
const blankShellPictureMs = blankShellFrameMs + 1_500

/**
 * How long the site takes to answer the data `/clearing-shell` asks for at
 * its load: past its network's going quiet half a second after its load, as
 * Chrome measures quiet with one request in flight, and within the 5 seconds
 * the attempt waits at most for its network to go idle.
 */
const clearingDataMs = 2_000

/**
 * How long the site takes to begin the answer of `/silent-body`'s request,
 * whose body it then holds open with no more data: past that page's network
 * going quiet, so that the attempt waits on it.
 */
const silentAfterMs = 1_000

/**
 * How long the site takes to answer `/post-app`'s POST for its data, sent at
 * its load: past the two seconds a beacon counts, as an app's API can be
 * slow, and within the 5 seconds the wait takes at most, about two and a
 * half seconds into it.
 */
const postDataMs = 3_000

/**
 * When the other Site begins its answer to `/elsewhere-app`'s POST for its
 * data, within the two seconds such a POST counts with no answer, and when
 * each later part of it comes, the last well past those two seconds, each
 * within a second of the one before, so that the body is still under way
 * then.
 */
const elsewhereDataMs = [1_000, 1_800, 2_600, 3_200] as const

/**
 * When the other Site begins its answer to `/elsewhere-late-app`'s POST, past
 * the two seconds such a POST counts with no answer and before the half
 * second of quiet after them ends, and when each later part of it comes,
 * within a second of the one before, the last within the 5 seconds the
 * attempt waits at most for the page's network to go idle.
 */
const elsewhereLateDataMs = [2_200, 2_800, 3_500] as const

/**
 * How long the site takes to answer each link of `/chain-app`'s chain of
 * requests for its data, each sent once the one before it has ended: a slow
 * first call, then two quick ones, all within the 5 seconds the attempt waits
 * at most, from the half second after its load the attempt waits first.
 */
const chainMs = [3_200, 500, 500] as const

/**
 * The time `/late-feed` and `/feed-then-leaves` are given: enough that the
 * page's time left is under 20 seconds when its network is first waited on,
 * in a release or DCHECK run, so that a quarter of it is under the 5 seconds
 * the wait takes at most; in an ASan run, whose pages load slower, as much
 * again thrice, so the cases still read the page, though the quarter may not
 * come before the app's data there.
 */
const feedTimeoutMs = 12_000 * timeScale

/**
 * How long the site takes to answer `/late-feed`'s request for its posts,
 * sent at its load: past a quarter of that page's time left as the wait on
 * its network begins, half a second or more after its load, and within half
 * of it and the 5 seconds the wait takes at most.
 */
const feedMs = 4_000

/**
 * How long the site takes to answer `/feed-then-leaves`'s request for its
 * data, after which the app goes on to `/drawn-on-load`: past a quarter of
 * that page's time left as the wait on its network begins, so that the wait
 * goes past it for the request.
 */
const leaveFeedMs = 3_400

/**
 * How long the site takes to answer `/drawn-on-load`, and then its picture,
 * which holds its load: so that the page commits during the wait on the
 * network of the page it replaces and loads after that wait has ended.
 */
const drawnOnLoadMs = 300

/**
 * How long after `/blank-app-asks-late` and `/blank-silent-late` draw their
 * frame they send their next request: after the Retry Rules' wait for content
 * has most likely read the frame, which it reads every quarter of a second,
 * with the page's network idle, and well within the half second the attempt
 * then waits for such a request.
 */
const askMs = 200

/**
 * The time `/silent-bodies`, `/silent-app` and `/posts-elsewhere` are given:
 * a page that holds three bodies the page never reads, or three requests
 * never answered, never goes almost idle by Chrome's measure, so a navigation that waited for that alone read it only at its
 * deadline, near all of it.
 */
const silentTimeoutMs = 30_000 * timeScale

/**
 * How long the site takes to answer `/silent-app`'s requests for its data,
 * sent at its load: past the moment its three silent bodies stop counting,
 * two seconds after the load, and the half second after it, so that the
 * page settles only once its data has come.
 */
const silentDataMs = 3_000

/**
 * How long after its load `/checks-then-reloads`'s check page loads its own
 * address again: within the wait on its network, which the request it holds
 * open keeps until 5 seconds after it began, half a second or more after the
 * load, and late in it, so that the app that answers the second time has
 * less of that wait left than it takes to load.
 */
const reloadMs = 4_000

/**
 * How long the site takes to answer the picture that holds the load of the
 * app `/checks-then-reloads` answers the second time: past what was left of
 * the check page's wait, and within the 5 seconds from the app's own first
 * read, with time to spare for its load and its network's going quiet.
 */
const reloadPictureMs = 3_000

/**
 * How long after it begins `/chain-middle`, which a check page goes on to as
 * `/checks-then-reloads`'s does, goes on to `/chain-end`: before its own
 * load, which a picture never answered holds, and late in the 5 seconds it
 * is given to settle from its first read, so that `/chain-end` has less of
 * them left than it takes to load.
 */
const chainLeavesMs = 3_500

/**
 * How long the site takes to answer the picture that holds `/chain-end`'s
 * load: past what was left of `/chain-middle`'s time to settle, and within 5
 * seconds of the moment that time ended, with time to spare for its load and
 * its network's going quiet.
 */
const chainPictureMs = 2_500

/** The line the Engine logs once it has waited on a page until its network went idle, or its wait's time ran out. */
const idleMessage = "The page's network went idle, or its wait ended, so the attempt judges it again"

/** A box of the app's own beside its main content, with words enough that the page is no empty one without it. */
const sideBox = `<aside><h2>Trending</h2><ol>${
  ["Winter tides", "Harbour lights", "Mountain passes", "River ferries", "Old stone bridges"]
    .map((topic) => `<li>${topic}</li>`).join("")
}</ol><p>Privacy, Terms and Help</p></aside>`

/** A site's menu of ten links, as its header shows on every page, so that a page that holds it leads on into the site. */
const siteMenu = `<nav><ul>${
  ["Rivers", "Lakes", "Coasts", "Harbours", "Bridges", "Ferries", "Mountains", "Passes", "Towns", "Maps"]
    .map((topic) => `<li><a href="/${topic.toLowerCase()}">${topic}</a></li>`).join("")
}</ul></nav>`

/** In a page's script, its site's origin as localhost, another Site than 127.0.0.1, which the site is served as. */
const otherSite = `location.origin.replace("127.0.0.1", "localhost")`

/**
 * The app's script: it asks for its title and its posts under `data`, draws
 * its main content from them, and then runs `then`.
 */
const appScript = (data: string, then = "") =>
  `Promise.all([fetch("${data}/title"), fetch("${data}/posts")].map((asked) => asked.then((answered) => answered.text()))).then(([title, posts]) => { document.title = title; document.getElementById("main").innerHTML = "<article><h1>" + title + "</h1>" + posts + "</article>"; ${then} })`

/**
 * The script of an app blank as it loads, until `goMs` after its load, past
 * the attempt's first judgement of it: it then draws its frame, titled
 * `Loading`, and runs `then`.
 */
const frameLater = (then: string) =>
  `addEventListener("load", () => setTimeout(() => { document.body.insertAdjacentHTML("afterbegin", ${
    JSON.stringify(`${sideBox}<main id="main"></main>`)
  }); document.title = "Loading"; ${then} }, ${goMs}))`

/**
 * A site that stands in for the web's apps: `/app` draws its main content
 * from two requests for data that its script makes as it loads, which the
 * site answers `dataMs` later, so that the page's network goes quiet as
 * Chrome first measures it, at most two of its requests in flight for half a
 * second, long before the page is drawn; `/app-soon` is the same, answered
 * `soonMs` later; `/static` is drawn in its own document; `/held` is drawn in
 * its own document too, but holds one request that the site never answers,
 * as a page that keeps a request open does; `/goes-to-app` is drawn in its
 * own document and holds such a request, and goes on to `/app-soon` `goMs`
 * after its load; `/check-then-held` is a check that passes 3 s after its
 * load and goes on to `/held`; and `/check-clears-in-place` is a check that,
 * `clearsMs` after its load, long after its network went idle, puts the
 * app's frame in its place in the same document and asks for the app's data,
 * which the site answers `afterCheckMs` later. `/blank-held` is a blank
 * page that holds a request the site never answers, the first time it is
 * asked for, and `/static`'s page after it; `/goes-to-blank`, the first time,
 * is drawn in its own document, holds such a request, and goes on `goMs`
 * after its load to `/blank-loading`, a blank page whose picture never comes,
 * so that it never loads, and is `/static`'s page after it; and
 * `/check-clears-then-leaves` is `/check-clears-in-place` whose app's data
 * comes `leaveDataMs` later, after which the app goes on to `/arrives-late`,
 * whose answer takes `arrivesMs`. `/blank-app` is blank until `goMs` after
 * its load, then draws its frame and asks for `/app`'s data;
 * `/check-then-blank-app` is a check that passes 3 s after its load and goes
 * on to `/blank-app`; `/blank-then-shell` is blank until `goMs` after its
 * load, and then goes on to `/shell-app`, which shows its frame in its own
 * document, holds its load on a picture the site answers `pictureMs` later,
 * and asks for its data, answered `shellDataMs` later, once it has loaded;
 * `/limited-then-blank-shell` is a refusal that goes on `limitedLeavesMs`
 * after its load to `/blank-shell`, which is blank as it begins, holds its
 * load on a picture the site answers `blankShellPictureMs` later, draws its
 * frame `blankShellFrameMs` after it begins, and asks for its data, answered
 * `shellDataMs` later, once it has loaded;
 * `/limited-then-clearing-shell` goes on the same way to `/clearing-shell`,
 * which is `/blank-shell` but for its load, at which it clears its frame and
 * asks for its data, answered `clearingDataMs` later;
 * and `/fills-then-refused` is blank until it draws its
 * frame `goMs` after its load, holding a request the site never answers, and
 * goes on `refuseMs` later to `/refused-then-clears`, a refusal that goes on
 * to `/static` `refusalClearsMs` after its load. `/silent-body` is drawn in
 * its own document and, at its load, asks for `/silent`, whose answer the
 * site begins `silentAfterMs` later and then holds open with no more data;
 * `/silent-bodies` is drawn so too and, at its load, asks for `/silent`
 * three times; `/silent-app` does so as it asks for its data, answered
 * `silentDataMs` later, and draws its main content from it;
 * `/hung-beacon` is drawn in its own document and, at its load, sends a
 * beacon the site never answers; `/post-elsewhere` is drawn so too and, at
 * its load, sends a POST to another Site, localhost, which never answers it;
 * `/posts-elsewhere` sends three such POSTs as it loads, and
 * `/post-own-site` sends `/post-elsewhere`'s POST to its own Site instead;
 * `/elsewhere-app` draws its main content from a POST to the other Site its
 * script sends at its load, whose answer begins and ends as
 * `elsewhereDataMs` says, and `/elsewhere-late-app` as
 * `elsewhereLateDataMs` says; `/post-app` draws its main content from a POST its script
 * sends at its load, which the site answers `postDataMs` later; `/chain-app` draws its main content from the last of a chain of
 * requests it makes from its load, answered `chainMs` later each; and
 * `/late-feed` is `/app` whose data comes `feedMs` later; and
 * `/feed-then-leaves` is `/app` whose data comes `leaveFeedMs` later, after
 * which it goes on to `/drawn-on-load`, which shows its frame and draws its
 * content at its load, both its answer and its picture's `drawnOnLoadMs`
 * late; `/feed-then-leaves-late` is the same, but goes on to
 * `/arrives-late`, whose answer takes `arrivesMs`. `/blank-app-asks-late` is
 * `/blank-app` that asks for its data `askMs` after it draws its frame, its
 * network idle meanwhile; `/blank-silent-late` is blank until `goMs` after
 * its load, then draws its content and, `askMs` later, asks for `/silent`;
 * and `/head-frame-app` is titled, and its script puts a hidden frame into
 * its head before the title at once, as some sites' scripts do, and draws
 * its article `goMs` after its load, blank until then.
 * `/checks-then-reloads` is, the first time, a check page answered with
 * status 498, with the site's menu and a paragraph of its own, that holds a
 * request the site never answers and loads its own
 * address again `reloadMs` after its load; then `/shell-app`'s frame, its
 * load held by a picture answered `reloadPictureMs` later, which then asks
 * for `/app`'s data and draws its main content from it.
 * `/checks-then-chains` is that check page, but for its going on to
 * `/chain-middle` in place of its own address; `/chain-middle` is the app's
 * frame, whose load a picture the site never answers holds, and which goes
 * on to `/chain-end` `chainLeavesMs` after it begins; `/chain-end` is the
 * app's frame, its load held by a picture answered `chainPictureMs` later,
 * which then asks for `/app`'s data and draws its main content from it.
 */
const makeAppSite = Effect.gen(function*() {
  const connections = new Set<Socket>()
  const article = `<article><h1>Rivers of Europe</h1><p>${paragraph.repeat(8)}</p></article>`
  const posts = `<p>${paragraph.repeat(8)}</p>`
  const dataDelays: Readonly<Record<string, number>> = {
    "/data": dataMs,
    "/soon-data": soonMs,
    "/after-check-data": afterCheckMs,
    "/leave-check-data": leaveDataMs,
    "/shell-data": shellDataMs,
    "/clearing-data": clearingDataMs,
    "/feed-data": feedMs,
    "/leave-feed-data": leaveFeedMs,
    "/post-data": postDataMs,
    "/silent-data": silentDataMs
  }
  // How many times each page was asked for.
  const asked = new Map<string, number>()
  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? "/", "http://127.0.0.1")
    const times = (asked.get(pathname) ?? 0) + 1
    asked.set(pathname, times)
    const answer = (body: string, head = "", status = 200) =>
      response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page(body, head))
    const [, data, item] = /^(\/[a-z-]+)\/(title|posts)$/.exec(pathname) ?? []
    const delay = data === undefined ? undefined : dataDelays[data]
    if (delay !== undefined) {
      setTimeout(
        () =>
          response.writeHead(200, { "content-type": "text/plain" }).end(item === "title" ? "Rivers of Europe" : posts),
        delay
      )
    } else if (pathname === "/app") {
      answer(`${sideBox}<main id="main"></main><script>${appScript("/data")}</script>`, "<title>Loading</title>")
    } else if (pathname === "/app-soon") {
      answer(`${sideBox}<main id="main"></main><script>${appScript("/soon-data")}</script>`, "<title>Loading</title>")
    } else if ((pathname === "/blank-held" || pathname === "/goes-to-blank") && times > 1) {
      answer(`${sideBox}${article}`, "<title>Rivers of Europe</title>")
    } else if (pathname === "/blank-held") {
      answer(`<script>fetch("/never")</script>`)
    } else if (pathname === "/goes-to-blank") {
      answer(
        `${sideBox}${article}<script>fetch("/never"); addEventListener("load", () => setTimeout(() => location.replace("/blank-loading"), ${goMs}))</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/blank-loading") {
      answer(`<img src="/never" alt="">`)
    } else if (pathname === "/check-clears-then-leaves") {
      answer(
        `<div id="check" style="display: none"><div></div></div><p>Powered and protected by <a href="/privacy">Example Shield</a></p><script>addEventListener("load", () => setTimeout(() => { document.body.innerHTML = ${
          JSON.stringify(`${sideBox}<main id="main"></main>`)
        }; document.title = "Loading"; ${
          appScript("/leave-check-data", `location.replace("/arrives-late")`)
        } }, ${clearsMs}))</script>`
      )
    } else if (pathname === "/arrives-late") {
      setTimeout(
        () =>
          answer(
            `<article><h1>Harbours of the North</h1><p>${paragraph.repeat(8)}</p></article>`,
            "<title>Harbours of the North</title>"
          ),
        arrivesMs
      )
    } else if (pathname === "/blank-app") {
      answer(`<script>${frameLater(appScript("/data"))}</script>`)
    } else if (pathname === "/blank-app-asks-late") {
      answer(`<script>${frameLater(`setTimeout(() => { ${appScript("/data")} }, ${askMs})`)}</script>`)
    } else if (pathname === "/blank-silent-late") {
      answer(
        `<script>addEventListener("load", () => setTimeout(() => { document.body.insertAdjacentHTML("afterbegin", ${
          JSON.stringify(`${sideBox}${article}`)
        }); document.title = "Rivers of Europe"; setTimeout(() => fetch("/silent"), ${askMs}) }, ${goMs}))</script>`
      )
    } else if (pathname === "/head-frame-app") {
      answer(
        `<script>document.head.prepend(Object.assign(document.createElement("iframe"), { hidden: true })); addEventListener("load", () => setTimeout(() => document.body.insertAdjacentHTML("afterbegin", ${
          JSON.stringify(`${sideBox}${article}`)
        }), ${goMs}))</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/check-then-blank-app") {
      answer("<h1>Checking</h1><script>setTimeout(() => location.replace('/blank-app'), 3000)</script>", "", 403)
    } else if (pathname === "/blank-then-shell") {
      answer(
        `<script>addEventListener("load", () => setTimeout(() => location.replace("/shell-app"), ${goMs}))</script>`
      )
    } else if (pathname === "/shell-app") {
      answer(
        `${sideBox}<main id="main"></main><img src="/slow-picture" alt=""><script>addEventListener("load", () => { ${
          appScript("/shell-data")
        } })</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/checks-then-reloads" && times === 1) {
      answer(
        `${siteMenu}<h1>Harbours of the North</h1><p>${
          paragraph.repeat(8)
        }</p><script>fetch("/never"); addEventListener("load", () => setTimeout(() => location.reload(), ${reloadMs}))</script>`,
        "<title>Harbours of the North</title>",
        498
      )
    } else if (pathname === "/checks-then-reloads") {
      answer(
        `${sideBox}<main id="main"></main><img src="/reload-picture" alt=""><script>addEventListener("load", () => { ${
          appScript("/data")
        } })</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/checks-then-chains") {
      answer(
        `${siteMenu}<h1>Harbours of the North</h1><p>${
          paragraph.repeat(8)
        }</p><script>fetch("/never"); addEventListener("load", () => setTimeout(() => location.replace("/chain-middle"), ${reloadMs}))</script>`,
        "<title>Harbours of the North</title>",
        498
      )
    } else if (pathname === "/chain-middle") {
      answer(
        `${sideBox}<main id="main"></main><img src="/never" alt=""><script>setTimeout(() => location.replace("/chain-end"), ${chainLeavesMs})</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/chain-end") {
      answer(
        `${sideBox}<main id="main"></main><img src="/chain-picture" alt=""><script>addEventListener("load", () => { ${
          appScript("/data")
        } })</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/chain-picture") {
      setTimeout(() => response.writeHead(404).end(), chainPictureMs)
    } else if (pathname === "/reload-picture") {
      setTimeout(() => response.writeHead(404).end(), reloadPictureMs)
    } else if (pathname === "/slow-picture") {
      setTimeout(() => response.writeHead(404).end(), pictureMs)
    } else if (pathname === "/limited-then-blank-shell") {
      answer(
        `<h1>Too many requests</h1><script>addEventListener("load", () => setTimeout(() => location.replace("/blank-shell"), ${limitedLeavesMs}))</script>`,
        "",
        429
      )
    } else if (pathname === "/blank-shell") {
      answer(
        `<img src="/later-picture" alt=""><script>setTimeout(() => { document.body.insertAdjacentHTML("afterbegin", ${
          JSON.stringify(`${sideBox}<main id="main"></main>`)
        }); document.title = "Loading" }, ${blankShellFrameMs}); addEventListener("load", () => { ${
          appScript("/shell-data")
        } })</script>`
      )
    } else if (pathname === "/limited-then-clearing-shell") {
      answer(
        `<h1>Too many requests</h1><script>addEventListener("load", () => setTimeout(() => location.replace("/clearing-shell"), ${limitedLeavesMs}))</script>`,
        "",
        429
      )
    } else if (pathname === "/clearing-shell") {
      answer(
        `<img src="/later-picture" alt=""><script>setTimeout(() => { document.body.insertAdjacentHTML("afterbegin", ${
          JSON.stringify(`${sideBox}<main id="main"></main>`)
        }); document.title = "Loading" }, ${blankShellFrameMs}); addEventListener("load", () => { document.body.innerHTML = ${
          JSON.stringify(`<main id="main"></main>`)
        }; document.title = ""; ${appScript("/clearing-data")} })</script>`
      )
    } else if (pathname === "/later-picture") {
      setTimeout(() => response.writeHead(404).end(), blankShellPictureMs)
    } else if (pathname === "/fills-then-refused") {
      answer(
        `<script>${
          frameLater(`fetch("/never"); setTimeout(() => location.replace("/refused-then-clears"), ${refuseMs})`)
        }</script>`
      )
    } else if (pathname === "/refused-then-clears") {
      answer(
        `<h1>Access denied</h1><script>addEventListener("load", () => setTimeout(() => location.replace("/static"), ${refusalClearsMs}))</script>`,
        "",
        403
      )
    } else if (pathname === "/static") {
      answer(`${sideBox}${article}`, "<title>Rivers of Europe</title>")
    } else if (pathname === "/held") {
      answer(`${sideBox}${article}<script>fetch("/never")</script>`, "<title>Rivers of Europe</title>")
    } else if (pathname === "/goes-to-app") {
      answer(
        `<article><h1>Harbours of the North</h1><p>${
          paragraph.repeat(8)
        }</p></article><script>fetch("/never"); addEventListener("load", () => setTimeout(() => location.replace("/app-soon"), ${goMs}))</script>`,
        "<title>Harbours of the North</title>"
      )
    } else if (pathname === "/check-then-held") {
      answer(
        "<h1>Checking</h1><script>setTimeout(() => location.replace('/held'), 3000)</script>",
        "",
        403
      )
    } else if (pathname === "/check-clears-in-place") {
      // As a check that never passes looks while it waits, until it clears.
      answer(
        `<div id="check" style="display: none"><div></div></div><p>Powered and protected by <a href="/privacy">Example Shield</a></p><script>addEventListener("load", () => setTimeout(() => { document.body.innerHTML = ${
          JSON.stringify(`${sideBox}<main id="main"></main>`)
        }; document.title = "Loading"; ${appScript("/after-check-data")} }, ${clearsMs}))</script>`
      )
    } else if (pathname === "/silent-body") {
      // A request the page sends and never reads the answer of, which the site begins and then holds open.
      answer(
        `${sideBox}${article}<script>addEventListener("load", () => fetch("/silent"))</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/silent") {
      setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).write("x".repeat(512)), silentAfterMs)
    } else if (pathname === "/silent-bodies") {
      // Three requests the page sends and never reads the answers of, which the site begins and then holds open.
      answer(
        `${sideBox}${article}<script>addEventListener("load", () => { for (let i = 0; i < 3; i++) fetch("/silent") })</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/silent-app") {
      // `/silent-bodies`, as an app that draws its main content from data it asks for at its load.
      answer(
        `${sideBox}<main id="main"></main><script>addEventListener("load", () => { for (let i = 0; i < 3; i++) fetch("/silent"); ${
          appScript("/silent-data")
        } })</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/hung-beacon") {
      // A report of the page's own that the site never answers.
      answer(
        `${sideBox}${article}<script>addEventListener("load", () => navigator.sendBeacon("/never", "seen"))</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/post-elsewhere" || pathname === "/post-own-site") {
      // A report to an analytics service: of another Site, or of the page's own.
      const to = pathname === "/post-elsewhere" ? `${otherSite} + "/never"` : `"/never"`
      answer(
        `${sideBox}${article}<script>addEventListener("load", () => fetch(${to}, { method: "POST", body: "seen" }))</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/posts-elsewhere") {
      // Reports to three analytics services of another Site, none of which ever answers.
      answer(
        `${sideBox}${article}<script>addEventListener("load", () => { for (let i = 0; i < 3; i++) fetch(${otherSite} + "/never", { method: "POST", body: "seen" }) })</script>`,
        "<title>Rivers of Europe</title>"
      )
    } else if (pathname === "/elsewhere-app" || pathname === "/elsewhere-late-app") {
      // As an app that asks an API of another Site for its data by POST.
      const api = pathname === "/elsewhere-app" ? "/elsewhere-data" : "/elsewhere-late-data"
      answer(
        `${sideBox}<main id="main"></main><script>addEventListener("load", () => fetch(${otherSite} + "${api}", { method: "POST", body: "{}" }).then((answered) => answered.text()).then((posts) => { document.title = "Rivers of Europe"; document.getElementById("main").innerHTML = "<article><h1>Rivers of Europe</h1>" + posts + "</article>" }))</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/elsewhere-data" || pathname === "/elsewhere-late-data") {
      // Its answer begins when the schedule says, and its body comes in parts.
      const [begins, ...parts] = pathname === "/elsewhere-data" ? elsewhereDataMs : elsewhereLateDataMs
      const third = Math.ceil(posts.length / parts.length)
      setTimeout(
        () =>
          response.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" }).flushHeaders(),
        begins
      )
      parts.forEach((at, index) =>
        setTimeout(() => {
          const part = posts.slice(index * third, (index + 1) * third)
          if (index === parts.length - 1) response.end(part)
          else response.write(part)
        }, at)
      )
    } else if (pathname === "/post-app") {
      // As an app that asks its site's API for its data by POST.
      answer(
        `${sideBox}<main id="main"></main><script>addEventListener("load", () => fetch("/post-data/posts", { method: "POST", body: "{}" }).then((answered) => answered.text()).then((posts) => { document.title = "Rivers of Europe"; document.getElementById("main").innerHTML = "<article><h1>Rivers of Europe</h1>" + posts + "</article>" }))</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/chain-app") {
      // Each request for the app's data is sent once the one before it has ended, the first answered slowly.
      answer(
        `${sideBox}<main id="main"></main><script>addEventListener("load", () => fetch("/chain/0").then(() => fetch("/chain/1")).then(() => fetch("/chain/2")).then((answered) => answered.text()).then((posts) => { document.title = "Rivers of Europe"; document.getElementById("main").innerHTML = "<article><h1>Rivers of Europe</h1>" + posts + "</article>" }))</script>`,
        "<title>Loading</title>"
      )
    } else if (/^\/chain\/[0-2]$/.test(pathname)) {
      const link = Number(pathname.slice("/chain/".length))
      setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).end(posts), chainMs[link])
    } else if (pathname === "/feed-then-leaves") {
      answer(
        `${sideBox}<main id="main"></main><script>${
          appScript("/leave-feed-data", `location.replace("/drawn-on-load")`)
        }</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/feed-then-leaves-late") {
      answer(
        `${sideBox}<main id="main"></main><script>${
          appScript("/leave-feed-data", `location.replace("/arrives-late")`)
        }</script>`,
        "<title>Loading</title>"
      )
    } else if (pathname === "/drawn-on-load") {
      // Shows its frame at once and draws its content at its load, which its picture holds.
      setTimeout(
        () =>
          answer(
            `${sideBox}<main id="main"></main><img src="/quick-picture" alt=""><script>addEventListener("load", () => { document.title = "Harbours of the North"; document.getElementById("main").innerHTML = ${
              JSON.stringify(`<article><h1>Harbours of the North</h1><p>${paragraph.repeat(8)}</p></article>`)
            } })</script>`,
            "<title>Loading</title>"
          ),
        drawnOnLoadMs
      )
    } else if (pathname === "/quick-picture") {
      setTimeout(() => response.writeHead(404).end(), drawnOnLoadMs)
    } else if (pathname === "/late-feed") {
      answer(`${sideBox}<main id="main"></main><script>${appScript("/feed-data")}</script>`, "<title>Loading</title>")
    } else if (pathname === "/never") {
      // Never answered: the request stays open until the test's site closes.
    } else response.writeHead(404).end()
  })
  return `http://127.0.0.1:${yield* listen(server, connections)}`
})

/**
 * A Fetch of `url` with the request's defaults and `fields`, with how long
 * it took, the idle waits it logged and the Retry Rules' waits that ended.
 */
const fetchTimed = (url: string, fields: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const idleWaits: Array<Readonly<Record<string, unknown>>> = []
    const ruleWaits: Array<Readonly<Record<string, unknown>>> = []
    const logger = Logger.make((options) => {
      const message = String(options.message)
      if (message === idleMessage) {
        idleWaits.push({ ...options.fiber.getRef(References.CurrentLogAnnotations) })
      } else if (message === "The Retry Rules' wait ended") {
        ruleWaits.push({ ...options.fiber.getRef(References.CurrentLogAnnotations) })
      }
    })
    const took = yield* Stopwatch.start
    const result = yield* fetcher.fetch(yield* request({ url, formats: ["markdown", "metadata"], ...fields })).pipe(
      Effect.provide(Logger.layer([logger]))
    )
    return { result, tookMs: yield* took, idleWaits, ruleWaits }
  })

/**
 * Fetches `path`, a refusal that goes on once quiet to an app drawn in place before its load, and checks that
 * the app is read whole, its data drawn. The attempt's first read lands on the app, blank, only when the app
 * begins after the navigation has settled on the refusal and before that read, which no run can choose. Then
 * the wait for its content reads its frame before it has loaded, in the same document, the case these are
 * for. Otherwise the read finds the refusal, and the Retry Rules' wait on it gives the app its time to settle,
 * which reads it whole as well; or the navigation follows the app, should it begin before the navigation
 * settles, and no wait of the rules runs. The unit tests of `settlesFirst` and `blanksOnSettling` hold the
 * case every run.
 */
const readsDrawnShell = (path: string) =>
  Effect.gen(function*() {
    const origin = yield* makeAppSite
    const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(`${origin}${path}`, {
      timeoutMs: 60_000 * timeScale
    })
    const waits = JSON.stringify(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]))
    assert.oneOf(waits, [
      JSON.stringify([]),
      JSON.stringify([["empty", "cleared"]]),
      JSON.stringify([["blocked", "cleared"]])
    ])
    assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1], waits)
    assert.strictEqual(data.metadata?.title, "Rivers of Europe", waits)
    assert.include(data.markdown ?? "", "old stone bridges. The river runs")
    // Read once its network was idle: after a wait of the rules, by a wait on it that ended idle.
    if (ruleWaits.length > 0) assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], waits)
  })

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and an app's site",
    (it) => {
      it.effect(
        "reads a page an app draws from data it asks for after its load once that data has come",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/app`)
            assert.deepStrictEqual([meta.verdict, meta.mode, meta.attempts], ["ok", "headless", 1])
            assert.include(data.markdown ?? "", "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true])
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect("reads a page drawn in its own document without waiting on it", () =>
        Effect.gen(function*() {
          const origin = yield* makeAppSite
          const { idleWaits, result: { data, meta }, tookMs } = yield* fetchTimed(`${origin}/static`)
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.include(data.markdown ?? "", "Rivers of Europe")
          // Its network is idle as soon as it is quiet, so nothing waits on it.
          assert.deepStrictEqual(idleWaits, [])
          assert.isBelow(tookMs, 5_000 * timeScale)
        }), { timeout: 60_000 * timeScale })

      it.effect(
        "waits on a page whose request stays open no longer than the idle wait's bound",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/held`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "Rivers of Europe")
            // A GET with no answer keeps it until its 5 s, the cap, which the log names.
            assert.deepStrictEqual(idleWaits.map(({ endedBy, idle }) => [idle, endedBy]), [[false, "cap"]])
            assert.isBelow(Number(idleWaits[0]?.["waitedMs"]), Fetcher.idleWaitMs + 1_000 * timeScale)
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits in turn on the network of an app the page goes on to while its own network is waited on",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/goes-to-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // The first page's wait ends as it goes on, and the app's once its data has come.
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [false, true])
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits on the network of an app a check puts in its place, though the check's network went idle before",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(
              `${origin}/check-clears-in-place`,
              // An action of the rules can follow the wait, so it lasts `checkWaitMs`, not until the deadline.
              { retryRules: { waitMs: checkWaitMs }, timeoutMs: 60_000 * timeScale }
            )
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [[
              "challenge",
              "cleared"
            ]])
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true])
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "teaches the Site's Playbook how long a check took to clear without the wait on the network of the page it led to",
        () =>
          Effect.gen(function*() {
            const playbooks = yield* Playbooks
            const local = Site.Site.make("127.0.0.1")
            yield* playbooks.reset(local)
            const origin = yield* makeAppSite
            const { idleWaits, result: { meta }, ruleWaits } = yield* fetchTimed(`${origin}/check-then-held`, {
              retryRules: { maxAttempts: 1 }
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            const check = Number(ruleWaits[0]?.["waitedMs"])
            // The page the check led to keeps a request open, and is waited on as long as the idle wait's bound.
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [false])
            assert.isAtLeast(Number(idleWaits[0]?.["waitedMs"]), Fetcher.idleWaitMs - 1_000)
            const { checks } = yield* playbooks.show(local)
            assert.strictEqual(checks?.cleared, 1)
            // Timed to the page that replaced the check, as first judged: the check's wait and a little more, never
            // the wait on that page's network.
            assert.isBelow(checks?.longestMs ?? Infinity, check + 1_000 * timeScale)
            yield* playbooks.reset(local)
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "leaves an empty page to the Retry Rules, though it keeps a request open, with no wait on its network",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/blank-held`, {
              retryRules: { empty: ["new-session"] }
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 2])
            assert.include(data.markdown ?? "", "Rivers of Europe")
            // Neither the blank page, which the rules' new Session followed at once, nor the page after it, idle as
            // soon as it is quiet, was waited on.
            assert.deepStrictEqual(idleWaits, [])
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "settles a page the idle wait goes on to for a bounded time of its own, leaving the rest to the Retry Rules",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const timeoutMs = 30_000 * timeScale
            const { idleWaits, result: { data, meta }, tookMs } = yield* fetchTimed(`${origin}/goes-to-blank`, {
              retryRules: { empty: ["new-session"] },
              timeoutMs
            })
            // The blank page, which never loads, was settled for 5 s of its own from its first read, then read by
            // its read's own deadline and judged empty, and the rules' new Session then got the page.
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 2])
            assert.include(data.markdown ?? "", "Rivers of Europe")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [false])
            assert.isBelow(tookMs, timeoutMs / 2)
          }),
        { timeout: 90_000 * timeScale }
      )

      it.effect(
        "reads the page an app goes on to once its data has come, though that page's answer comes late",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            // Its check's network went idle before it cleared, so the requests the app the check puts in its place
            // makes are counted by the driver; once the last has ended, the app starts a navigation whose answer
            // takes `arrivesMs`, and the page it is leaving is never read as idle meanwhile.
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(
              `${origin}/check-clears-then-leaves`,
              { retryRules: { waitMs: checkWaitMs }, timeoutMs: 60_000 * timeScale }
            )
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [[
              "challenge",
              "cleared"
            ]])
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Harbours of the North")
            assert.include(data.markdown ?? "", "Harbours of the North")
            // The wait on the app's page ended without its reading as idle.
            assert.strictEqual(idleWaits[0]?.["idle"], false)
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "waits on the network of an app first read blank once the Retry Rules' wait for its content has read its frame",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/blank-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true])
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for the data an app first read blank asks for just after the Retry Rules' wait for its content has read its frame, its network idle then",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(`${origin}/blank-app-asks-late`)
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "cleared"]])
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "holds a page first read blank that opens a body gone silent just after it is drawn no longer than the idle wait's bounds allow",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(`${origin}/blank-silent-late`)
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "cleared"]])
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Its answer begins a second after it is sent, goes silent, and stops counting a second later.
            assert.deepStrictEqual(
              idleWaits.map(({ endedBy, idle }) => [idle, endedBy]),
              [[true, "idle"]],
              JSON.stringify(idleWaits)
            )
            assert.isBelow(Number(idleWaits[0]?.["waitedMs"]), Fetcher.idleWaitMs - 1_000, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for the content of a blank app whose script put a frame into its head before its title, which the page's HTML, parsed again, puts in its body",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { result: { data, meta }, ruleWaits } = yield* fetchTimed(`${origin}/head-frame-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Its title is no text it draws, so the page first read as empty, and the wait for its content read the
            // article.
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "cleared"]])
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits on the network of a blank app a check leads to once the Retry Rules' wait for its content has read its frame",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(
              `${origin}/check-then-blank-app`,
              { timeoutMs: 60_000 * timeScale }
            )
            // The wait on the check, then the wait for the blank app's content, which ends on its frame.
            assert.deepStrictEqual(ruleWaits.map(({ outcome }) => outcome), ["cleared", "cleared"])
            assert.strictEqual(ruleWaits[1]?.["verdict"], "empty")
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true])
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "settles and waits on the network of an app a blank page goes on to while the Retry Rules wait for its content, though they read its frame before it loaded",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(`${origin}/blank-then-shell`, {
              timeoutMs: 60_000 * timeScale
            })
            // The wait for content ends on the app's frame, read while its picture held its load.
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "cleared"]])
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true])
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "settles and waits on the network of an app a refusal goes on to once quiet, though the Retry Rules' wait for its content read its frame before it loaded",
        () => readsDrawnShell("/limited-then-blank-shell"),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "waits on the network of an app a refusal goes on to once quiet, read with its frame before its load, that clears its frame at its load to ask for its data",
        () => readsDrawnShell("/limited-then-clearing-shell"),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "gives a refusal an app goes on to while its network is waited on the Retry Rules' wait on it, after their wait for its content",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, ruleWaits } = yield* fetchTimed(
              `${origin}/fills-then-refused`,
              { retryRules: { blocked: ["wait"] }, timeoutMs: 60_000 * timeScale }
            )
            assert.deepStrictEqual(ruleWaits.map(({ outcome, verdict }) => [verdict, outcome]), [
              ["empty", "cleared"],
              ["blocked", "cleared"]
            ])
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            // The wait on the frame's network ended as it went on to the refusal.
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [false])
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "reads a page that holds a body gone silent once that body has been silent a second, well before the idle wait's bound",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/silent-body`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Its answer begins a second after the load, goes silent, and stops counting a second later.
            assert.deepStrictEqual(
              idleWaits.map(({ endedBy, idle }) => [idle, endedBy]),
              [[true, "idle"]],
              JSON.stringify(idleWaits)
            )
            assert.isBelow(Number(idleWaits[0]?.["waitedMs"]), Fetcher.idleWaitMs - 1_500, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "reads a page that holds three bodies gone silent, which Chrome never calls almost idle, once they have stopped counting",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, tookMs } = yield* fetchTimed(`${origin}/silent-bodies`, {
              timeoutMs: silentTimeoutMs
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Their answers begin a second after the load and go silent; they stop counting a second later, and the
            // navigation settles half a second after that, well before the page's deadline.
            assert.isBelow(tookMs, silentTimeoutMs / 3, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "reads an app that holds three bodies gone silent once the data it asks for at its load has come, and what it draws from it",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, tookMs } = yield* fetchTimed(`${origin}/silent-app`, {
              timeoutMs: silentTimeoutMs
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            // The request for its data counts until it is answered, past the moment the silent bodies stop counting.
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.isBelow(tookMs, silentTimeoutMs / 3, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "reads a page whose beacon the site never answers once that beacon has been open two seconds",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/hung-beacon`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Sent at the load, the beacon stops counting two seconds later, and the network is idle half a second
            // after.
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
            assert.isBelow(Number(idleWaits[0]?.["waitedMs"]), 2_500, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "reads a page whose POST to another Site is never answered once that POST has been open two seconds",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/post-elsewhere`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Sent at the load, the POST stops counting two seconds later, and the network is idle half a second
            // after, well before the wait's 5 s.
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
            assert.isBelow(Number(idleWaits[0]?.["waitedMs"]), 2_500, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "reads a page that holds three POSTs to another Site never answered, which Chrome never calls almost idle, once they have stopped counting",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta }, tookMs } = yield* fetchTimed(`${origin}/posts-elsewhere`, {
              timeoutMs: silentTimeoutMs
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            // Sent at the load, they stop counting two seconds later, and the navigation settles half a second after
            // that, well before the page's deadline.
            assert.isBelow(tookMs, silentTimeoutMs / 3, JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits on a page whose POST to its own Site is never answered until the idle wait's bound, as its site's API can answer late",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/post-own-site`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(
              idleWaits.map(({ endedBy, idle }) => [idle, endedBy]),
              [[false, "cap"]],
              JSON.stringify(idleWaits)
            )
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for the data a POST to another Site brings, its answer begun within two seconds, and reads what the app draws from it",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/elsewhere-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for the data a POST to another Site brings once its answer begins after two seconds, and reads what the app draws from it",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/elsewhere-late-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            // Its answer begins at 2.2 s, before the half second of quiet after the POST stopped counting ends, and
            // counts it again until its body has come.
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for the answer to an app's POST for its data, past the two seconds a beacon is given, and reads what it draws",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/post-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for an app's chain of requests for its data behind a slow first one, and reads what it draws from them",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/chain-app`)
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe")
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits past a quarter of the page's time left for an app's data still under way, and reads what it draws from it",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/late-feed`, {
              timeoutMs: feedTimeoutMs
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ idle }) => idle), [true], JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "reads the page an app goes on to once its late data has come once that page has loaded and drawn its content",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/feed-then-leaves`, {
              timeoutMs: feedTimeoutMs
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            // The page it went on to is read once it has loaded and drawn its content.
            assert.strictEqual(data.metadata?.title, "Harbours of the North", JSON.stringify(idleWaits))
            assert.include(data.markdown ?? "", "Harbours of the North")
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "gives a page that loads its own address again during the wait on its network a wait of its own",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            // The check page's wait ends as it loads its address again; the app that answers then loads only after
            // the end that wait had, and asks for its data once it has.
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/checks-then-reloads`, {
              timeoutMs: 30_000 * timeScale
            })
            const waits = JSON.stringify(idleWaits)
            assert.deepStrictEqual([meta.verdict, meta.attempts, meta.status], ["ok", 1, 200], waits)
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", waits)
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ endedBy }) => endedBy), ["navigation", "idle"], waits)
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "gives a page a document the idle wait went on to goes on to while it loads a wait of its own too",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            // The check page's wait ends as it goes on to the app's first page, which goes on to the next before it
            // has loaded, late in its own time to settle; that page loads only after the end that time had.
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/checks-then-chains`, {
              timeoutMs: 30_000 * timeScale
            })
            const waits = JSON.stringify(idleWaits)
            assert.deepStrictEqual([meta.verdict, meta.attempts, meta.status], ["ok", 1, 200], waits)
            assert.strictEqual(data.metadata?.title, "Rivers of Europe", waits)
            assert.include(data.markdown ?? "", "old stone bridges. The river runs")
            assert.deepStrictEqual(idleWaits.map(({ endedBy }) => endedBy), ["navigation", "idle"], waits)
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect(
        "waits for the page an app goes on to once its late data has come, though that page's answer comes late",
        () =>
          Effect.gen(function*() {
            const origin = yield* makeAppSite
            const { idleWaits, result: { data, meta } } = yield* fetchTimed(`${origin}/feed-then-leaves-late`, {
              timeoutMs: feedTimeoutMs
            })
            assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
            // The navigation, under way past the first bound, keeps the wait until it commits.
            assert.strictEqual(data.metadata?.title, "Harbours of the North", JSON.stringify(idleWaits))
            assert.strictEqual(idleWaits[0]?.["endedBy"], "navigation", JSON.stringify(idleWaits))
          }),
        { timeout: 60_000 * timeScale }
      )
    }
  )
})
