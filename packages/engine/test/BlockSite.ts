// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import type { BlockVerdict, Verdict } from "xrio-contract"
import { listen } from "./Servers.ts"

/**
 * How a Fetch of a fixture page should end: a result with its status and a
 * Verdict that is no block, or the error Blocked.
 */
type Expected =
  | { readonly _tag: "Result"; readonly status: number; readonly verdict: Exclude<Verdict, BlockVerdict> }
  | { readonly _tag: "Blocked"; readonly verdict: BlockVerdict }

/** One page of the block site. */
export interface BlockPage {
  readonly path: string
  /** What the page is, as a reader of a failed test needs to know. */
  readonly about: string
  readonly expected: Expected
  /** Answers a request for the page, given the request's cookies, and says with which status. */
  readonly answer: (response: ServerResponse, cookie: string) => number
}

/** A page of the fixtures, with `head` in its head. */
export const page = (body: string, head = "") => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`

const rivers = `<article><h1>Rivers of Europe</h1>${
  "<p>The river runs from the mountains to the sea, past farms, towns and old stone bridges.</p>".repeat(20)
}</article>`

const article = page(rivers, "<title>Rivers</title>")

/**
 * A site's menu, which leads on into the site, as a site's own page does and
 * a page served in its place rarely does.
 */
const siteMenu = `<nav>${
  ["Home", "News", "Shop", "Help", "Account", "Stores", "Careers", "Press", "Privacy", "Terms", "Contact", "Sitemap"]
    .map((name) => `<a href="/${name.toLowerCase()}">${name}</a>`).join("")
}</nav>`

// A refusal that explains itself at length, past what a thin page holds, and
// leads nowhere in the site but its home page.
const refusalExplanation = "<p>We could not show you the page you asked for. Our systems look at every request " +
  "to keep the shop running for everyone, and yours did not pass. That can happen when a network sends many " +
  "requests at once, when a browser's settings change what it sends, or when an extension adds to a request. " +
  "Nothing about you is kept. If you were in the middle of an order, it stays in your basket for a day. " +
  "Please wait a little and come back later. If the page still does not open, our help desk can look into it " +
  "with the number below, which names this request and nothing else.</p>" +
  "<p>Request number 8f2c41a9</p><p><a href=\"/\">Go to the home page</a></p>"

/**
 * A refusal served in place of a site's page that says the site took its
 * visitor for a bot, and explains why past what a thin page holds, with no
 * link. Written for these tests, in words of their own.
 */
export const botSuspicionPage = page(
  "<h1>The shop is closed to you for now</h1><p>Our systems think you are a bot.</p>" +
    "<p>We look at how each visit to the shop arrives and how quickly it asks for pages. Yours looked " +
    "like the work of a program rather than of a person at a keyboard. Many people share one network " +
    "address at work, at school or on a phone, so a visit can be taken for something it is not. Nothing " +
    "about you has been kept, and no order you placed has changed. Come back in an hour, from the same " +
    "device, and the shop will most likely open as it always does. If it still does not, write down the " +
    "time of your visit and tell us about it.</p>",
  "<title>Closed for now</title>"
)

/**
 * A site's own long page with few links, whose only words that it took its
 * visitor for a bot are in what a browser never draws: a drawing's
 * description and a frame's fallback. Written for these tests.
 */
export const undrawnBotPhrasePage = page(
  "<h1>Opening hours</h1><svg role=\"img\" width=\"24\" height=\"24\"><desc>Our systems think you are a bot." +
    "</desc><circle cx=\"12\" cy=\"12\" r=\"10\"></circle></svg><p>The shop opens at nine every morning and " +
    "closes at six, but for Sundays, when it opens at ten and closes at four. On the days before a holiday it " +
    "stays open an hour later, and on the holiday itself it is closed. Orders placed while it is closed are " +
    "packed the next morning and leave the same day. If you come to collect one, bring the message we sent you, " +
    "on paper or on your phone, and the name the order was placed in. Parking is free for the first hour, at " +
    "the back of the building.</p><iframe src=\"/map\">We think you are a bot.</iframe>" +
    "<p><a href=\"/contact\">Write to us</a></p>",
  "<title>Opening hours</title>"
)

/**
 * A check served in place of a site's page, as it shows while it waits:
 * an empty hidden element where such a check puts its content, and words
 * that say only that a service powers and protects it, with one link, to
 * the service's privacy page. It never passes.
 */
export const protectedCheckPage = page(
  "<div id=\"check\" style=\"display: none\"><div></div></div>" +
    "<p>Powered and protected by <a href=\"/privacy\">Example Shield</a></p>"
)

/**
 * A check served with 200 in place of a site's page, in the site's own words,
 * that asks its visitor to press and hold a button: thin, with no link, and
 * an element named for a CAPTCHA where the button goes, which its script
 * would fill and which nothing fills here. Written for these tests, in words
 * of their own.
 */
export const pressAndHoldPage = page(
  "<h1>Shoppers only, please</h1><p>We serve people, not robots. Please press and hold " +
    "the button below so we know you are here, and the shop will open.</p><div id=\"hold-captcha\"></div>",
  "<title>One moment</title>"
)

/**
 * A check served with 200 in place of a site's page that says, in Russian,
 * that it checks its visitor is not a robot: "Проверяем, что вы не робот", in
 * its title and its heading. It is a measured check's markup with its
 * scripts, styles and drawings left out: a button to start the check, a
 * button to close it and a message for when it fails, both hidden until its
 * script needs them, one link, to its terms, and a trace number. Thin, and
 * leading nowhere; it names no CAPTCHA, and its address names no check.
 */
export const notARobotCheckPage = page(
  "<div class=\"modal\"><h2 class=\"title\">Проверяем,<br>что вы не робот</h2>" +
    "<button class=\"start\" type=\"button\">Продолжить</button>" +
    "<button class=\"close-button hidden\" type=\"button\">Закрыть</button>" +
    "<p class=\"error hidden\">Что-то пошло не так. Повторите попытку позже.</p>" +
    "<p class=\"backlink hidden\"><a class=\"backlink-url\"></a></p>" +
    "<p class=\"legal\"><a class=\"legal-link\" href=\"/check/terms.html\">Условия использования</a></p>" +
    "<p class=\"trace-id\">a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5</p></div>",
  "<meta charset=\"UTF-8\"><title>Проверяем, что вы не робот</title>"
)

/**
 * A site's own help page, as thin as such a check and leading almost nowhere,
 * served with 200, that asks its reader to press and hold a device's button,
 * and names no human, robot or bot. Written for these tests.
 */
export const deviceHelpPage = page(
  "<h1>The speaker does not answer</h1><p>Press and hold the power button for ten seconds to restart it. " +
    "If the light stays off, charge it for an hour and try again.</p><p><a href=\"/help\">More help</a></p>",
  "<title>Restart your speaker</title>"
)

/**
 * The same for a robot: a site's own thin help page, served with 200, that
 * asks its reader to press and hold a robot vacuum's button, and so names a
 * robot, without denying one. Written for these tests.
 */
export const robotHelpPage = page(
  "<h1>The robot vacuum does not start</h1><p>Press and hold the power button on top of the robot for three " +
    "seconds, until its light turns blue. If it stays off, put it back on its dock for an hour.</p>" +
    "<p><a href=\"/help\">More help</a></p>",
  "<title>Restart your robot vacuum</title>"
)

/**
 * The same for a keyboard: a site's own thin help page, served with 200, that
 * asks its reader to press and hold a key and names "Human Interface Devices",
 * the bare word, not "a human". Written for these tests.
 */
export const keyboardHelpPage = page(
  "<h1>Pair your keyboard</h1><p>Press and hold the Connect key for three seconds, until its light blinks. " +
    "If the computer does not list it, look under Human Interface Devices.</p>" +
    "<p><a href=\"/help\">More help</a></p>",
  "<title>Pair your keyboard</title>"
)

// A long notice about cookies, with one link, as a site shows beside its own pages and beside one served in their
// place.
const cookieSettings = "<div class=\"cookie-settings\"><h2>Your choices</h2><p>The shop keeps a few small files on " +
  "this device. One remembers what is in your basket, one keeps you signed in between pages, and one tells us how " +
  "many people looked at each page last week. We never sell what they hold, and we keep none of it for more than a " +
  "year. Tick the boxes below to say which of them the shop may keep, and press the button to keep your choice. You " +
  "can come back and change it at any time from the link at the foot of every page.</p><h3>The basket</h3><p>" +
  "Without it, the shop forgets what you chose as soon as you leave the page.</p><h3>Counting visits</h3><p>It " +
  "tells us which pages people read, and nothing about who they are.</p><a href=\"/choices\">More about your " +
  "choices</a><button>Keep my choice</button></div>"

/**
 * A refusal served with 200 that states only its status, beside a long notice
 * of the site's own about cookies, past what a thin page holds, with one link.
 * Written for these tests.
 */
export const refusalStatusPage = page("<main><p>STATUS: 403</p></main>" + cookieSettings)

/**
 * A site's own reference page that lists HTTP statuses, each its own term,
 * 403 among them, with few links. Written for these tests.
 */
export const statusReferencePage = page(
  "<h1>HTTP statuses</h1><p>Every answer a server gives starts with a status, a number that says how the " +
    "request went. The first digit names the class: success, a redirect, a mistake in the request, or a failure " +
    "of the server.</p><dl>" +
    [
      ["200 OK", "The request succeeded, and the answer holds what was asked for."],
      ["301 Moved Permanently", "The page has a new address, which the answer gives."],
      ["403 Forbidden", "The server understood the request and refuses to answer it."],
      ["404 Not Found", "The server has nothing at this address."],
      ["500 Internal Server Error", "The server failed while answering."]
    ].map(([status, meaning]) => `<dt>${status}</dt><dd>${meaning}</dd>`).join("") +
    "</dl><p>A browser shows most of these only when something goes wrong. See " +
    "<a href=\"/redirects\">redirects</a> and <a href=\"/caching\">caching</a> for more.</p>",
  "<title>HTTP statuses</title>"
)

/**
 * A site's own article whose heading alone names 403, "403 Forbidden", with few links.
 * Written for these tests.
 */
export const forbiddenArticlePage = page(
  "<article><h1>403 Forbidden</h1><p>A server answers with this status when it understood the request and will not " +
    "answer it. Unlike a request that needs signing in, signing in again rarely helps: the server has decided " +
    "that this visitor may not have this page. It is often a setting on the server, such as a folder that " +
    "lists no files, or a rule that turns away some networks.</p><p>If you run the site, look at the server's " +
    "settings for the folder and at the rules in front of it. If you only visit it, the people who run it are " +
    "the ones who can say why. Waiting rarely changes the answer, though a rule that turned away your network " +
    "may lift after a while.</p><p><a href=\"/articles\">More articles</a></p></article>",
  "<title>Forbidden, explained</title>"
)

// A shop's footer, which says what the shop is, as a site's own pages do at their foot.
const shopFooter = "<footer><p>The shop sells clothes, shoes and bags for every season, from small makers and " +
  "large ones, and sends them anywhere in the country within three days. Returns are free for a month, by post " +
  "or in any of our stores, and our help desk answers every day from eight in the morning until ten at night. " +
  "Members save on every order and hear first about new collections.</p></footer>"

/**
 * A refusal a site serves with its menus and footer drawn around it, past
 * thin and leading everywhere in the site, whose title says access was
 * denied. Written for these tests.
 */
export const titledRefusalPage = page(
  `${siteMenu}<main><h1>You may not see this page</h1><p>If you think this is a mistake, update your browser ` +
    `and load the page again. Reference: 7.3f9e21.1795</p></main>${siteMenu}${shopFooter}`,
  "<title>Access Denied - The Shop</title>"
)

/**
 * The refusal above with a newsletter's sign-up form in its footer, whose
 * CAPTCHA the form holds. Written for these tests.
 */
export const titledRefusalWithNewsletterPage = page(
  `${siteMenu}<main><h1>You may not see this page</h1><p>Reference: 7.3f9e21.1795</p></main>${siteMenu}` +
    `${shopFooter}<form class="newsletter" action="/newsletter"><input name="email"><div class="captcha-box">` +
    `</div><button>Sign up</button></form>`,
  "<title>Access Denied - The Shop</title>"
)

/**
 * A site's own report, held back with 202 while it is prepared, past thin
 * and leading everywhere in the site, whose title names automated traffic,
 * not a refusal. Written for these tests.
 */
export const trafficReportPage = page(
  `${siteMenu}<main><h1>Automated traffic, last week</h1><p>Your export of the automated traffic the shop saw ` +
    `last week is being prepared. This page fills in once it is ready.</p></main>${siteMenu}${shopFooter}`,
  "<title>Automated Traffic Report - The Shop</title>"
)

/**
 * The same refusal titled "Access is restricted". Written for these tests.
 */
export const restrictedRefusalPage = page(
  `${siteMenu}<main><h1>You may not see this page</h1><p>If you think this is a mistake, update your browser ` +
    `and load the page again. Reference: 7.3f9e21.1795</p></main>${siteMenu}${shopFooter}`,
  "<title>Access is restricted - The Shop</title>"
)

/**
 * A site's own report, held back with 202 while it is prepared, past thin
 * and leading everywhere in the site, whose subject is the requests it
 * forbade. Written for these tests.
 */
export const forbiddenReportPage = page(
  `${siteMenu}<main><h1>Forbidden requests, last week</h1><p>Your export of the requests the shop's rules ` +
    `turned away last week is being prepared. This page fills in once it is ready.</p></main>${siteMenu}` +
    shopFooter,
  "<title>Forbidden Requests Report - The Shop</title>"
)

