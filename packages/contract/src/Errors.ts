// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { BlockVerdict } from "./Common.ts"
import { FetchData } from "./FetchData.ts"

/**
 * The most characters, as JavaScript counts a string's length, of a script's
 * own text that a `scriptError` holds: 16,384. What a script throws, or its
 * code's `SyntaxError`, can be as long as the script makes it, so a longer
 * text is cut there and a line after it says how many characters were left
 * out (`cutScriptError`).
 */
export const maxScriptErrorLength = 16_384

/**
 * `text` as a `scriptError` holds it: whole within `maxScriptErrorLength`,
 * otherwise its first characters up to that length, one fewer where the cut
 * would split a character in two, and then a line that says how many more
 * were left out.
 */
export const cutScriptError = (text: string): string => {
  if (text.length <= maxScriptErrorLength) return text
  const last = text.charCodeAt(maxScriptErrorLength - 1)
  const next = text.charCodeAt(maxScriptErrorLength)
  // A high surrogate followed by a low one is a character the cut would split; an unpaired one is kept.
  const splits = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  const end = splits ? maxScriptErrorLength - 1 : maxScriptErrorLength
  const left = text.length - end
  return `${text.slice(0, end)}\n[cut: ${left.toLocaleString("en-US")} more ${
    left === 1 ? "character" : "characters"
  } left out]`
}

/**
 * The request itself is malformed or asks for something unsupported, or its
 * URL answers with something Xrio cannot make Formats of, such as a file to
 * download, a PDF it cannot read, or a page whose elements nest deeper than
 * Xrio reads (`maxPageDepth`), or its page does not stay on one document
 * while its Screenshot is taken.
 */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()("InvalidRequest", {
  message: Schema.String,
  /**
   * For a script's code the browser cannot read, the browser's `SyntaxError`;
   * one longer than `maxScriptErrorLength` characters is cut there, with a
   * line after it that says how many were left out. It is kept out of `message`,
   * which an Engine's traces record, since it can quote the code, and the
   * code can hold what the caller keeps secret.
   */
  scriptError: Schema.optionalKey(Schema.String)
}) {}

/** The API key is missing or wrong. */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  message: Schema.String
}) {}

/** The target is not allowed: a private network address, or robots.txt for a Crawl. */
export class ForbiddenTarget extends Schema.TaggedError<ForbiddenTarget>()("ForbiddenTarget", {
  message: Schema.String,
  url: Schema.String
}) {}

/** A resource Xrio owns, such as a job or a Named Session, does not exist. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  message: Schema.String
}) {}

/** Xrio's own limits were exceeded; retry later. */
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  message: Schema.String
}) {}

/**
 * The site refused the page: the last attempt ended blocked, challenged or on
 * a CAPTCHA, and the Retry Rules had nothing left to take, or no time or turn
 * among the Site's requests for it.
 */
export class Blocked extends Schema.TaggedError<Blocked>()("Blocked", {
  message: Schema.String,
  /** The last attempt's Verdict. */
  verdict: BlockVerdict,
  /** The HTTP status of the last attempt's response. */
  status: Schema.Int,
  /** Every attempt the Fetch made, the first included, whatever each ended with. */
  attempts: Schema.Int,
  /**
   * The last attempt's page, when the request asked for it
   * (`FetchRequest.blockedPage`): its content in the request's Formats, as a
   * result's `data` holds it, with its Screenshot when the request asked for
   * one and one was drawn: not when the response showed no page, nor when the
   * browser failed to draw it, or did not in the time the request keeps for
   * drawing, nor when the page went on to another document during each of
   * its three captures (see `FetchRequest.screenshot`), which the Engine logs. It is left out when the response, in
   * `http` Mode, was no page, such as an image, and when the page could not be
   * read into its Formats in the time the request keeps for that, or at all,
   * as one whose Formats nest past `maxPageDepth`, which the Engine logs: the error then still gives the page's status and Verdict.
   */
  page: Schema.optionalKey(FetchData)
}) {}

/**
 * The page could not be loaded: DNS, TLS, connection or proxy failure, its
 * renderer crashed, or the browser stopped answering while it set the page up.
 * A renderer that crashes after the page has loaded, as during an action,
 * fails the Fetch this way too, with `PAGE_CRASHED`, but while a refused page
 * asked for with `blockedPage` is drawn: the Fetch then ends `Blocked`, its
 * page without a Screenshot.
 */
export class NavigationFailed extends Schema.TaggedError<NavigationFailed>()("NavigationFailed", {
  message: Schema.String,
  /**
   * The browser's network error name, such as `ERR_NAME_NOT_RESOLVED`;
   * `PAGE_CRASHED` when the page's renderer crashed; or `TARGET_NOT_SET_UP`
   * when the browser failed to set up the page, one of its frames or one of
   * its workers, or took too long, as when it stops answering, and the page
   * is closed rather than run without its set-up.
   */
  reason: Schema.String
}) {}

/** The request did not finish within its time limit. */
export class Timeout extends Schema.TaggedError<Timeout>()("Timeout", {
  message: Schema.String,
  timeoutMs: Schema.Int
}) {}

