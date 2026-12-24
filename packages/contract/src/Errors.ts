// SPDX-License-Identifier: MIT
import { type Effect, Schema } from "effect"
import { BlockVerdict, RequestId } from "./Common.ts"
import { cutAt, leftOut } from "./Cut.ts"
import { FetchData } from "./FetchData.ts"
import { FailureMeta } from "./FetchMeta.ts"
import { described } from "./Field.ts"

/**
 * The most characters, as JavaScript counts a string's length, of a script's
 * own text that a `scriptError` holds: 16,384. What a script throws, or its
 * code's `SyntaxError`, can be as long as the script makes it, so a longer
 * text is cut there and a line after it says how many characters were left
 * out (`cutScriptError`).
 */
export const maxScriptErrorLength = 16_384

/**
 * `text` as a `scriptError` holds it: whole within `maxScriptErrorLength`
 * characters, otherwise cut to its first characters up to that length, one
 * fewer where the cut would split a character in two, and then a line that
 * says how many more were left out.
 */
export const cutScriptError = (text: string): string => {
  const { kept, left } = cutAt(text, maxScriptErrorLength)
  return left === 0 ? text : `${kept}\n${leftOut(left)}`
}

/**
 * The field of each error a Fetch can end with after one of its attempts
 * began: how that Fetch ran and what it cost, which every interface reports
 * beside the error rather than in its `details` (`toErrorBody`). An error of
 * a request refused before any attempt began has none.
 */
const afterAttempts = { meta: Schema.optionalKey(FailureMeta) }