/**
 * The same report, on the responses the shop refused with 403 Forbidden.
 * Written for these tests.
 */
export const forbiddenResponsesReportPage = page(
  `${siteMenu}<main><h1>Refused responses, last week</h1><p>Your export of the responses the shop's rules ` +
    `refused last week is being prepared. This page fills in once it is ready.</p></main>${siteMenu}` +
    shopFooter,
  "<title>403 Forbidden Responses Report - The Shop</title>"
)

/**
 * A report held back with 202 while it is prepared, among the site's menus,
 * past thin, titled `title`. Written for these tests.
 */
export const reportTitled = (title: string) =>
  page(
    `${siteMenu}<main><h1>Last week's export</h1><p>Your export of last week's events is being prepared. This ` +
      `page fills in once it is ready.</p></main>${siteMenu}${shopFooter}`,
    `<title>${title}</title>`
  )

/**
 * The refusal drawn among the site's menus, past thin, titled `title`.
 * Written for these tests.
 */
export const refusalTitled = (title: string) =>
  page(
    `${siteMenu}<main><h1>You may not see this page</h1><p>If you think this is a mistake, update your browser ` +
      `and load the page again. Reference: 7.3f9e21.1795</p></main>${siteMenu}${shopFooter}`,
    `<title>${title}</title>`
  )

