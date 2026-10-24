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
// check in the browser answers with too, forbidden, and too many requests;
// and accepted, with which sites hold a page back while their check in the
// browser runs. Accepted means a request still being processed, which an
// ordinary page is rarely answered with.
const refusals = new Set([202, 401, 403, 429])

/** Whether a site answering with `status` refuses the page, or holds it back: only such a page can be a block. */
export const refuses = (status: number): boolean => refusals.has(status)

// A page with fewer words than this is too thin to be a site's own page about
// the refusal. A starting point, which the benchmark's labelled pages are to
// tune.
const thinPage = 100

// A refused, thin page that sends itself elsewhere within this many seconds
// is a check that may pass, not a final refusal.
const challengeRefresh = 30

// A 401 asks for credentials, and two kinds of 401 page do only that: one
// that asks for HTTP authentication, and a sign-in page. Neither is a block,
// however thin.
const asksOnlyForCredentials = (attempt: Extract<Attempt, { readonly _tag: "Loaded" }>): boolean =>
  attempt.status === 401 && (attempt.asksForAuthentication || attempt.signals.passwordField)

/**
 * Xrio's judgement of a loaded page, from
 * general signs only; nothing recognizes a particular anti-bot vendor.
 *
 * A page is a block only when the site refused it (401, 403 or 429) or
 * answered it with 202, as sites hold a page back while a check in the
 * browser runs, and the page is thin; signs on the page then tell which kind:
 * a CAPTCHA, a challenge that sends itself elsewhere soon, or a plain refusal.
 * A 401 that asks for HTTP authentication, or whose page has a password
 * field, as a sign-in page has, only asks for credentials, and is no block.
 * The other signs alone decide nothing, since ordinary pages have them too: a
 * sign-in page with an invisible CAPTCHA, a "redirecting" notice, a site's
 * own short 503. Every other page with content is `ok`, its status returned
 * with it.
 */
export const judge = (attempt: Attempt): Verdict => {
  if (attempt._tag === "Failed") return "error"
  if (attempt._tag === "TimedOut") return "timeout"
  const { refreshHeaderAfter, signals, status } = attempt
  if (refuses(status) && signals.words < thinPage && !asksOnlyForCredentials(attempt)) {
    if (signals.captcha) return "captcha"
    const delays = [signals.refreshAfter, refreshHeaderAfter].filter((delay) => delay !== undefined)
    if (delays.some((delay) => delay <= challengeRefresh)) return "challenge"
    return "blocked"
  }
  if (signals.words === 0) return "empty"
  return "ok"
}