/**
 * The request itself is malformed or asks for something unsupported, or its
 * URL answers with something Xrio cannot make Formats of, such as a file to
 * download, a PDF it cannot read (one that needs a password, is too damaged,
 * or takes more memory to read than its reader has), a page whose elements
 * nest deeper than Xrio reads (`maxPageDepth`) or that makes more elements
 * than Xrio reads for its length (`maxPageElements`), a page whose Formats
 * would be longer than one result holds, or an HTML page too long or too
 * large to read (`maxFormatsLength`), or one that does not stay on one
 * document while its Screenshot is taken, or whose Screenshot is longer
 * than one may be (`maxScreenshotLength`), or would take its request of
 * several URLs past what their Screenshots may take together, or its
 * response past one string (`maxScreenshotsLength`), or a response whose
 * `Content-Length` is longer than the Engine reads of one response (100 MiB
 * unless its settings say otherwise), or whose body is once its content
 * encoding is undone, which is failed without being kept. The bound is on a
 * body the Engine reads whole: in `http` Mode, every page's; in a browser
 * Mode, `headless` or `headed`, one that may be a PDF, sent without a type,
 * with an unknown one, or as a PDF, or as a file to save whose first bytes
 * are a PDF's. A response past the bound ends the Fetch with this error,
 * whose message names the bound; the request's `actions` give the cases.
 * The browser itself loads any other, such
 * as an HTML document, and a file to download that is no PDF is the request's
 * `InvalidRequest` as a file, or, after an action, leaves the page where it
 * was. One read to be given to the browser, sent without a type, with an
 * unknown one, or as a PDF the browser shows, within the bound but longer
 * than 72 MiB, which a browser Mode cannot give the browser, may be read as
 * `http` Mode reads it instead (see `Meta.mode`, and the request's `actions`
 * for when). A PDF the browser would save is never given to it, and stays a
 * browser Mode's. A wait condition that cannot be checked on such a page
 * is this error too, as the request's `waitFor` says.
 *
 * In a browser Mode, the page's own HTML, as the browser built it, which the
 * Engine reads whole for its Verdict, its Formats and a wait for its text,
 * comes in one answer of the browser's, the HTML written as JSON, where
 * every UTF-16 code unit outside ASCII takes six bytes, as Chrome for
 * Testing 156 measured. That answer is read up to the longest that can hold
 * an HTML Xrio parses (`maxFormatsLength`), six bytes a code unit, about 192
 * MiB: one longer is longer than Xrio parses, so its Fetch ends with this
 * error, as for such a page, none of it kept past that. The refusal comes
 * once the answer has ended and, for the read of the Verdict and Formats,
 * the browser has answered that the page is still on that document; a
 * browser that stops partway through the answer, or does not answer that
 * check, holds the read to its time, as for an answer that never comes. A
 * document that replaces a refused page the error carries
 * (`FetchRequest.blockedPage`) while its Screenshot is drawn, and is longer
 * than that, leaves that refusal `Blocked` without its Screenshot, as any
 * failure of such a document does (see `Blocked.page`).
 */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()("InvalidRequest", {
  message: Schema.String,
  /**
   * For a script's code the browser cannot read, the browser's `SyntaxError`,
   * or its `RangeError` for code nested deeper than its parser's stack holds;
   * one longer than `maxScriptErrorLength` characters is cut there, with a
   * line after it that says how many were left out. It is kept out of `message`,
   * which an Engine's traces record, since it can quote the code, and the
   * code can hold what the caller keeps secret.
   */
  scriptError: Schema.optionalKey(Schema.String),
  ...afterAttempts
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
 * What the document says of `blocked` (`Blocked`): which attempt a Fetch's
 * Verdict, status and page are of, when the Fetch's last attempt had no
 * response of the site's, as `Blocked` says; and what a Search's own
 * `blocked` gives.
 */
export const blockedDescription =
  "The site refused the page. Of a Fetch, the page of a Fetch of several URLs or a Batch, or a page a Search, a Map " +
  "or a Crawl fetches: the last attempt the site sent a response to ended blocked, challenged or on a CAPTCHA, and the " +
  "Retry Rules had nothing left to take, or no time or turn among the Site's requests for it. The details' verdict " +
  "and status, and the refused page the error carries unless blockedPage is false, are that attempt's, also when the last attempt is a later one " +
  "the Engine had seen no response of the site's to when its time for the site's answer ran out, whether that time " +
  "ran out or the attempt after it did not begin, with no Session prepared or no time or turn left among the " +
  "Site's requests; attempts the network or the browser failed may come between the two, and one that is itself " +
  "the last attempt leaves the Fetch ending with its own failure. Attempts, and the meta beside the error, count to " +
  "the last attempt that began. An attempt the site sent nothing to, as one the network or the browser failed before " +
  "any response came, does not count as answered; one that got a response, a redirect's included, does, however it " +
  "ended. A redirect counts only when the network received it in that attempt: one the browser made itself, as to " +
  "upgrade a request to HTTPS, or took from its cache, does not. Of a Search, a results page it read first as the " +
  "server sent it, in http mode, that the site refused or that did not answer its query is fetched once more as a " +
  "browser builds it, as is a page a browser built that did not answer its query. Only a Search that names no " +
  "backend, neither its request nor the Engine's settings naming one, does otherwise with a first results page " +
  "read so that answers another query: it ends that backend's try with blocked at once, with no page a browser " +
  "builds. The Search then ends with " +
  "blocked when the site refused the page a browser built, as a Fetch does, or when the page fetched once more " +
  "did not answer its query either: its status is then that page's, and its attempts those of every page fetched " +
  "for it. When the site refused the page as the server sent it, and its limits, as that refusal's Retry-After, " +
  "hold the page a browser builds past the Search's time, so that it gets no attempt, the Search ends with that " +
  "refusal. A Search that ends so on the Engine's own backend, neither its request nor the Engine's settings " +
  "naming one, is tried once more on the next backend, and ends as it does there"

/**
 * The site refused the page: the last attempt the site sent a response to
 * ended blocked, challenged or on a CAPTCHA, and the Retry Rules had nothing
 * left to take, or no time or turn among the Site's requests for it. That
 * attempt is the last, unless the last attempt is a later one the Engine
 * had seen no response of the site's to when its time for the site's answer
 * ran out, whether that time ran out or the attempt after it did not begin.
 * Such an attempt learned nothing of the page, so the refusal stands as that
 * earlier attempt read it; attempts the network or the browser failed may
 * come between the two, and one that is itself the last attempt leaves the
 * Fetch ending with its own failure (`blockedDescription`). A Search also
 * ends with it when its results page did not answer its query, as
 * `blockedDescription` says.
 */
export class Blocked extends Schema.TaggedError<Blocked>()("Blocked", {
  message: Schema.String,
  /**
   * Of a Fetch, the Verdict of the last attempt the site sent a response to;
   * of a Search's own, `blocked` (`blockedDescription`).
   */
  verdict: BlockVerdict,
  /**
   * Of a Fetch, the HTTP status of that attempt's response; of a Search's
   * own, the last results page's.
   */
  status: Schema.Int,
  /**
   * Of a Fetch, every attempt it made, the first included, whatever each
   * ended with, to the last that began: an attempt the site sent no response
   * to before the request's time ran out among them. Of a Search, the
   * attempts of every Fetch of the results page it ended on, the page read
   * first as the server sent it included, whether the site refused the last
   * of them or none of them answered the query.
   */
  attempts: Schema.Int,
  /**
   * The page of the last attempt the site sent a response to, unless the request set
   * `FetchRequest.blockedPage` to `false`: what the site answered in place of
   * the page asked for, never the page's content, in the request's Formats, as a
   * result's `data` holds it, with its Screenshot when the request asked for
   * one and one was drawn: not when the response showed no page, nor when the
   * browser failed to draw it, or did not in the time the request keeps for
   * drawing, nor when the page went on to another document during each of
   * its three captures (see `FetchRequest.screenshot`), or to one that could
   * not be read, as one whose HTML is longer than Xrio parses (see
   * `InvalidRequest`), which the Engine logs, nor when the one drawn is
   * longer than one may be (`maxScreenshotLength`), or would take its request
   * of several URLs past what their Screenshots may take together, or its
   * response past one string (`maxScreenshotsLength`). It is left out when the response, in
   * `http` Mode, was no page, such as an image, and when the page could not be
   * read into its Formats in the time the request keeps for that, or at all,
   * as one whose Formats nest past `maxPageDepth` or pass `maxFormatsLength`, which the Engine logs: the error then still gives the page's status and Verdict.
   */
  page: Schema.optionalKey(FetchData),
  ...afterAttempts
}) {}

/**
 * The page could not be loaded: DNS, TLS, connection or proxy failure, its
 * renderer crashed, or setting the page up failed, as when the browser
 * refused one of its commands; or, for a Map, the robots.txt of its start URL's origin could not be read.
 * A page that loads and then goes on by itself, as its script sends it, to
 * an address the browser cannot load fails this way too, with that
 * address's error: the browser shows its own error page there, which holds
 * nothing of the site's. Its Verdict is `error`, which the Retry Rules act on.
 * A renderer that crashes after the page has loaded, as during an action,
 * fails the Fetch this way too, with `PAGE_CRASHED`, but while a refused page
 * the error carries (`blockedPage`) is drawn: the Fetch then ends `Blocked`, its
 * page without a Screenshot.
 */
export class NavigationFailed extends Schema.TaggedError<NavigationFailed>()("NavigationFailed", {
  message: Schema.String,
  /**
   * The browser's network error name, such as `ERR_NAME_NOT_RESOLVED`;
   * `PAGE_CRASHED` when the page's renderer crashed; or `TARGET_NOT_SET_UP`
   * when setting up the page, one of its frames or one of its workers failed,
   * as when the browser refused one of the driver's commands, and the page is
   * closed rather than run without its set-up; or
   * `ROBOTS_TXT_UNREACHABLE` (`robotsTxtUnreachable`) when a robots.txt the
   * request had to read could not be, as when its server answers with a 5xx
   * status: for a Map, its start URL's origin's, and the Map loaded nothing;
   * for a Crawl's page, that of the page's origin, or of where the page led,
   * and the page was not kept.
   */
  reason: Schema.String,
  ...afterAttempts
}) {}

/**
 * The reason of the `NavigationFailed` a request ends with while a
 * robots.txt it had to read cannot be, as RFC 9309 has a crawler load
 * nothing of the origin until it can: retryable, since a later request may
 * read it.
 */
export const robotsTxtUnreachable = "ROBOTS_TXT_UNREACHABLE"

/** The request did not finish within its time limit. */
export class Timeout extends Schema.TaggedError<Timeout>()("Timeout", {
  message: Schema.String,
  timeoutMs: Schema.Int,
  ...afterAttempts
}) {}

/**
 * One of the request's actions could not be carried out on the page: its
 * element was not there, had no box to aim at, or was in a frame the action
 * cannot reach; earlier input left the page with a button or a key down
 * that the browser refused to release; a script threw, or returned a value
 * JSON cannot hold or one too large; or the page the request asks for is a PDF, whose text no action
 * reaches; or it, or one the page goes to while the actions run, by an action
 * or on its own, is a page whose body was read and that the browser could not
 * be given, as one too long to hand back; the request's `actions` give which
 * action fails. A PDF an action leads to that Chrome shows fails no action:
 * the actions after it act on Chrome's viewer. A selector the browser cannot
 * read, and a script's code it cannot read, are `InvalidRequest`
 * instead, and an action that runs out of time is `Timeout`.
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
  scriptError: Schema.optionalKey(Schema.String),
  ...afterAttempts
}) {}

/** An unexpected failure inside Xrio. */
export class Internal extends Schema.TaggedError<Internal>()("Internal", {
  message: Schema.String,
  ...afterAttempts
}) {}

/**
 * What the document says of `engine_outdated`, the error of an Engine older
 * than its state directory's database (`EngineOutdated`).
 */
export const engineOutdatedDescription =
  "This Engine is older than its state directory's database: an Engine of a newer release of xrio brought the " +
  "database to a version of its schema this one does not know, so this one reads and writes nothing more there, " +
  "and answers every request with this error until it stops, but for its proof, a challenge for its stop and its " +
  "stop, which it answers as ever so that it can be stopped. Stop this older xrio, or start it again on the newer " +
  "release. Not retryable: the same request sent to this Engine again ends the same way, while one sent to an " +
  "Engine of the newer release may succeed"

/**
 * This Engine is older than its state directory's database: an Engine of a
 * newer release, sharing the state directory, brought the database to a
 * version of its schema this one does not know. This Engine then reads and
 * writes nothing more there, so that none of the newer one's rows is
 * written over or misread, stops its own work in the background, and
 * answers every request with this error, its health check among them, but
 * for those that stop it, until it stops (`engineOutdatedDescription`).
 */
export class EngineOutdated extends Schema.TaggedError<EngineOutdated>()("EngineOutdated", {
  message: Schema.String,
  /** The version of its schema the state directory's database is at. */
  databaseVersion: described(Schema.Int, "The version of its schema the state directory's database is at"),
  /** The newest version of that schema this Engine knows. */
  knownVersion: described(Schema.Int, "The newest version of the database's schema this Engine knows")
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
  Internal,
  EngineOutdated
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
  "internal",
  "engine_outdated"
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
  Internal: { type: "internal", status: 500, retryable: false },
  EngineOutdated: { type: "engine_outdated", status: 503, retryable: false }
}

/** What an error's `type` is, as the document says it. */
export const errorTypeDescription =
  "The error's type; a response that is this error's own has the HTTP status the type gives"

/**
 * An error as every interface reports it: its wire type, its message, whether
 * the same request may succeed if sent again, the request's id, and the
 * error's other fields as `details`.
 */
export const ErrorReport = Schema.Struct({
  type: described(ErrorType, errorTypeDescription),
  message: described(Schema.String, "What went wrong, for a person to read"),
  retryable: described(Schema.Boolean, "Whether the same request may succeed if it is sent again"),
  requestId: Schema.optionalKey(RequestId),
  details: Schema.optionalKey(
    described(Schema.Record(Schema.String, Schema.Unknown), "The error's other fields, as its type gives them")
  )
})
export type ErrorReport = typeof ErrorReport.Type

/** The wire types of the errors that carry a `meta`: those a Fetch can end with after one of its attempts began. */
const typesWithMeta: ReadonlySet<ErrorType> = new Set(
  XrioError.members.flatMap((member) =>
    "meta" in member.fields ? [errorInfo[member.fields._tag.schema.literal].type] : []
  )
)

/** Whether an error of the wire type `type` can carry a `meta`: one a Fetch ends with after an attempt began. */
export const carriesMeta = (type: ErrorType): boolean => typesWithMeta.has(type)

/**
 * Refuses a response that gives a `meta` beside an error no Fetch ends with
 * after an attempt began, such as `forbidden_target`, which would count an
 * attempt that never was: for `ErrorBody` and every response that holds one.
 */
export const metaOnlyAfterAttempts = () =>
  Schema.makeFilter((body: { readonly error: ErrorReport; readonly meta?: FailureMeta }) =>
    body.meta === undefined || carriesMeta(body.error.type)
      ? undefined
      : `Expected no meta beside a ${body.error.type} error, which a Fetch ends with only before any attempt began`
  )

/**
 * An error as the response to a request: `{ "error": { ... } }`, and, for a
 * Fetch that ended with it after at least one of its attempts began, how that
 * Fetch ran and what it cost beside it, `{ "error": { ... }, "meta": { ... } }`,
 * as a result's `meta` sits beside its `data`.
 */
export const ErrorBody = Schema.Struct({
  error: described(ErrorReport, "The error"),
  meta: Schema.optionalKey(
    described(FailureMeta, "How the Fetch ran, when it ended with the error once one of its attempts began")
  )
}).check(
  metaOnlyAfterAttempts()
)
export type ErrorBody = typeof ErrorBody.Type

const encodeError = Schema.encodeSync(XrioError)
const decodeFailureMeta = Schema.decodeSync(FailureMeta)
const encodeFailureMeta = Schema.encodeSync(FailureMeta)
const decodeError = Schema.decodeUnknownEffect(XrioError)

/** An error's fields as its schema encodes them, with the `meta` that only some errors have. */
type EncodedError = typeof XrioError.Encoded & { readonly meta?: typeof FailureMeta.Encoded }

/**
 * Turns an error into its wire form. Fields beyond the message become
 * `details`, but for its `meta`, which is not about the error but about the
 * Fetch that ended with it, and which `toErrorBody` puts beside it.
 */
export const toErrorReport = (error: XrioError, requestId?: string): ErrorReport => toErrorBody(error, requestId).error

/** Turns an error into the response to its request, with its `meta` beside it when it has one. */
export const toErrorBody = (error: XrioError, requestId?: string): ErrorBody => {
  // Encoding through the schema yields a plain object holding exactly the
  // declared fields; error instances themselves also carry a stack and are
  // iterable, so they must not be spread directly.
  const encoded: EncodedError = encodeError(error)
  const { _tag, message, meta: encodedMeta, ...details } = encoded
  // Read back from its encoding, so that it holds only the fields its schema declares.
  const meta = encodedMeta === undefined ? undefined : decodeFailureMeta(encodedMeta)
  const info = errorInfo[_tag]
  return {
    error: {
      type: info.type,
      message,
      retryable: info.retryable,
      ...(requestId === undefined ? {} : { requestId }),
      ...(Object.keys(details).length === 0 ? {} : { details })
    },
    ...(meta === undefined ? {} : { meta })
  }
}

/** Each error's tag, by the wire type `errorInfo` gives it. */
const tagOfType: ReadonlyMap<ErrorType, XrioError["_tag"]> = new Map(
  XrioError.members.map((
    member
  ) => [errorInfo[member.fields._tag.schema.literal].type, member.fields._tag.schema.literal])
)

/**
 * The error a response to a request reports, as it was before `toErrorBody`
 * made the response of it: the error of the report's wire type, with its
 * message, its `details` as its other fields, and the `meta` beside it, so
 * that a client of an interface fails with the error the Engine failed with.
 * The report's `retryable` and `requestId` are the response's, not the
 * error's, and are left out, as is a `meta` among the details, since a
 * Fetch's `meta` is the one beside the error. A report whose `details` its
 * type's error does not take, as one that lacks a field the error needs,
 * fails with the schema's error; a field it does not declare is left out.
 */
export const fromErrorBody = (body: ErrorBody): Effect.Effect<XrioError, Schema.SchemaError> =>
  decodeError({
    // A Fetch's meta is beside the error, never among its details, where `toErrorBody` never puts it.
    ...Object.fromEntries(Object.entries(body.error.details ?? {}).filter(([field]) => field !== "meta")),
    _tag: tagOfType.get(body.error.type),
    message: body.error.message,
    ...(body.meta === undefined ? {} : { meta: encodeFailureMeta(body.meta) })
  })