/**
 * A page whose body is only a video's player, whose fallback offers the
 * file to download. Written for these tests.
 */
export const videoPage = page(
  "<video controls src=\"/clip.mp4\">Your browser cannot play this. <a href=\"/clip.mp4\">Download the clip</a>" +
    "</video>"
)

/**
 * A site's own page for members, past thin and leading everywhere in the
 * site, whose title names no refusal. Written for these tests.
 */
export const membersPage = page(
  `${siteMenu}<main><h1>Members' prices</h1><p>Sign in to see what members pay for each item this week.</p>` +
    `</main>${siteMenu}${shopFooter}`,
  "<title>Members - The Shop</title>"
)

// A shop's footer of many links, which leads on into the site, as a shop's own pages do at their foot.
const linksFooter = `<footer><ul>${
  Array.from({ length: 30 }, (_, index) => `<li><a href="/help/${index}">Help topic ${index}</a></li>`).join("")
}</ul></footer>`

/** A shop's page that shows `content` among its menus and its footer of links. Written for these tests. */
const shopPage = (title: string, content: string) =>
  page(`${siteMenu}<div id="content">${content}</div>${siteMenu}${linksFooter}`, `<title>${title}</title>`)

/**
 * A page a shop shows in place of the one asked for, among its menus and
 * footer, that asks its visitor to click a button to go on to it. Written for
 * these tests.
 */
export const continuePage = shopPage(
  "The Shop",
  `<div class="notice"><h4>To continue, please click the button below.</h4><form action="/item/123" method="get">` +
    `<input type="hidden" name="token" value="a1b2"><button type="submit">Continue shopping</button></form></div>`
)

/**
 * A shop's order history, with a search box in its header, that asks its
 * visitor to follow a link to go on. Written for these tests.
 */
export const linkOnlyNoticePage = page(
  `<header><form action="/search"><input name="q"><button>Search</button></form></header>${siteMenu}` +
    `<div id="content"><h4>To continue, please <a href="/orders/all">click here</a>.</h4></div>${siteMenu}${linksFooter}`,
  "<title>Your orders - The Shop</title>"
)

/** A shop's own short product page, whose description links on to read more. Written for these tests. */
export const shortProductPage = shopPage(
  "Linen tote - The Shop",
  `<h1>Linen tote</h1><p>A tote of washed linen, with two handles and a pocket inside.</p>` +
    `<p><a href="/item/123/story">Continue reading</a></p>`
)

/**
 * A step of a shop's checkout, whose order summary runs past a few hundred
 * characters, that asks its visitor to click a button to go on. Written for
 * these tests.
 */
export const checkoutStepPage = shopPage(
  "Checkout - The Shop",
  `<h1>Review your order</h1><p>Linen tote, washed linen, one, sent to 12 Harbor Road, Springfield 12345, by ` +
    `standard post, arriving between Monday and Wednesday next week. The order is paid by the card ending in ` +
    `4242, and its receipt goes to the address on your account once it ships.</p><p>Gift wrapping is free this ` +
    `month, and a note of up to 200 characters can go with it, written by hand at our workshop.</p>` +
    `<p>Click the button below to continue.</p><button>Continue</button>`
)

/**
 * A page whose body is only a frame as large as the page, whose fallback,
 * for a browser without frames, says the request failed. The frame's
 * document holds what the page shows. Written for these tests.
 */
export const frameOnlyPage = page(
  "<iframe src=\"/frame\" width=\"100%\" height=\"100%\">The request failed. Incident number 4412-0907</iframe>"
)

/**
 * A page whose body is only a frame as large as the page, whose fallback
 * says something went wrong. Written for these tests.
 */
export const frameOnlyErrorPage = page(
  "<iframe src=\"/report\" width=\"100%\" height=\"100%\">Something went wrong. Open the report in a new tab." +
    "</iframe>"
)

/**
 * A floor plan whose only words are labels a drawing defines once and draws
 * where its `<use>` elements place them. Written for these tests.
 */
export const floorPlanPage = page(
  "<svg viewBox=\"0 0 200 100\"><defs><text id=\"kitchen\">Kitchen</text><text id=\"hall\">Hall</text></defs>" +
    "<use href=\"#kitchen\" x=\"10\" y=\"20\"/><use href=\"#hall\" x=\"110\" y=\"20\"/></svg>"
)

/**
 * A blank page whose script put a frame into its head before its title, as
 * a browser serializes it: parsed again, the frame ends the head, and the
 * title goes into the body, where a browser drew no text. Written for these
 * tests.
 */
export const headFrameShellPage = page(
  "<div id=\"app\"></div>",
  "<iframe hidden=\"\"></iframe><title>Book a Room | Harbour Hotels</title>"
)

/**
 * A check a site sends its visitor to, which shows nothing until its script
 * draws it: a header with the site's logo, unlinked, and an empty place for
 * the check. Written for these tests.
 */
export const emptyCheckPage = page(
  "<header><a id=\"logo\"><i class=\"icon-logo\"></i></a></header><div id=\"check\"></div><footer></footer>" +
    "<script>drawCheck()</script>",
  "<title></title>"
)

/**
 * A page served with 200 that says only that it failed, with a code to give
 * whoever runs the site, and nothing to follow or fill in. Written for these
 * tests.
 */
export const failedPage = page(
  "<h1>Oops! Something went wrong</h1><p>Please contact your administrator with the code: 0.4f2a9c1e.1795.7b3d</p>",
  "<title>Account</title>"
)

/**
 * A site's own thin page with no link that mentions errors without being
 * one, as a service's status page does. Written for these tests.
 */
export const noErrorsPage = page(
  "<h1>All systems working</h1><p>No errors occurred in the last 24 hours.</p>",
  "<title>Status</title>"
)

/**
 * A notice served in place of a site's page that says the visit is paused,
 * past thin beside a long notice about cookies, with three links, in words
 * that name no check, refusal or CAPTCHA the Verdict reads. Written for these
 * tests.
 */
export const pausedVisitPage = page(
  "<main><h1>Your visit is paused</h1><p>Something about this visit looked different from usual. Please wait a " +
    "few minutes, then come back.</p><p><a href=\"/\">Home</a> <a href=\"/help\">Help</a></p></main>" +
    cookieSettings,
  "<title>One moment, please</title>"
)

/**
 * A short page with a CAPTCHA, as a network that asks its visitor to sign in
 * may serve, in words that name no check, refusal or CAPTCHA the Verdict
 * reads, and no link. Written for these tests.
 */
export const networkCaptchaPage = page(
  "<h1>Before you go on</h1><p>Type the letters you see.</p><div id=\"captcha-box\"></div>",
  "<title>Network sign-in</title>"
)

