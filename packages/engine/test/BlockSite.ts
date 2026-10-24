// SPDX-License-Identifier: AGPL-3.0-only
import type { BlockVerdict, Verdict } from "@xrio/contract"
import { Effect } from "effect"
import { createServer, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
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

const article = page(
  `<article><h1>Rivers of Europe</h1>${
    "<p>The river runs from the mountains to the sea, past farms, towns and old stone bridges.</p>".repeat(20)
  }</article>`,
  "<title>Rivers</title>"
)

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
    about: "a short refusal answered with 401, as a check in the browser can be",
    expected: { _tag: "Blocked", verdict: "blocked" },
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
    about: "the site's own long page for a refusal, which is content",
    expected: { _tag: "Result", status: 403, verdict: "ok" },
    answer: (response) =>
      send(
        response,
        403,
        page(`<h1>Members only</h1>${"<p>This part of the site is for members. Sign in to read it.</p>".repeat(15)}`)
      )
  },
  {
    path: "/maintenance",
    about: "the site's own short 503, which is no refusal",
    expected: { _tag: "Result", status: 503, verdict: "ok" },
    answer: (response) => send(response, 503, page("<h1>Down for maintenance</h1><p>Back soon.</p>"))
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
    const status = path === frameCheck.path
      ? send(response, 200, frameCheck.body)
      : found === undefined
      ? send(response, 404, page("<p>Not found.</p>"))
      : found.answer(response, request.headers.cookie ?? "")
    served.push({ path, status })
  })
  const port = yield* listen(server, connections)
  return { origin: `http://127.0.0.1:${port}`, served }
})