/**
 * One of the request's actions could not be carried out on the page: its
 * element was not there, had no box to aim at, or was in a frame the action
 * cannot reach; a script threw, or returned a value JSON cannot hold or one
 * too large; or the page the request asks for is a PDF, whose text no action
 * reaches, and the first action fails before any runs. A selector the browser
 * cannot read, and a script's code that is no function body, are
 * `InvalidRequest` instead, and an action that runs out of time is `Timeout`.
 */
export class ActionFailed extends Schema.TaggedError<ActionFailed>()("ActionFailed", {
  message: Schema.String,
  /** The action's place in the request's `actions`, from 0. */
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * For a script that threw, what it threw as the browser describes it: an
   * error with its stack, when it has one, whose line numbers are those of the
   * script's `code`, and any other value as its JSON or its text. For a value
   * JSON cannot hold, why: the text of what `JSON.stringify` threw, without a
   * stack, as for a cycle, a BigInt or a `toJSON` of the script's that throws,
   * or, when turning what it threw into text throws, a sentence that says so;
   * or Xrio's own, for a value nested too deep or JSON it cannot read, as for a
   * number past JavaScript's range. A text longer than
   * `maxScriptErrorLength` characters is cut there, with a line after it
   * that says how many were left out. It is kept out of `message`, which an
   * Engine's traces record, since it can hold anything the script or the page
   * held.
   */
  scriptError: Schema.optionalKey(Schema.String)
}) {}

/** The LLM could not produce output that matches the requested schema. */
export class ExtractionFailed extends Schema.TaggedError<ExtractionFailed>()("ExtractionFailed", {
  message: Schema.String
}) {}

/** An unexpected failure inside Xrio. */
export class Internal extends Schema.TaggedError<Internal>()("Internal", {
  message: Schema.String
}) {}

/** Every error an Xrio operation can fail with. */
export const XrioError = Schema.Union([
  InvalidRequest,
  Unauthorized,
  ForbiddenTarget,
  NotFound,
  RateLimited,
  Blocked,
  NavigationFailed,
  Timeout,
  ActionFailed,
  ExtractionFailed,
  Internal
])
export type XrioError = typeof XrioError.Type

/** The `type` of an error on the wire. */
export const ErrorType = Schema.Literals([
  "invalid_request",
  "unauthorized",
  "forbidden_target",
  "not_found",
  "rate_limited",
  "blocked",
  "navigation_failed",
  "timeout",
  "action_failed",
  "extraction_failed",
  "internal"
])
export type ErrorType = typeof ErrorType.Type

interface ErrorInfo {
  readonly type: ErrorType
  /** The HTTP status the REST API answers with. */
  readonly status: number
  /** Whether the same request may succeed if sent again. */
  readonly retryable: boolean
}

/** Wire type, HTTP status and retryability of every error. */
export const errorInfo: { readonly [Tag in XrioError["_tag"]]: ErrorInfo } = {
  InvalidRequest: { type: "invalid_request", status: 400, retryable: false },
  Unauthorized: { type: "unauthorized", status: 401, retryable: false },
  ForbiddenTarget: { type: "forbidden_target", status: 403, retryable: false },
  NotFound: { type: "not_found", status: 404, retryable: false },
  RateLimited: { type: "rate_limited", status: 429, retryable: true },
  Blocked: { type: "blocked", status: 502, retryable: true },
  NavigationFailed: { type: "navigation_failed", status: 502, retryable: true },
  Timeout: { type: "timeout", status: 504, retryable: true },
  ActionFailed: { type: "action_failed", status: 422, retryable: false },
  ExtractionFailed: { type: "extraction_failed", status: 502, retryable: false },
  Internal: { type: "internal", status: 500, retryable: false }
}

/**
 * An error as every interface reports it: its wire type, its message, whether
 * the same request may succeed if sent again, the request's id, and the
 * error's other fields as `details`.
 */
export const ErrorReport = Schema.Struct({
  type: ErrorType,
  message: Schema.String,
  retryable: Schema.Boolean,
  requestId: Schema.optionalKey(Schema.String),
  details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})
export type ErrorReport = typeof ErrorReport.Type

/** An error as the response to a request: `{ "error": { ... } }`. */
export const ErrorBody = Schema.Struct({ error: ErrorReport })
export type ErrorBody = typeof ErrorBody.Type

const encodeError = Schema.encodeSync(XrioError)

/** Turns an error into its wire form. Fields beyond the message become `details`. */
export const toErrorReport = (error: XrioError, requestId?: string): ErrorReport => {
  // Encoding through the schema yields a plain object holding exactly the
  // declared fields; error instances themselves also carry a stack and are
  // iterable, so they must not be spread directly.
  const { _tag, message, ...details } = encodeError(error)
  const info = errorInfo[_tag]
  return {
    type: info.type,
    message,
    retryable: info.retryable,
    ...(requestId === undefined ? {} : { requestId }),
    ...(Object.keys(details).length === 0 ? {} : { details })
  }
}

/** Turns an error into the response to its request. */
export const toErrorBody = (error: XrioError, requestId?: string): ErrorBody => ({
  error: toErrorReport(error, requestId)
})