/**
 * A site's own short page about an address it could not read, with its menu
 * and footer, which lead on into the site. Written for these tests.
 */
export const badRequestPage = page(
  `${siteMenu}<main><h1>We could not read that address</h1><p>Check it for a typo, or start again from the ` +
    `home page.</p></main>${shopFooter}`,
  "<title>Bad request - The Shop</title>"
)

/**
 * A server's own bare page about a bad request, with no link, as a web
 * server answers an address it cannot read. Written for these tests.
 */
export const bareBadRequestPage = page(
  "<h1>400 Bad Request</h1><p>The request could not be understood.</p><hr><p>server</p>",
  "<title>400 Bad Request</title>"
)

/**
 * A site's own short form that says what to correct, with one link, as a
 * site answers a form whose content it could not take. Written for these
 * tests.
 */
export const invalidFormPage = page(
  "<h1>Join the newsletter</h1><p>Enter a valid email address.</p><form method=\"post\"><label>Email " +
    "<input name=\"email\" type=\"email\" value=\"reader@\"></label><button>Join</button></form>" +
    "<p><a href=\"/\">Back to the shop</a></p>",
  "<title>Join the newsletter</title>"
)

/**
 * A site's own bare page about a form sent with a token that has expired, with
 * no link, as a web framework answers a stale form's post with page expired
 * (419). Written for these tests.
 */
export const pageExpiredPage = page("<h1>419</h1><p>Page Expired</p>", "<title>Page Expired</title>")

// A site's own page: an article, and a menu that leads on into the site.
const sitesOwnPage = (more: string) => page(`${siteMenu}${rivers}${more}`, "<title>Rivers</title>")

/**
 * A script that lays `element` over the whole page, as a CAPTCHA's script
 * does: in a layer that covers the viewport. It runs as the page is parsed,
 * not once it has loaded, so that the layer is there whenever the page is
 * judged.
 */
const laidOver = (element: string) =>
  `<script>const layer = document.createElement("div"); layer.style.cssText = "position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.5)"; layer.innerHTML = ${
    JSON.stringify(element)
  }; document.body.append(layer)</script>`

// The cookie with which the check a browser passes lets it through.
const checked = "xrio-fixture-checked=1"

/** The page of a check that passes after `ms`, and tells the page that holds it in a frame. */
export const passingCheckPage = (ms: number) =>
  page(`<script>setTimeout(() => parent.postMessage("passed", "*"), ${ms})</script>`)

/**
 * A script that loads `framePath` in a frame of another site, localhost
 * beside the site's 127.0.0.1, and runs `onPassed` once that frame's check
 * passes.
 */
export const checkInAFrame = (framePath: string, onPassed: string) =>
  `<script>addEventListener("message", () => { ${onPassed} }); const frame = document.createElement("iframe"); frame.src = location.origin.replace("127.0.0.1", "localhost") + "${framePath}"; document.body.append(frame)</script>`

// The block site's own check in a frame, which it serves too. It passes after
// two seconds, long after the page's own requests have ended.
const frameCheck = { path: "/check-in-a-frame", body: passingCheckPage(2000) }

/** A page's start, with nothing in its head, whose body is as high as the viewport, with no margin. */
const fullHeightStart = `<!DOCTYPE html><html style="height: 100%"><head></head><body style="margin: 0; height: 100%">`

/**
 * A page whose body holds only a frame as large as the page, which shows
 * `framePath`'s document, with a fallback for a browser without frames that
 * says the request failed, as a page that serves its refusal in a frame
 * holds.
 */
const fillingFramePage = (framePath: string) =>
  `${fullHeightStart}<iframe id="main-frame" src="${framePath}" frameborder="0" width="100%" height="100%">The request failed. ` +
  `Incident number 4412-0907</iframe></body></html>`

// The documents the block site serves for frames alone, by path, each with its status: a refusal that says so, and
// one served with 403 whose words name no refusal, as a site's refusal in a frame may be, with only an incident's
// number.
const frameDocuments: Readonly<Record<string, readonly [number, string]>> = {
  "/refusal-frame": [
    403,
    page("<h1>Access denied</h1><p>You may not see this page.</p>", "<title>Access denied</title>")
  ],
  "/unexplained-refusal-frame": [403, page("<p>The request was not completed. Incident number 4412-0907.</p>")],
  // The same, which then names its incident in its own address, as a page does with `history.replaceState`.
  "/renamed-refusal-frame?from=shop": [
    403,
    page(
      "<p>The request was not completed. Incident number 4412-0907.</p>" +
        "<script>history.replaceState(null, \"\", \"/renamed-refusal-frame?incident=4412-0907\")</script>"
    )
  ],
  // An incident's notice served with 200, which a page refused with 403 shows in its frame.
  "/incident-notice-frame": [200, page("<p>The request was not completed. Incident number 4412-0907.</p>")],
  // A long notice served with 200, with the site's menus, that says access was denied, which a page refused with 403
  // shows in its frame: past thin, and leading everywhere in the site.
  "/long-notice-frame": [
    200,
    page(
      `${siteMenu}<main><h1>Access denied</h1><p>We could not show you the page you asked for. ${
        "Our help desk can look into it with the incident number below, which names this request alone. ".repeat(7)
      }</p><p>Incident number 4412-0907</p></main>${siteMenu}`,
      "<title>The Shop</title>"
    )
  ],
  // A site's own sign-in page, which names the tenant it signs in to in its own address once it has loaded, as a
  // page does with `history.replaceState`.
  "/sign-in": [
    200,
    page(
      "<h1>Sign in to Robot Works</h1><form><input name=\"user\"><input name=\"password\" type=\"password\">" +
        "<button>Sign in</button></form><script>history.replaceState(null, \"\", \"/sign-in?tenant=robot\")</script>",
      "<title>Sign in</title>"
    )
  ],
  // A site's own sign-in page for one of its tenants, served as it is asked for, which a portal shows in its frame.
  "/sign-in?tenant=robot": [
    200,
    page(
      "<h1>Sign in to Robot Works</h1><form><input name=\"user\"><input name=\"password\" type=\"password\">" +
        "<button>Sign in</button></form>",
      "<title>Sign in</title>"
    )
  ]
}

/**
 * A help page whose body holds only a frame as large as the page, written
 * with `srcdoc`, under a `<base>` that the frame takes too, so that the
 * frame's link to `guide.html` leads to `/help/guide.html`; with `frameHead`
 * before the frame's own content, as a `<base>` of its own, read against the
 * page's. Written for these tests.
 */
const helpViewerPage = (frameHead = "") =>
  `<!DOCTYPE html><html style="height: 100%"><head><base href="/help/"></head>` +
  `<body style="margin: 0; height: 100%"><iframe srcdoc="${
    (`${frameHead}<h1>Setting up the printer</h1><p>${
      "Put the printer on a flat table near the socket, take off the orange tape and open the paper tray. ".repeat(4)
    }</p><p><a href="guide.html">Read the whole guide</a></p>`).replaceAll("&", "&amp;").replaceAll("\"", "&quot;")
  }" style="display: block; width: 100%; height: 100%; border: 0"></iframe></body></html>`

