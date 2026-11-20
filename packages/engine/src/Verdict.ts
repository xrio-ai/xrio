// SPDX-License-Identifier: AGPL-3.0-only
import type { Content } from "@xrio/content"
import type { Verdict } from "@xrio/contract"

/** How one attempt at a page ended, as far as its Verdict depends on it. */
export type Attempt =
  /** The browser could not load the page: a network, TLS or proxy failure, or a crash. */
  | { readonly _tag: "Failed" }
  /** No response arrived in the time the request allowed. */
  | { readonly _tag: "TimedOut" }
  /** The page loaded, with the HTTP status of its document and what it shows. */
  | {
    readonly _tag: "Loaded"
    readonly status: number
    readonly signals: Content.PageSignals
    /** The delay of the response's `Refresh` header, when it has one (see `Content.refreshDelayOf`). */
    readonly refreshHeaderAfter: number | undefined
    /** Whether the response asks for HTTP authentication, with a `WWW-Authenticate` header. */
    readonly asksForAuthentication: boolean
  }

// The statuses with which a site refuses a page: unauthorized, which a site's
// check in the browser answers with too; forbidden; method not allowed, which
// a site has no reason to answer a page's GET with; and too many requests. And
// accepted, with which sites hold a page back while their check in the browser
// runs: it means a request still being processed, which an ordinary page is
// rarely answered with.
const refusals = new Set([202, 401, 403, 405, 429])

// A page with fewer words than this is too thin to be a site's own page about
// the refusal.
const thinPage = 100

// A page with fewer links than this leads nowhere in the site. A site's own
// page leads on into the site through its menus; a page served in its place
// offers a link or two, to the home page or to the service that served it.
const fewLinks = 10

// A block that sends itself elsewhere within this many seconds is a check that
// may pass, not a final refusal.
const challengeRefresh = 30

type Loaded = Extract<Attempt, { readonly _tag: "Loaded" }>

// A 401 asks for credentials, and two kinds of 401 page do only that: one
// that asks for HTTP authentication, and a sign-in page. Neither is a block,
// however thin.
const asksOnlyForCredentials = (attempt: Loaded): boolean =>
  attempt.status === 401 && (attempt.asksForAuthentication || attempt.signals.passwordField)

/**
 * Whether the page stands in place of the site's own, in either of the two
 * ways `judge` describes.
 */
const standsInForTheSite = (attempt: Loaded): boolean => {
  const { signals, status } = attempt
  const thin = signals.words < thinPage
  const leadsNowhere = signals.links < fewLinks
  const saysSo = signals.namesACheck || signals.namesARefusal
  if (asksOnlyForCredentials(attempt)) return false
  if (refusals.has(status) && thin) return true
  if (!leadsNowhere || signals.passwordField) return false
  return refusals.has(status) ? saysSo || signals.captcha : thin && saysSo
}

/** Which block a page served in place of the site's is, by the signs on it. */
const blockOf = ({ refreshHeaderAfter, signals }: Loaded): Verdict => {
  if (signals.captcha) return "captcha"
  const delays = [signals.refreshAfter, refreshHeaderAfter].filter((delay) => delay !== undefined)
  if (signals.namesACheck || delays.some((delay) => delay <= challengeRefresh)) return "challenge"
  return "blocked"
}

/**
 * Xrio's judgement of a loaded page, from general signs only; nothing
 * recognizes a particular site or anti-bot vendor.
 *
 * A page is a block when it stands in place of the site's own, which it shows
 * in one of two ways:
 *
 * - The site refused it (401, 403, 405 or 429) or answered it with 202, as
 *   sites hold a page back while a check in the browser runs, and the page is
 *   thin; or, past thin, it leads nowhere in the site and also shows a
 *   CAPTCHA or says it is a check of its visitor or a refusal of access. A
 *   site's own long page about a refusal does neither.
 * - With any other status, the page is thin, leads nowhere, and says it is a
 *   check of its visitor or a refusal of access.
 *
 * What a page says, and a CAPTCHA on a long one, never make a page with a
 * password field a block: that is a sign-in page, which may say access is
 * restricted.
 *
 * Either way, a 401 that asks for HTTP authentication, or whose page has a
 * password field, as a sign-in page has, only asks for credentials, and is no
 * block, whatever it says.
 *
 * Signs on the page then tell which kind: a CAPTCHA, a check that says so or
 * sends itself elsewhere soon, or a plain refusal. The signs alone decide
 * nothing, since ordinary pages have them too: a sign-in page with an
 * invisible CAPTCHA, a "redirecting" notice, a site's own short 503, an
 * article about blocked traffic. Every other page with content is `ok`, its
 * status returned with it.
 */
export const judge = (attempt: Attempt): Verdict => {
  if (attempt._tag === "Failed") return "error"
  if (attempt._tag === "TimedOut") return "timeout"
  if (standsInForTheSite(attempt)) return blockOf(attempt)
  if (attempt.signals.words === 0) return "empty"
  return "ok"
}
