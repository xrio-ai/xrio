// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { described } from "./Field.ts"

const httpUrlFilter = Schema.makeFilter((value: string) => {
  if (value !== value.trim()) return "Expected a URL without surrounding whitespace"
  if (!URL.canParse(value)) return "Expected an absolute URL"
  const url = new URL(value)
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Expected an http or https URL"
  // Credentials in a URL end up in logs, errors and responses; proxies and
  // sites that need them are configured separately.
  if (url.username !== "" || url.password !== "") return "Expected a URL without a user name or password"
  return undefined
})

/** What a request's URL must be, as the document says it beside each field that takes one. */
export const httpUrlRule = "an absolute http or https URL, with no surrounding whitespace and no user name or password"

/** An absolute `http:` or `https:` URL without credentials, as a string. */
export const HttpUrl = Schema.String.check(httpUrlFilter).pipe(Schema.brand("HttpUrl"))
export type HttpUrl = typeof HttpUrl.Type

/**
 * A two-letter country code in upper case, such as `US`. Whether an Exit IP is
 * available in that country is checked when the request runs.
 */
export const CountryCode = Schema.String.check(
  Schema.isPattern(/^[A-Z]{2}$/u, { message: "Expected a two-letter country code in upper case, such as US" })
).pipe(Schema.brand("CountryCode"))
export type CountryCode = typeof CountryCode.Type

/**
 * A request's time limit, in milliseconds: its least and its greatest, and
 * what it is when the request gives none. Written once for every request
 * that takes one, and for an interface that asks for it in other units, as
 * a command line in seconds, so that they cannot drift apart.
 *
 * The greatest is under five minutes, the time Node's HTTP client waits by
 * default for an answer's headers before it gives up: a request given the
 * whole five minutes would answer at its deadline just as that client had
 * stopped waiting, and its answer would be lost though the request ran.
 * The ten seconds left are for the answer to be made and to arrive.
 */
export const timeoutMsLimits = { minimum: 1_000, maximum: 290_000, byDefault: 60_000 } as const

/**
 * What every request's `timeoutMs` says of its greatest value and why,
 * after the request's own `description` of the time.
 */
const timeoutMsBound = `At most ${timeoutMsLimits.maximum / 1000} seconds, under the five minutes that an HTTP client, `
  + "as Node's, may wait for an answer's headers, so that an answer made at the deadline still arrives"

/**
 * A request's `timeoutMs`: how long, in milliseconds, within
 * `timeoutMsLimits`, its default when the request leaves it out, both when a
 * request is decoded from its wire form and when one is constructed in code.
 * Every request that takes a time limit takes these bounds and this default;
 * what the time covers is the request's own, so each gives the field's
 * `description`, which the bound's sentence follows.
 */
export const timeoutMsField = (description: string) => {
  const { byDefault: timeoutMsByDefault, maximum, minimum } = timeoutMsLimits
  return described(Schema.Int.check(Schema.isBetween({ minimum, maximum })), `${description}. ${timeoutMsBound}`, {
    default: timeoutMsByDefault
  }).pipe(
    Schema.withDecodingDefault(Effect.succeed(timeoutMsByDefault)),
    Schema.withConstructorDefault(Effect.succeed(timeoutMsByDefault))
  )
}

/** A representation of a fetched page. */
export const Format = Schema.Literals(["markdown", "html", "rawHtml", "text", "links", "metadata"])
export type Format = typeof Format.Type

/**
 * How a request may be carried out: `http`, the page as the server sent it,
 * without running it; `headless`, loaded in a browser without windows;
 * `headed`, loaded in a browser with windows, which on Linux open on a
 * display of Xrio's own, out of sight, where Xvfb is installed, and on
 * macOS and Windows on the user's screen; on Linux without Xvfb, a request
 * in `headed` is refused as `invalid_request`.
 * `auto`, the default, lets Xrio choose: it starts in `headless`, and
 * starts no attempt in `http` unless the request says so (`httpInAuto`), since
 * an `http` page can be judged `ok` and still not be the page a browser
 * shows. A request that says so starts in `http` for a Site where enough of
 * its latest requests in `http` succeeded, and otherwise in `headless`, now
 * and then trying `http` to learn whether it does. The
 * Retry Rules' `escalate` moves it from `http` to `headless`, and from
 * `headless` to `headed` where its windows stay out of sight, but for a page
 * with no content, which it moves to `headless` alone. A request in `auto`
 * that needs the page rendered, for a wait condition, actions or a
 * Screenshot, never starts in `http`. A request that names another Mode
 * runs in it alone. A Site the Engine's settings pin to a Mode starts there,
 * `http` included, as the Engine operator's own choice, and `headed` as a
 * request in `headed` would.
 */
export const Mode = Schema.Literals(["auto", "http", "headless", "headed"])
export type Mode = typeof Mode.Type

/** The Mode an attempt actually ran in. */
export const ResolvedMode = Mode.pick(["http", "headless", "headed"])
export type ResolvedMode = typeof ResolvedMode.Type

/**
 * Xrio's judgement of a page: `ok`, the page itself; `blocked`, `challenge`
 * and `captcha`, the site refusing it; `empty`, a page with nothing to read;
 * `error`, a page that could not be loaded, or one that loaded and says only
 * that it failed; `timeout`, a page that did not answer in time.
 */
export const Verdict = Schema.Literals(["ok", "blocked", "challenge", "captcha", "empty", "error", "timeout"])
export type Verdict = typeof Verdict.Type

/** The Verdicts that mean the site refused the page. */
export const BlockVerdict = Verdict.pick(["blocked", "challenge", "captcha"])
export type BlockVerdict = typeof BlockVerdict.Type

/** The operating system a Persona presents. */
export const PersonaOs = Schema.Literals(["windows", "macos", "linux"])
export type PersonaOs = typeof PersonaOs.Type

/**
 * A request's id, as each answer names it: the span and log lines of the
 * operation the request reached carry it, and a request refused before any
 * operation ran has one that nothing else carries.
 */
export const RequestId = described(
  Schema.String,
  "The request's id, which the span and log lines of the operation it reached carry"
)
export type RequestId = typeof RequestId.Type

/**
 * How a result that obtained nothing of its own was answered, as the health
 * request's, a job's, or a Fetch of several URLs', whose pages each carry
 * their own `Meta` or error: its request's id alone. Every result carries a
 * `meta`, so that a client decodes one envelope, `{ data, meta }`, for each.
 */
export const RequestMeta = Schema.Struct({
  requestId: RequestId
})
export type RequestMeta = typeof RequestMeta.Type

/** `RequestMeta` as a result that obtained nothing of its own gives it, described for the document. */
export const requestMetaAlone = described(
  RequestMeta,
  "The request's id alone, since the request obtained nothing of its own"
)