/**
 * The same with the frame's document on another site, localhost beside the
 * site's 127.0.0.1, which the browser runs in a process of its own, named
 * by a script as the page is read.
 */
const fillingFrameElsewherePage = (framePath: string) =>
  `${fullHeightStart}<iframe id="main-frame" frameborder="0" width="100%" height="100%"></iframe><script>` +
  `document.getElementById("main-frame").src = location.origin.replace("127.0.0.1", "localhost") + "${framePath}"` +
  `</script></body></html>`

// A site's own sign-in page, long enough and leading on to the rest of the site.
const signInPage = page(
  `<h1>Sign in</h1><form><input name="email" type="email"><input name="password" type="password">` +
    `<button>Sign in</button></form>${
      "<p>Sign in to see your saved searches, messages and applications.</p>".repeat(8)
    }` +
    `<p><a href="/">Home</a> <a href="/help">Help</a> <a href="/privacy">Privacy</a> <a href="/terms">Terms</a></p>`
)

// Where the site sends a visitor it took for a bot to sign in, and where a page for members only sends any visitor.
const botSignInPath = "/accounts/sign-in?from=bot-detection"
const memberSignInPath = "/accounts/sign-in?next=%2Fmembers"

const send = (
  response: ServerResponse,
  status: number,
  body: string,
  headers: Readonly<Record<string, string>> = {}
) => {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers })
  response.end(body)
  return status
}

/**
 * The general ways sites refuse a page, and the ordinary pages that only look
 * like it, each with the outcome a Fetch of it should have. No page imitates
 * a particular anti-bot vendor's.
 */
export const blockPages: ReadonlyArray<BlockPage> = [
  {
    path: "/refused",
    about: "a short refusal",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 403, page("<h1>Access denied</h1><p>You may not see this page.</p>"))
  },
  {
    path: "/refused-without-body",
    about: "a refusal without a body",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 403, "")
  },
  {
    path: "/rate-limited",
    about: "too many requests, with Retry-After",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) =>
      send(response, 429, page("<h1>Too many requests</h1><p>Try again later.</p>"), { "retry-after": "30" })
  },
  {
    path: "/captcha",
    about: "a refusal that asks for a CAPTCHA",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(response, 403, page("<div id=\"captcha-box\"></div><p>Please show that you are a person.</p>"))
  },
  {
    path: "/checking",
    about: "a check that sends itself on by a meta refresh",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) =>
      send(response, 429, page("<p>Checking your browser.</p>", "<meta http-equiv=\"refresh\" content=\"5\">"))
  },
  {
    path: "/checking-by-header",
    about: "a check that sends itself on by a Refresh header",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) => send(response, 429, page("<p>Checking your browser.</p>"), { refresh: "3" })
  },
  {
    path: "/refused-at-length",
    about: "a refusal that says so and explains itself at length, and leads nowhere in the site",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 403, page(`<h1>Access denied</h1>${refusalExplanation}`))
  },
  {
    path: "/captcha-at-length",
    about: "too many requests, answered with a CAPTCHA below a long explanation",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(response, 429, page(`<h1>About this page</h1>${refusalExplanation}<form id="captcha-form"></form>`))
  },
  {
    path: "/not-allowed",
    about: "a CAPTCHA answered with 405, method not allowed, to a page's navigation",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(response, 405, page("<h1>One moment</h1><p>Show that you are a person.</p><div id=\"captcha-box\"></div>"))
  },
  {
    path: "/checking-at-length",
    about: "a refusal that says it checks the browser, at length",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) => send(response, 403, page(`<h1>Checking your browser</h1>${refusalExplanation}`))
  },
  {
    path: "/served-refusal",
    about: "a refusal served with 200, which says so and leads nowhere in the site",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<h1>We've noticed some unusual activity</h1><p>To keep the site secure, we don't allow automated traffic.</p>",
          "<title>Store</title>"
        )
      )
  },
  {
    path: "/served-captcha",
    about: "a CAPTCHA served with 200, which asks the visitor to show they are human",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(
        response,
        200,
        page("<h1>Let us know you're human</h1><div class=\"captcha-widget\"></div><p>Help</p>", "<title>Store</title>")
      )
  },
  {
    path: "/served-check",
    about: "a check served with 200 that never passes, which says it verifies the visitor",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) =>
      send(
        response,
        200,
        page("<h1>Security verification</h1><p>Complete the verification to continue.</p><button>Start</button>")
      )
  },
  {
    path: "/served-bot-suspicion",
    about:
      "a refusal served with 200 that says the site took its visitor for a bot, explains why at length, and leads nowhere",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 200, botSuspicionPage)
  },
  {
    path: "/undrawn-bot-phrase",
    about:
      "the site's own long page with few links, whose only words that it took its visitor for a bot are in a drawing's description and a frame's fallback",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, undrawnBotPhrasePage)
  },
  {
    path: "/served-protected-check",
    about: "a check served with 200 that never passes, which says only that it is powered and protected by a service",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) => send(response, 200, protectedCheckPage)
  },
  {
    path: "/served-press-and-hold",
    about:
      "a check served with 200, in the site's own words, that asks its visitor to press and hold a button, with an element named for a CAPTCHA",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) => send(response, 200, pressAndHoldPage)
  },
  {
    path: "/served-not-a-robot-check",
    about: "a check served with 200 that says in Russian that it checks its visitor is not a robot",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) => send(response, 200, notARobotCheckPage)
  },
  {
    path: "/device-help",
    about: "a site's own thin help page served with 200 that asks its reader to press and hold a device's button",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, deviceHelpPage)
  },
  {
    path: "/robot-help",
    about: "a site's own thin help page served with 200 that asks its reader to press and hold a robot vacuum's button",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, robotHelpPage)
  },
  {
    path: "/keyboard-help",
    about:
      "a site's own thin help page served with 200 that asks its reader to press and hold a keyboard's key and names Human Interface Devices",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, keyboardHelpPage)
  },
  {
    path: "/served-check-passed",
    about:
      "a check served with 200 that a browser passes: after the page has gone quiet, its script sets a cookie and loads the page again, which the site serves",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response, cookie) =>
      cookie.includes(checked)
        ? send(response, 200, article)
        : send(
          response,
          200,
          page(
            `<p>Checking your browser.</p><script>setTimeout(() => { document.cookie = "${checked}; path=/"; location.reload() }, 2000)</script>`
          )
        )
  },
  {
    path: "/passed-in-a-browser",
    about: "a check a browser passes: its script sets a cookie and loads the page again, which the site then serves",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response, cookie) =>
      cookie.includes(checked)
        ? send(response, 200, article)
        : send(
          response,
          403,
          page(
            `<p>Checking your browser.</p><script>document.cookie = "${checked}; path=/"; location.reload()</script>`
          )
        )
  },
  {
    path: "/passed-in-a-frame",
    about:
      "a check a browser passes in a frame of another site, after the page has gone quiet: the page then sets a cookie and loads itself again, which the site serves",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response, cookie) =>
      cookie.includes(checked)
        ? send(response, 200, article)
        : send(
          response,
          403,
          page(
            `<p>Checking your browser.</p>${
              checkInAFrame(frameCheck.path, `document.cookie = "${checked}; path=/"; location.reload()`)
            }`
          )
        )
  },
  {
    path: "/accepted-while-checking",
    about:
      "a check a browser passes, answered with 202 while it runs: after the page has gone quiet, its script sets a cookie and loads the page again, which the site serves",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response, cookie) =>
      cookie.includes(checked)
        ? send(response, 200, article)
        : send(
          response,
          202,
          page(`<script>setTimeout(() => { document.cookie = "${checked}; path=/"; location.reload() }, 2000)</script>`)
        )
  },
  {
    path: "/accepted",
    about: "the site's own page about a request it is still processing, answered with 202, which is content",
    expected: { _tag: "Result", status: 202, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        202,
        page(
          `<h1>Your export is being prepared</h1>${
            "<p>We are gathering the records you asked for. This page shows their progress, so come back to it later.</p>"
              .repeat(8)
          }`
        )
      )
  },
  {
    path: "/unauthorized",
    about: "a short check of the browser answered with 401, as a check in the browser can be",
    expected: { _tag: "Blocked", verdict: "challenge" },
    answer: (response) => send(response, 401, page("<p>Checking your browser.</p>"))
  },
  {
    path: "/sign-in-unauthorized",
    about: "an ordinary sign-in page answered with 401, which only asks for credentials",
    expected: { _tag: "Result", status: 401, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        401,
        page(
          "<h1>Sign in</h1><form><input name=\"user\"><input name=\"password\" type=\"password\"><button>Sign in</button></form>"
        )
      )
  },
  {
    path: "/sent-to-sign-in",
    about:
      "a page that redirects its visitor to the site's sign-in page at an address that names a check for bots, which serves the page only to a visitor who signs in",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 302, "", { location: botSignInPath })
  },
  {
    path: "/checked-then-sent-to-sign-in",
    about:
      "a short check answered with 401 that replaces itself with the site's sign-in page at an address that names a check for bots",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) =>
      send(
        response,
        401,
        page(`<p>Checking your browser.</p><script>location.replace(${JSON.stringify(botSignInPath)})</script>`)
      )
  },
  {
    path: botSignInPath,
    about: "the sign-in page at an address that names a check for bots, asked for itself, which is the site's own page",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, signInPage)
  },
  {
    path: "/members",
    about:
      "a page for members only, which redirects its visitor to an ordinary sign-in page that names it, a sign-in page the site sent its visitor to in place of the page",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 302, "", { location: memberSignInPath })
  },
  {
    path: memberSignInPath,
    about: "the ordinary sign-in page a page for members only redirects to",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, signInPage)
  },
  {
    path: "/authentication-required",
    // In a scheme the browser does not answer itself: for Basic, it fails the
    // navigation with ERR_INVALID_AUTH_CREDENTIALS before any page is judged.
    about: "a page that asks for HTTP authentication, which only asks for credentials",
    expected: { _tag: "Result", status: 401, verdict: "ok" },
    answer: (response) =>
      send(response, 401, page("<h1>Authorization required</h1>"), { "www-authenticate": "Bearer realm=\"Members\"" })
  },
  {
    path: "/refused-with-content",
    about: "the site's own long page for a refusal, with no link, which leads nowhere: turned away",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) =>
      send(
        response,
        403,
        page(`<h1>Members only</h1>${"<p>This part of the site is for members. Sign in to read it.</p>".repeat(15)}`)
      )
  },
  {
    path: "/refused-with-content-among-a-menu",
    about: "the same long page for a refusal, among the site's menu, which leads on: content",
    expected: { _tag: "Result", status: 403, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        403,
        page(
          `${siteMenu}<h1>Members only</h1>${
            "<p>This part of the site is for members. Sign in to read it.</p>".repeat(15)
          }`
        )
      )
  },
  {
    path: "/paused",
    about: "a notice that says the visit is paused, past thin beside a long cookie notice, with three links, " +
      "answered with an unregistered client error",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 498, pausedVisitPage)
  },
  {
    path: "/network-captcha",
    about: "a short page with a CAPTCHA and no link, answered with 511, network authentication required",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) => send(response, 511, networkCaptchaPage)
  },
  {
    path: "/bad-request",
    about: "the site's own short page about an address it could not read, among its menu, answered with 400",
    expected: { _tag: "Result", status: 400, verdict: "ok" },
    answer: (response) => send(response, 400, badRequestPage)
  },
  {
    path: "/bad-request-bare",
    about: "a server's own bare page about a bad request, with no link, answered with 400",
    expected: { _tag: "Result", status: 400, verdict: "ok" },
    answer: (response) => send(response, 400, bareBadRequestPage)
  },
  {
    path: "/invalid-form",
    about: "a site's own short form that says what to correct, with one link, answered with 422",
    expected: { _tag: "Result", status: 422, verdict: "ok" },
    answer: (response) => send(response, 422, invalidFormPage)
  },
  {
    path: "/page-expired",
    about: "a site's own bare page about an expired form, with no link, answered with 419, page expired",
    expected: { _tag: "Result", status: 419, verdict: "ok" },
    answer: (response) => send(response, 419, pageExpiredPage)
  },
  {
    path: "/gone",
    about: "the site's own short page with no link about a page that is gone, answered with 410",
    expected: { _tag: "Result", status: 410, verdict: "ok" },
    answer: (response) => send(response, 410, page("<h1>Gone</h1><p>This page was taken down.</p>"))
  },
  {
    path: "/api-error",
    about: "an API's JSON answer to a request it cannot take, answered with 422",
    expected: { _tag: "Result", status: 422, verdict: "ok" },
    answer: (response) =>
      send(response, 422, JSON.stringify({ error: "The field 'size' must be a number." }), {
        "content-type": "application/json"
      })
  },
  {
    path: "/maintenance",
    about: "the site's own short 503, which is no refusal",
    expected: { _tag: "Result", status: 503, verdict: "ok" },
    answer: (response) => send(response, 503, page("<h1>Down for maintenance</h1><p>Back soon.</p>"))
  },
  {
    path: "/placeholder",
    about: "a site's own tiny page with one link, which says nothing of a check or a refusal",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page("<h1>Example</h1><p>This domain is kept for examples in documents.</p><a href=\"/more\">More</a>")
      )
  },
  {
    path: "/about-blocking",
    about: "the site's own article about blocked traffic, which is content",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          `${siteMenu}<article><h1>Access denied: why sites block automated traffic</h1>${
            "<p>Sites refuse requests they read as unusual activity, and some ask visitors to show they are not a robot.</p>"
              .repeat(4)
          }</article>`
        )
      )
  },
  {
    path: "/served-refusal-status",
    about:
      "a refusal served with 200 that states only its status, 403, beside a long notice about cookies, and leads nowhere",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 200, refusalStatusPage)
  },
  {
    path: "/status-reference",
    about: "the site's own reference page that lists HTTP statuses, 403 among them, with few links",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, statusReferencePage)
  },
  {
    path: "/forbidden-article",
    about: "the site's own article whose heading is \"403 Forbidden\", with few links",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, forbiddenArticlePage)
  },
  {
    path: "/served-error",
    about: "a page served with 200 that says only that something went wrong, with nothing to follow or fill in",
    expected: { _tag: "Result", status: 200, verdict: "error" },
    answer: (response) => send(response, 200, failedPage)
  },
  {
    path: "/no-errors",
    about: "the site's own thin status page with no link, which says no errors occurred",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, noErrorsPage)
  },
  {
    path: "/members-sign-in",
    about: "an ordinary short sign-in page that says access is restricted to members",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<h1>Access is restricted to members</h1><form><input name=\"user\"><input name=\"password\" type=\"password\"><button>Sign in</button></form>"
        )
      )
  },
  {
    path: "/captcha-over-the-page",
    about: "the site's own page with a CAPTCHA laid over it by a script, as a box",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(
        response,
        200,
        sitesOwnPage(
          laidOver("<div id=\"overlay-captcha\" style=\"width: 360px; height: 100px; background: white\"></div>")
        )
      )
  },
  {
    path: "/captcha-frame-over-the-page",
    about: "the site's own page with a CAPTCHA laid over it by a script, as a frame over the whole viewport",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(
        response,
        200,
        sitesOwnPage(
          laidOver("<iframe src=\"/captcha-frame\" style=\"width: 100%; height: 100%; border: 0\"></iframe>")
        )
      )
  },
  {
    path: "/unseen-captcha",
    about:
      "the site's own page with a CAPTCHA that runs unseen: its badge mostly past the viewport's edge, its challenge hidden, and a frame of it over the page, fully transparent",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        sitesOwnPage(
          "<div class=\"captcha-badge\" style=\"position: fixed; bottom: 10px; right: -180px; width: 250px; height: 60px\"></div>" +
            "<div class=\"captcha-challenge\" style=\"visibility: hidden; position: absolute; top: -10000px\"><iframe src=\"/captcha-challenge\" width=\"400\" height=\"600\"></iframe></div>" +
            "<iframe src=\"/captcha-frame\" style=\"position: fixed; top: 0; left: 0; width: 300px; height: 120px; opacity: 0; pointer-events: none\"></iframe>"
        )
      )
  },
  {
    path: "/captchas-in-forms",
    about:
      "the site's own page whose forms, in the first screen, hold CAPTCHAs as pages embed them: a checkbox's and a compact one's box in wrappers as wide as their form, and a picture to read with its field",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          `${siteMenu}<form class="has-captcha"><input name="email"><div class="captcha"><div style="width: 300px; height: 80px"></div></div><button>Send</button></form>` +
            "<form><div class=\"captcha-compact\"><div style=\"width: 160px; height: 140px\"></div></div><button>Send</button></form>" +
            "<form><fieldset class=\"captcha\"><legend>Type the letters</legend><img src=\"/captcha-image\" width=\"240\" height=\"80\" alt=\"Letters\"><input name=\"captcha\"></fieldset></form>" +
            rivers,
          "<title>Rivers</title>"
        )
      )
  },
  {
    path: "/post-about-a-captcha",
    about:
      "the site's own page whose first post's picture, drawn large in the first screen and named by its id and class, is named after the post's title, which holds the word CAPTCHA, as a forum names its pictures",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          `${siteMenu}<article><h2>Has anyone met this CAPTCHA?</h2>` +
            "<img id=\"post-image\" class=\"post-picture\" src=\"/pictures/has-anyone-met-this-captcha-v0-k3x9.png\" alt=\"Has anyone met this CAPTCHA?\" style=\"display: block; width: 640px; height: 480px\">" +
            `</article>${rivers}`,
          "<title>Rivers</title>"
        )
      )
  },
  {
    path: "/picture-captcha-over-the-page",
    about:
      "the site's own page with a picture of letters to type laid over it by a script, outside any form, named by its address alone, with its field in a label beside it; the address answers 404, so the picture's element and size are what is read",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(
        response,
        200,
        sitesOwnPage(
          laidOver(
            "<div style=\"background: white\"><img class=\"letters\" src=\"/captcha-image\" alt=\"Letters\" style=\"display: block; width: 300px; height: 100px\"><label>Type the letters <input></label></div>"
          )
        )
      )
  },
  {
    path: "/picture-captcha-refusal",
    about:
      "a refusal that asks its visitor to type the letters of a picture, named by its address alone, in a form; the address answers 404, so the picture's element and size are what is read",
    expected: { _tag: "Blocked", verdict: "captcha" },
    answer: (response) =>
      send(
        response,
        403,
        page(
          "<p>Type the characters you see in the picture.</p><form><img class=\"letters\" src=\"/captcha-image\" width=\"240\" height=\"80\" alt=\"Letters\"><input name=\"answer\"><button>Send</button></form>"
        )
      )
  },
  {
    path: "/refused-in-a-frame",
    about: "a page whose body holds only a frame as large as the page, whose document refuses the page with 403",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 200, fillingFramePage("/refusal-frame"))
  },
  {
    path: "/refused-in-a-frame-elsewhere",
    about:
      "a page whose body holds only a frame as large as the page, from another site, whose document is served with 403 and names no refusal",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 200, fillingFrameElsewherePage("/unexplained-refusal-frame"))
  },
  {
    path: "/article-with-a-frame",
    about: "the site's own article with a frame in it, whose document refuses the page with 403",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          `${rivers}<iframe src="/refusal-frame" width="100%" height="2000"></iframe>`,
          "<title>Rivers</title>"
        )
      )
  },
  {
    path: "/small-frame",
    about: "a page whose body holds only a small frame, whose document refuses the page with 403",
    expected: { _tag: "Result", status: 200, verdict: "empty" },
    answer: (response) =>
      send(response, 200, page("<iframe src=\"/refusal-frame\" width=\"300\" height=\"150\"></iframe>"))
  },
  {
    path: "/refused-with-a-notice-in-a-frame",
    about:
      "a page refused with 403 whose body holds only a frame as large as the page, whose document is a notice served with 200 that names no refusal",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 403, fillingFramePage("/incident-notice-frame"))
  },
  {
    path: "/refused-in-a-renamed-frame",
    about:
      "a page whose body holds only a frame as large as the page, whose document is served with 403, names no refusal and changes its own address",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 200, fillingFramePage("/renamed-refusal-frame?from=shop"))
  },
  {
    path: "/refused-in-a-frame-in-a-shadow-root",
    about:
      "a page whose body holds only a component whose shadow root holds a frame as large as the page, whose document refuses the page with 403",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) =>
      send(
        response,
        200,
        `${fullHeightStart}<page-viewer style="display: block; height: 100%"><template shadowrootmode="open">` +
          `<iframe src="/refusal-frame" style="display: block; width: 100%; height: 100%; border: 0"></iframe>` +
          `</template></page-viewer></body></html>`
      )
  },
  {
    path: "/frame-clipped-small",
    about:
      "a page whose body holds only a frame as large as the viewport, clipped by a small box around it, whose document refuses the page with 403",
    expected: { _tag: "Result", status: 200, verdict: "empty" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<div style=\"width: 300px; height: 150px; overflow: hidden\"><iframe src=\"/refusal-frame\" " +
            "style=\"width: 100vw; height: 100vh; border: 0\"></iframe></div>"
        )
      )
  },
  {
    path: "/frame-clipped-away",
    about:
      "a page whose body holds only a frame as large as the viewport, in a panel of no height that clips it, whose document refuses the page with 403",
    expected: { _tag: "Result", status: 200, verdict: "empty" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<div style=\"height: 0; overflow: hidden\"><iframe src=\"/refusal-frame\" " +
            "style=\"width: 100vw; height: 100vh; border: 0\"></iframe></div>"
        )
      )
  },
  {
    path: "/help-viewer",
    about: "a help page whose body holds only a frame as large as the page, written with srcdoc, the site's own",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, helpViewerPage())
  },
  {
    path: "/help-viewer-with-a-base",
    about:
      "a help page whose body holds only a frame as large as the page, written with srcdoc, with a relative base of its own",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, helpViewerPage("<base href=\"assets/\">"))
  },
  {
    path: "/turned-away-with-a-notice-in-a-frame",
    about:
      "a page answered with a client error no standard names, whose body holds only a frame as large as the page, whose document is a notice served with 200 that names no refusal",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 498, fillingFramePage("/incident-notice-frame"))
  },
  {
    path: "/refused-with-a-long-notice-in-a-frame",
    about:
      "a page refused with 403 whose body holds only a frame as large as the page, whose document is a long notice served with 200 among the site's menus",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 403, fillingFramePage("/long-notice-frame"))
  },
  {
    path: "/transparent-frame",
    about:
      "a page whose body holds only a transparent frame as large as the page, whose document refuses the page with 403",
    expected: { _tag: "Result", status: 200, verdict: "empty" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<iframe src=\"/refusal-frame\" style=\"position: fixed; inset: 0; width: 100%; height: 100%; border: 0; " +
            "opacity: 0\"></iframe>"
        )
      )
  },
  {
    path: "/frame-in-a-transparent-box",
    about:
      "a page whose body holds only a frame as large as the page, in a transparent box, whose document refuses the page with 403",
    expected: { _tag: "Result", status: 200, verdict: "empty" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<div style=\"opacity: 0\"><iframe src=\"/refusal-frame\" style=\"position: fixed; inset: 0; width: 100%; " +
            "height: 100%; border: 0\"></iframe></div>"
        )
      )
  },
  {
    path: "/portal-renamed",
    about:
      "a portal whose body holds only a frame as large as the page, its own sign-in page, which names its tenant, Robot, in its own address",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, fillingFramePage("/sign-in"))
  },
  {
    path: "/refused-in-a-frame-under-an-invisible-splash",
    about:
      "a page whose body holds only a frame as large as the page, whose document refuses the page with 403, under a transparent splash that takes no pointer events",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) =>
      send(
        response,
        200,
        `${fullHeightStart}<iframe src="/refusal-frame" style="display: block; width: 100%; height: 100%; ` +
          `border: 0"></iframe><div style="position: fixed; inset: 0; background: white; opacity: 0; ` +
          `pointer-events: none"></div></body></html>`
      )
  },
  {
    path: "/portal-srcdoc?tenant=robot",
    about:
      "a portal for a tenant named Robot whose body holds only a frame as large as the page, its sign-in form written with srcdoc, with a fallback src the browser does not show",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        `${fullHeightStart}<iframe src="/legacy-login" srcdoc="<h1>Sign in to Robot Works</h1><form>` +
          `<input name=&quot;user&quot;><input name=&quot;password&quot; type=&quot;password&quot;>` +
          `<button>Sign in</button></form>" style="display: block; width: 100%; height: 100%; border: 0">` +
          `</iframe></body></html>`
      )
  },
  {
    path: "/portal-blank?tenant=robot",
    about:
      "a portal for a tenant named Robot whose body holds only a blank frame as large as the page, into which its script writes its sign-in form",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        `${fullHeightStart}<iframe id="sign-in" src="about:blank" style="display: block; width: 100%; ` +
          `height: 100%; border: 0"></iframe><script>addEventListener("load", () => { ` +
          `document.getElementById("sign-in").contentDocument.body.innerHTML = "<h1>Sign in to Robot Works</h1>` +
          `<form><input name='user'><input name='password' type='password'><button>Sign in</button></form>" })` +
          `</script></body></html>`
      )
  },
  {
    path: "/help-viewer-at-a-fragment",
    about:
      "a help page whose body holds only a frame as large as the page, written with srcdoc, that goes to a fragment of its own",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, helpViewerPage("<script>location.hash = \"install\"</script>"))
  },
  {
    path: "/portal",
    about: "a portal whose body holds only a frame as large as the page, its own sign-in page for a tenant named Robot",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, fillingFramePage("/sign-in?tenant=robot"))
  },
  {
    path: "/members-portal",
    about:
      "a page for members only, which redirects its visitor to the portal above, whose frame as large as the page loads its sign-in page for a tenant named Robot directly: the frame is read from its own address, so neither the sign-in page nor the tenant's name is read as a reason the site sent its visitor there",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 302, "", { location: "/portal" })
  },
  {
    path: "/sign-in-with-a-captcha",
    about: "an ordinary sign-in page with a CAPTCHA, served",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        200,
        page(
          "<form><input name=\"user\"><input name=\"password\" type=\"password\"><div class=\"captcha\"></div><button>Sign in</button></form>"
        )
      )
  },
  {
    path: "/item/123",
    about:
      "a shop's product page that redirects its visitor to a page of the shop's menus and footer around a line that asks it to click a button to continue",
    expected: { _tag: "Blocked", verdict: "blocked" },
    answer: (response) => send(response, 302, "", { location: "/continue" })
  },
  {
    path: "/continue",
    about:
      "the page that asks its visitor to click a button to continue, asked for itself, which is the site's own page",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, continuePage)
  },
  {
    path: "/item/124",
    about:
      "a shop's product page that redirects its visitor to the same address with a query added, which shows a line that asks it to click a button to continue",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 302, "", { location: "/item/124?ref=continue" })
  },
  {
    path: "/item/124?ref=continue",
    about: "the page above, at its address with a query added",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, continuePage)
  },
  {
    path: "/checkout",
    about:
      "a shop's checkout that redirects its visitor to its next step, whose order summary runs past 300 characters",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 302, "", { location: "/checkout/review" })
  },
  {
    path: "/checkout/review",
    about: "the checkout's next step, asked for itself",
    expected: { _tag: "Result", status: 200, verdict: "ok" },
    answer: (response) => send(response, 200, checkoutStepPage)
  }
]

/** One request the site answered: its path, and the status it got. */
interface Served {
  readonly path: string
  readonly status: number
}

/**
 * The block site on a free loopback port until the scope closes, with what it
 * has served, in order, so that a test can tell the pages a browser passed
 * through from the ones it never saw.
 */
export const makeBlockSite = Effect.gen(function*() {
  const served: Array<Served> = []
  const connections = new Set<Socket>()
  const server = createServer((request, response) => {
    const path = request.url ?? ""
    const found = blockPages.find((candidate) => candidate.path === path)
    const frameDocument = frameDocuments[path]
    const status = path === frameCheck.path
      ? send(response, 200, frameCheck.body)
      : frameDocument !== undefined
      ? send(response, ...frameDocument)
      : found === undefined
      ? send(response, 404, page("<p>Not found.</p>"))
      : found.answer(response, request.headers.cookie ?? "")
    served.push({ path, status })
  })
  const port = yield* listen(server, connections)
  return { origin: `http://127.0.0.1:${port}`, served }
})
