// SPDX-License-Identifier: MIT
import { Record, Schema, SchemaTransformation } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import {
  Batch,
  BatchEvent,
  BatchPart,
  BatchPartRequest,
  BatchRequest,
  BatchResponse,
  maxBatchPageRequestBytes,
  maxBatchPartBytes,
  maxBatchUrls
} from "./Batch.ts"
import { RequestMeta, requestMetaAlone } from "./Common.ts"
import { Crawl, CrawlEvent, CrawlPart, CrawlRequest, CrawlResponse, maxCrawlLimit } from "./Crawl.ts"
import { EngineDescriptionResponse } from "./Engine.ts"
import { engineKeyForm } from "./EngineKey.ts"
import {
  engineChallengeMs,
  EngineChallengeResponse,
  EngineProofRequest,
  EngineProofResponse,
  EngineStopRequest,
  EngineStopResponse,
  maxEngineRequestBytes
} from "./EngineProof.ts"
import {
  blockedDescription,
  carriesMeta,
  engineOutdatedDescription,
  ErrorBody,
  errorInfo,
  ErrorReport,
  errorTypeDescription,
  type XrioError
} from "./Errors.ts"
import { FetchRequest, FetchResponse, FetchUrlsRequest, FetchUrlsResponse, maxFetchUrls } from "./Fetch.ts"
import { described } from "./Field.ts"
import { HealthResponse } from "./Health.ts"
import { JobEnded, JobId } from "./Job.ts"
import { type Resolve, withoutUndefined, withoutUndefinedWithin } from "./JsonSchemas.ts"
import { MapRequest, MapResponse } from "./Map.ts"
import { PlaybookResetResponse, PlaybookResponse, SiteName } from "./Playbook.ts"
import { SearchRequest, SearchResponse } from "./Search.ts"

/**
 * The response for an error of the kind `tag`: `ErrorBody` with that kind's
 * wire type, and a `meta` only for a kind that can carry one, at the HTTP
 * status `errorInfo` gives it. One for each kind, so that the OpenAPI
 * document lists each status with the errors it carries, and so that a
 * response is written at its own error's status. A kind whose type alone
 * does not say what the caller is to do carries its description
 * (`errorDescriptions`).
 */
const makeErrorResponse = (tag: XrioError["_tag"]) => {
  const { status, type } = errorInfo[tag]
  const error = described(
    Schema.Struct({ ...ErrorReport.fields, type: described(Schema.Literal(type), errorTypeDescription) }),
    "The error"
  )
  const body = carriesMeta(type) ? Schema.Struct({ error, meta: ErrorBody.fields.meta }) : Schema.Struct({ error })
  const description = errorDescriptions[tag]
  return body.pipe(
    HttpApiSchema.status(status),
    (schema) => schema.annotate({ identifier: `${tag}Error`, ...(description === undefined ? {} : { description }) })
  )
}

/**
 * What the document says of a kind of error whose type alone does not say
 * what its caller is to do, or which attempt its details are of.
 */
const errorDescriptions: { readonly [Tag in XrioError["_tag"]]?: string } = {
  Blocked: blockedDescription,
  EngineOutdated: engineOutdatedDescription
}

/**
 * Each kind's response (`makeErrorResponse`), made once, so that every
 * operation that ends with a kind has the same schema for it: the document
 * names one schema once, and a second schema of the same name would be
 * written as another component, under that name with a number after it.
 */
const errorResponses = Record.map(errorInfo, (_, tag) => makeErrorResponse(tag))

/** The response for an error of the kind `tag`, the one every operation that ends with it shares. */
const errorResponse = (tag: XrioError["_tag"]) => errorResponses[tag]

/**
 * The errors a request to stop the Engine can end with: its proof, a
 * challenge for its stop, and its stop. `unauthorized` without the Engine's
 * key, `invalid_request` for a request that does not decode, as one with a
 * field the operation does not take, and `internal`. Never
 * `engine_outdated`: an Engine older than its database still answers them,
 * so that it can be stopped.
 */
const toStopTheEngine = [errorResponse("Unauthorized"), errorResponse("InvalidRequest"), errorResponse("Internal")]

/**
 * The errors every other request can end with, before or apart from its
 * operation: those of a request to stop the Engine, and `engine_outdated`
 * once the Engine has found its database at a newer release's version.
 */
const everyRequest = [...toStopTheEngine, errorResponse("EngineOutdated")]

/** The errors a request about a job can end with: those of every request, and `not_found` for a job there is not. */
const aboutAJob = [...everyRequest, errorResponse("NotFound")]

/** A pattern's digit from `low` to `high`. */
const digitFrom = (low: number, high: number) => low === high ? String(low) : `[${low}-${high}]`

/** A pattern's `count` digits of any value. */
const anyDigits = (count: number) => count === 0 ? "" : count === 1 ? "[0-9]" : `[0-9]{${count}}`

/**
 * The source of a regular expression that takes a natural number written in
 * decimal digits with no leading zero, of at most `bound`, which must be
 * written the same way: every number with fewer digits than `bound`; for
 * each position where `bound`'s digit can be lowered, every number with
 * `bound`'s digits before that position, a lower digit there, and any
 * digits after; and `bound` itself. So a pattern can hold a bound on a
 * number that a string carries, as a header does, where a JSON Schema's own
 * `maximum` holds only for a number.
 */
const naturalUpToPattern = (bound: string) => {
  const shorter = bound.length === 1 ? [] : [`[1-9][0-9]{0,${bound.length - 2}}`]
  const asLong = bound.split("").flatMap((digit, index) => {
    const lowest = index === 0 ? 1 : 0
    if (Number(digit) <= lowest) return []
    return [`${bound.slice(0, index)}${digitFrom(lowest, Number(digit) - 1)}${anyDigits(bound.length - index - 1)}`]
  })
  return `^(0|${[...shorter, ...asLong, bound].join("|")})$`
}

/**
 * The id of the last event a follower saw, as `Last-Event-ID` gives it: an
 * event's sequence, as `JobServerEvent` writes it, a natural number of at
 * most `Number.MAX_SAFE_INTEGER` in decimal digits, decoded to that number.
 * The digits' pattern holds the bound, and is the document's too, so that a
 * client reads there exactly what the Engine takes: Effect writes a pattern
 * into a JSON Schema only from a regular expression with the `u` flag.
 */
export const LastEventId = Schema.String.check(
  Schema.isPattern(new RegExp(naturalUpToPattern(String(Number.MAX_SAFE_INTEGER)), "u"), {
    message: `Expected an event's id, a whole number of at most ${Number.MAX_SAFE_INTEGER}`
  })
).pipe(Schema.decodeTo(Schema.Natural, SchemaTransformation.numberFromString))

/**
 * A Crawl's events but its end, which is a `jobEnded` (`JobEnded`), as every
 * kind's but a Batch's is, in the order the contract gives them.
 */
const [CrawlPageEnded, CrawlWaiting, CrawlResumed] = CrawlEvent.members

/** A job's id, as the path names it. */
const jobParams = { id: described(JobId, "The job's id, as its submission gave it") }

/**
 * A job as the job routes answer about it, of any kind, its `kind` telling
 * which: a Batch or a Crawl. A kind added later joins this union, and its
 * routes stay these.
 */
export const Job = Schema.Union([Batch, Crawl])
export type Job = typeof Job.Type

/**
 * The answer to a read of a job, or to its cancel: the job, of its kind, as
 * it then stands in `data`, and in `meta` the request's id alone. A Batch's
 * is a `BatchResponse`, and a Crawl's a `CrawlResponse`.
 */
export const JobResponse = Schema.Struct({
  data: described(Job, "The job, of its kind, as it then stands"),
  meta: requestMetaAlone
})
export type JobResponse = typeof JobResponse.Type

/**
 * A part of a job's pages, of any kind, its `kind` telling which: a Batch's
 * or a Crawl's. A kind added later joins this union.
 */
export const JobPart = Schema.Union([BatchPart, CrawlPart])
export type JobPart = typeof JobPart.Type

/** The answer to a read of a part of a job's pages: the part in `data`, and in `meta` the request's id alone. */
export const JobPartResponse = Schema.Struct({
  data: described(JobPart, "A part of the job's pages, its kind named"),
  meta: requestMetaAlone
})
export type JobPartResponse = typeof JobPartResponse.Type

/**
 * A step of a job's progress, of any kind, each told by its `type`: a
 * Batch's events, a Crawl's, and the end of a job of any kind but a Batch,
 * `jobEnded`, which a Crawl ends with too and the job routes' stream gives
 * for a kind a follower may not know.
 */
export const JobEvent = Schema.Union([...BatchEvent.members, CrawlPageEnded, CrawlWaiting, CrawlResumed, JobEnded])
export type JobEvent = typeof JobEvent.Type

/**
 * One step of a job's progress as its stream of events carries it, a result
 * as every other: the `JobEvent` in `data`, and in `meta` the id of the
 * request that follows the job.
 */
export const JobEventResponse = Schema.Struct({
  data: described(JobEvent, "The event"),
  meta: described(RequestMeta, "The id of the request that follows the job")
})
export type JobEventResponse = typeof JobEventResponse.Type

/** Whether `event` is its job's end, the last event a follow of it gives: a Batch's `batchEnded`, or `jobEnded`. */
export const isJobEnd = (event: { readonly type: string }): boolean =>
  event.type === "batchEnded" || event.type === JobEnded.fields.type.literal

/**
 * A job's progress as server-sent events: each `JobEvent` as an event named
 * by its `type`, its `sequence` as the event's id, and its
 * `JobEventResponse`, as JSON, as its data. A follower that sends its last
 * event's id back in `Last-Event-ID`, as a browser's `EventSource` does when
 * it reconnects, gets the events after it. The stream of a job that has
 * ended ends with its end, a Batch's `batchEnded` or any other kind's
 * `jobEnded` (`isJobEnd`), sent again under its own id to a follower whose
 * `Last-Event-ID` is at it or past it, unless it fails, so that a stream
 * that closes with neither its end nor `failed` was cut, and is followed
 * again. A follower stops on either, as an `EventSource` page does by
 * calling `close()`, which would otherwise reconnect and get the end again;
 * and it takes the end as the end before it drops an event whose id it has
 * seen. A stream that fails once it has begun, as when the job cannot be
 * read, ends with one event named `failed`, whose data is the error's
 * `ErrorBody`, and no id: a name apart from the `error` a browser's
 * `EventSource` gives its own connection's failures.
 */
export const JobServerEvent = Schema.Union([
  Schema.Struct({
    id: described(Schema.String, "The event's sequence, which Last-Event-ID takes back to follow on after it"),
    event: described(
      Schema.Literals(JobEvent.members.map((member) => member.fields.type.literal)),
      "The event's type"
    ),
    data: described(Schema.fromJsonString(Schema.toCodecJson(JobEventResponse)), "The event, as JSON")
  }),
  Schema.Struct({
    event: described(Schema.Literal("failed"), "The stream failed once it had begun, and ends"),
    data: described(Schema.fromJsonString(Schema.toCodecJson(ErrorBody)), "The error, as JSON")
  })
])
export type JobServerEvent = typeof JobServerEvent.Type

/** A job's progress event, followed under `meta`, as a server-sent event (`JobServerEvent`). */
export const toServerEvent = (event: JobEvent, meta: RequestMeta): JobServerEvent => ({
  id: String(event.sequence),
  event: event.type,
  data: { data: event, meta }
})

/** The error that ends a stream of a job's events as a server-sent event (`JobServerEvent`). */
export const toServerErrorEvent = (error: ErrorBody): JobServerEvent => ({ event: "failed", data: error })

/**
 * How often a stream of server-sent events writes a comment, events or not,
 * which a client ignores, so that a proxy or a client that closes a quiet
 * connection keeps it while a job is quiet.
 */
export const serverEventsKeepAliveMs = 15_000

/** How a stream of a job's events ends, as the document says it. */
const eventsEnd =
  "A stream of a job that has ended ends with its end: a Batch's batchEnded, and jobEnded for a job of any other kind, of today or added later. The end is sent again under its own id to a follower whose Last-Event-ID is at it or past it. A stream that fails once begun, as when the job cannot be read, ends with failed instead. A stream that closes with neither its end nor failed was cut, and is followed again with Last-Event-ID. A follower stops on batchEnded, jobEnded or failed, as a browser's EventSource page does by calling close(), and takes the end as the end before it drops an event whose id it has seen."

/**
 * The most bytes the body of one request to the REST API takes: 64 MiB, four
 * times the most one page's request of a Batch takes as the Batch keeps it
 * (`maxBatchPageRequestBytes`). A Batch of 10,000 URLs, the most one takes,
 * then holds about 5 KB of URL for each beside options as long as one page's
 * request may be; a longer one is submitted as several Batches. A longer body
 * is refused with `invalid_request` once the Engine has read that much of
 * it, so that no request makes the Engine hold more.
 */
export const maxRequestBodyBytes = 4 * maxBatchPageRequestBytes

/** What the document says of a body's bound (`maxRequestBodyBytes`). */
const bodyBound = `The body is JSON of at most ${
  maxRequestBodyBytes.toLocaleString("en-US")
} bytes; a longer one is refused with invalid_request.`

/** The path the Engine serves its OpenAPI document at. */
export const openApiPath = "/openapi.json"

/** The path of the Engine's proof that it holds the key file's key, which it answers without a key. */
export const engineProofPath = "/v1/engine/proof"

/** How long a challenge for a stop is taken, in seconds, for the document. */
const challengeSeconds = engineChallengeMs / 1_000

/** What the document says of the body of a request served without a key. */
const engineRequestBound = `Its body is read up to ${maxEngineRequestBytes.toLocaleString("en-US")} bytes.`

/** The path of a challenge the Engine gives for one request to stop it, which it answers without a key. */
export const engineChallengePath = "/v1/engine/challenge"

/** The path of the Engine's stop by request, which carries a digest made with the key file's key, and no key. */
export const engineStopPath = "/v1/engine/stop"

/**
 * The scheme each `unauthorized` answer of the Engine's proof, its challenge
 * for a stop and its stop names in `WWW-Authenticate`, as RFC 9110 asks of
 * every `401`: the Engine's own, for the clients of its own machine, which
 * show they hold the key file's key by digests keyed with it and send no key.
 * Every other route's `401` names `Bearer`, which these three do not take.
 */
export const engineLocalScheme = "XrioLocal"

/** The scheme every other route's `401` names in `WWW-Authenticate`: the key, as `Authorization: Bearer <key>`. */
export const bearerScheme = "Bearer"

/** What the document says of the refusals of a request served without a key. */
const engineLocalRefusal = `A refusal with unauthorized names the scheme ${engineLocalScheme} in WWW-Authenticate, `
  + "the Engine's own for the clients of its machine, not Bearer, which this route does not take. From an address "
  + "off loopback, no credential changes that answer."

/**
 * The Engine itself: its health, what it says of itself, its proof that it
 * holds the key file's key, a challenge for its stop, its stop, and the
 * OpenAPI document of what it serves.
 */
export class EngineGroup extends HttpApiGroup.make("engine").add(
  HttpApiEndpoint.get("health", "/v1/health", {
    success: HealthResponse,
    error: everyRequest
  }).annotate(OpenApi.Summary, "The Engine's health: it is running and takes requests"),
  HttpApiEndpoint.get("describe", "/v1/engine", {
    success: EngineDescriptionResponse,
    error: everyRequest
  }).annotate(
    OpenApi.Summary,
    "What the Engine says of itself: its browser and its release check's state, to any request the key lets "
      + "through; and the settings it runs with, only to a request on loopback with the key file's key"
  ),
  HttpApiEndpoint.post("prove", engineProofPath, {
    payload: EngineProofRequest,
    success: EngineProofResponse,
    error: toStopTheEngine
  }).annotate(
    OpenApi.Summary,
    "The Engine's proof that it holds the key file's key: a keyed digest of the challenge, its process id and instance"
  ).annotate(
    OpenApi.Description,
    "Answered without a key, and only over a connection from a loopback address: from any other it is refused with "
      + "unauthorized, whatever key it carries. A client of this machine that found the Engine's record asks for it, "
      + "and takes the Engine only once the digest is the one it makes itself, over the process id and the instance's "
      + "id the record gives. "
      + engineRequestBound
      + " "
      + engineLocalRefusal
  ),
  HttpApiEndpoint.post("challenge", engineChallengePath, {
    success: EngineChallengeResponse,
    error: toStopTheEngine
  }).annotate(
    OpenApi.Summary,
    `A challenge for one request to stop the Engine, taken within ${challengeSeconds} seconds, once`
  ).annotate(
    OpenApi.Description,
    "Answered without a key, and only over a connection from a loopback address: from any other it is refused with "
      + "unauthorized. A request to stop names it, and only one whose digest holds takes it; once taken it is "
      + "refused, so that no request to stop can be sent again. The challenge says itself when it was given, with a "
      + "MAC only this instance of the Engine can make, so no number of challenges asked for after it undoes it, and "
      + "another instance refuses it. "
      + engineLocalRefusal
  ),
  HttpApiEndpoint.post("stop", engineStopPath, {
    payload: EngineStopRequest,
    success: EngineStopResponse,
    error: toStopTheEngine
  }).annotate(
    OpenApi.Summary,
    "Stop the Engine, as SIGTERM does, for a request on loopback that shows it holds the key file's key"
  ).annotate(
    OpenApi.Description,
    "It carries no key: its digest, keyed with the key file's key, of a challenge the Engine gave and the Engine's "
      + "process id and instance, as its record names them, shows its client holds the key. The Engine stops only "
      + `for one made for its own process and instance, with a challenge it gave within ${challengeSeconds} seconds `
      + "and has not taken, which it takes then, over a connection from a loopback address. A body that does not "
      + "decode is refused with invalid_request; one that does and is not taken, with unauthorized and one message, "
      + "whatever was wrong. Once taken, the Engine "
      + "answers, and once its answer is written, or its connection closed before, it takes no new request, ends or "
      + "hands back its work, closes its browsers and exits with 0. "
      + engineRequestBound
      + " "
      + engineLocalRefusal
  ),
  HttpApiEndpoint.get("openApi", openApiPath, {
    success: Schema.Record(Schema.String, Schema.Unknown),
    error: everyRequest
  }).annotate(OpenApi.Summary, "This document: the OpenAPI 3.1 description of every operation the Engine serves")
) {}

/** Fetch: one URL, or up to `maxFetchUrls`, answered within the request. */
export class FetchGroup extends HttpApiGroup.make("fetch").add(
  HttpApiEndpoint.post("fetch", "/v1/fetch", {
    payload: Schema.Union([FetchRequest, FetchUrlsRequest]),
    success: Schema.Union([FetchResponse, FetchUrlsResponse]),
    error: [
      ...everyRequest,
      errorResponse("ForbiddenTarget"),
      errorResponse("Blocked"),
      errorResponse("NavigationFailed"),
      errorResponse("Timeout"),
      errorResponse("ActionFailed")
    ]
  }).annotate(
    OpenApi.Summary,
    `Fetch one URL, given as url, or up to ${maxFetchUrls}, given as urls, and answer with each one's content or error`
  ).annotate(
    OpenApi.Description,
    `${bodyBound} A Fetch of several URLs answers each page's error in its page, but what every page shares and none `
      + "could be fetched with refuses the request as a whole with invalid_request, before any page starts: an option "
      + "the Fetcher cannot carry out, a country no Session can leave from, headed Mode where a headed Session cannot "
      + "start, an operating system no Session can present, and a referer the browser cannot send."
  )
) {}

/**
 * Search: a query's results, read from a Search Backend's results pages and
 * answered within the request. Its body is decoded by `decodeSearchRequest`,
 * which refuses a field a Search does not take.
 */
export class SearchGroup extends HttpApiGroup.make("search").add(
  HttpApiEndpoint.post("search", "/v1/search", {
    payload: SearchRequest,
    success: SearchResponse,
    error: [
      ...everyRequest,
      errorResponse("ForbiddenTarget"),
      errorResponse("Blocked"),
      errorResponse("NavigationFailed"),
      errorResponse("Timeout")
    ]
  }).annotate(
    OpenApi.Summary,
    "Search the web for a query, and answer with the results a Search Backend's results pages list"
  ).annotate(
    OpenApi.Description,
    `${bodyBound} The request may name the Search Backend to search with, and no other is tried; without one, the `
      + "Engine's settings name it, and no other is tried, or else the Engine takes its own, in which case a Search "
      + "its site refuses, whose results page cannot be read or, fetched once more, is not taken as an answer to the "
      + "query, as one with too few results for a first page or with results about something else, or whose results "
      + "page the site's limits, as a refusal's Retry-After or the Engine's own interval between its requests, hold "
      + "past the time it has left, is tried once more on another backend; where that other backend's first results "
      + "page is read without a browser, it is also asked for beside the first, but for a query whose results page on "
      + "the first shows a part only a browser's page holds, and in full, whatever the query, once half the Search's "
      + "time has passed without an answer; the first backend to answer with results about the query answers, or else "
      + "one with results about something else; before half that time, the other answers while the first still loads "
      + "only with as many results as the Search wants; once, of the Searches that name none, start on the first and "
      + "end while it is not held, the other has answered two in a row with results, in time, the first having ended "
      + "without an answer the Searcher takes about the query, but for an end on a page the site's limits held past "
      + "the time left that the site had not refused first, or not having ended yet once its page read without a "
      + "browser had been asked of its site, such Searches start on the other for ten minutes, the first then asked "
      + "beside it as the other is asked beside the first otherwise, but for a query whose first results page either "
      + "backend reads only in a browser, and one that ends there without results, but for an error of the Engine's "
      + "own, is tried once more on the first while it has time left. The answer's meta.backend names the backend that "
      + "answered. A results page the site refused is never a result. One the site refused, read first as the server "
      + "sent it, in http mode, is fetched once more as a browser builds it, in a new Session, where the site's limits "
      + "and the Search's time allow; one a browser built that the site refused ends the Search with blocked, but for "
      + "a Search that names no backend, which may then end otherwise on the other backend, as the request's backend "
      + "says."
  )
) {}

/**
 * Map: the URLs of a Site that a request's rules take, found from its
 * sitemaps and its pages' links, without the pages' content, answered within
 * the request. Its body is decoded by `decodeMapRequest`, which refuses a
 * field a Map does not take.
 */
export class MapGroup extends HttpApiGroup.make("map").add(
  HttpApiEndpoint.post("map", "/v1/map", {
    payload: MapRequest,
    success: MapResponse,
    error: [
      ...everyRequest,
      errorResponse("ForbiddenTarget"),
      errorResponse("Blocked"),
      errorResponse("NavigationFailed"),
      errorResponse("Timeout")
    ]
  }).annotate(
    OpenApi.Summary,
    "Map a Site: answer with the URLs its sitemaps list and its pages link to that the request's rules take, "
      + "without their content"
  ).annotate(
    OpenApi.Description,
    `${bodyBound} A Map answers within its request, and keeps nothing once it has answered. When its time or its `
      + "limit ends it, it answers with the URLs found by then, and data.ended says which. A start URL whose host the "
      + "Engine does not reach, as one on a private network, is refused with forbidden_target. While the robots.txt "
      + "of the start URL's origin cannot be read, unless the request ignores robots.txt, the Map loads nothing and "
      + "ends with navigation_failed, its reason ROBOTS_TXT_UNREACHABLE, which a later request may not meet; a Map "
      + "whose time ends while that robots.txt is still being read answers with no URLs, data.ended timeout. A start "
      + "page that fails ends the Map with its error, unless the Site's sitemaps gave a URL or the failure was a "
      + "redirect the request's rules refuse, which leaves its links unread as another page's failure does."
  )
) {}

/** What the document says of a read of a part of a job's pages. */
const partReadDescription =
  "The job's pages, each with its result or error once it ended: a Batch's in the order of its URLs, a Crawl's in " +
  `the order it added them, from its start URL's. Up to ${maxFetchUrls}, from the first, or after the page the ` +
  "cursor names, and the cursor to the next part while more remain. " +
  `A part holds only as many pages as keep its body within ${maxBatchPartBytes.toLocaleString("en-US")} bytes ` +
  "of JSON, and always one, so a part of large pages holds fewer; a page kept before Batches bounded one page's " +
  "request or result may pass the bound alone, in a part of its own. A Crawl that is still running may add pages " +
  "after its last part's, which a later read gives. A cursor is one a part of this job gave as its next, sent back " +
  "unchanged; one not in the form the Engine writes, one of another job, one that names the job's last page or a " +
  "later one, and a query parameter other than cursor, are refused with invalid_request."

/** Batch, a job: submitted here, then read, followed and cancelled through the job routes (`JobGroup`). */
export class BatchGroup extends HttpApiGroup.make("batch").add(
  HttpApiEndpoint.post("submit", "/v1/batch", {
    payload: BatchRequest,
    success: BatchResponse.pipe(HttpApiSchema.status(202)),
    error: everyRequest
  }).annotate(
    OpenApi.Summary,
    `Submit a Batch of up to ${maxBatchUrls.toLocaleString("en-US")} URLs as a job, and answer with it at once`
  ).annotate(OpenApi.Description, bodyBound)
) {}

/** What the document says of a Crawl's submission. */
const crawlDescription = `${bodyBound} A Crawl is a job: the answer is the Crawl as it was queued, its start URL's ` +
  "page alone, and the Crawl is read, followed and cancelled through the job routes, whose answers name its kind. " +
  "Its pages are fetched each as a Fetch of its URL with the request's other fields, in a Fresh Session of its own, " +
  "under its Site's politeness limits, and the links of each page fetched that the rules take are added as pages " +
  "of their own, each URL once, until the Crawl has limit pages. A request whose options every page would refuse, " +
  "as a Fetch's, or whose rules cannot be followed is refused with invalid_request, as is one that takes more than " +
  "one page's request or the bytes a job keeps; one the Engine's disk has too little room for is refused with " +
  "internal; none of them is queued. A request whose webhook's host is a private, loopback, link-local or " +
  "cloud-metadata address, or a name kept for private networks, as one without a dot, localhost or one under " +
  ".local, is refused with forbidden_target, as is one whose webhook is plain http, unless the Engine's own list of " +
  "webhook destinations opens it; one whose webhook's secret is not in its form is refused with invalid_request. " +
  "The webhook's host is not resolved then: a name that resolves to such an address is taken, and each try of a " +
  "delivery whose name then resolves to one is refused, a failed try. A page found, and the target of each HTTP redirect, is judged by the rules and " +
  "its origin's robots.txt before it is requested; a redirect is never followed within its page, which is skipped, " +
  "and its target is added as a page of its own where the rules take it, but for a redirect to no URL, as a " +
  "Location that does not read as one, which fails its page with navigation_failed as a Fetch of it fails, and " +
  "for a redirect whose target's origin's robots.txt cannot be read, which fails its page as below. A navigation a page starts itself, by a " +
  "script or a refresh, is judged once it has loaded, at the URL it ended on, and a page refused there is skipped " +
  "with no page added from its links. While a page's origin's robots.txt cannot be read, unless the request ignores " +
  "robots.txt, the page fails with navigation_failed, its reason ROBOTS_TXT_UNREACHABLE, as does a page that redirects " +
  "to an origin whose robots.txt cannot be read, and its links whose " +
  "origin's robots.txt cannot be read are left out. A Crawl survives the Engine stopping: a page that had ended " +
  "keeps its result, and a page whose request was in flight when the Engine stopped is fetched again from the " +
  "start, so its Site may see that request twice."

/** Crawl, a job: submitted here, then read, followed and cancelled through the job routes (`JobGroup`). */
export class CrawlGroup extends HttpApiGroup.make("crawl").add(
  HttpApiEndpoint.post("submit", "/v1/crawl", {
    payload: CrawlRequest,
    success: CrawlResponse.pipe(HttpApiSchema.status(202)),
    // `forbidden_target` for a webhook its Guard refuses.
    error: [...everyRequest, errorResponse("ForbiddenTarget")]
  }).annotate(
    OpenApi.Summary,
    `Submit a Crawl of a Site, of up to ${maxCrawlLimit.toLocaleString("en-US")} pages found by following links, ` +
      "as a job, and answer with it at once"
  ).annotate(OpenApi.Description, crawlDescription)
) {}

/**
 * The job routes, for a job of any kind: each read, followed, its pages read
 * a part at a time, and cancelled, by its id, whatever submitted it. Each
 * answer about a job names its kind (`Job`).
 */
export class JobGroup extends HttpApiGroup.make("job").add(
  HttpApiEndpoint.get("get", "/v1/jobs/:id", {
    params: jobParams,
    success: JobResponse,
    error: aboutAJob
  }).annotate(OpenApi.Summary, "A job, of any kind, and how many of its pages are where"),
  HttpApiEndpoint.get("pages", "/v1/jobs/:id/pages", {
    params: jobParams,
    query: { cursor: BatchPartRequest.fields.cursor },
    success: JobPartResponse,
    error: aboutAJob
  }).annotate(OpenApi.Summary, "A part of a job's pages, and the cursor to the part after it")
    .annotate(OpenApi.Description, partReadDescription)
    // The route's form of what `decodeBatchPartRequest` does for an interface that decodes a request whole: a
    // misspelled cursor would otherwise read the first part again and again.
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }),
  HttpApiEndpoint.get("events", "/v1/jobs/:id/events", {
    params: jobParams,
    headers: {
      "last-event-id": Schema.optionalKey(
        described(
          LastEventId,
          "The id of the last event the follower saw: the stream gives the events after it, or, for a job that has ended, its end again under its own id when this is at it or past it"
        )
      )
    },
    success: HttpApiSchema.StreamSse({ events: JobServerEvent, keepAlive: serverEventsKeepAliveMs }),
    error: aboutAJob
  }).annotate(
    OpenApi.Summary,
    "A job's progress as server-sent events, those recorded first and then each as it happens, until it ends"
  ).annotate(OpenApi.Description, eventsEnd),
  HttpApiEndpoint.delete("cancel", "/v1/jobs/:id", {
    params: jobParams,
    success: JobResponse,
    error: aboutAJob
  }).annotate(OpenApi.Summary, "Cancel a job, of any kind, and answer with it as it then stands")
) {}

/** What the document says of the Site a route about a Playbook names. */
const siteDescription = "The Site is a registrable domain, such as example.com, or a host that has none, such as an " +
  "IP address or localhost, which is a Site of its own, as the Public Suffix List reads it, written as the Engine " +
  "writes it: in lowercase and punycode, with no port and no trailing dot, in at most 253 bytes. A host inside a " +
  "Site, such as shop.example.com, and a Site written otherwise, as Example.com, are refused with invalid_request, " +
  "which names the Site, so that no request covers more than it says; so is text that is no host, which it does " +
  "not quote, or text longer than 253 bytes."

const siteParams = { site: described(SiteName, "The Site, as the Engine writes one, such as example.com") }

/** Playbooks: what the Engine has learned works for each Site, read and forgotten by the Site. */
export class PlaybookGroup extends HttpApiGroup.make("playbook").add(
  HttpApiEndpoint.get("show", "/v1/playbooks/:site", {
    params: siteParams,
    success: PlaybookResponse,
    error: everyRequest
  }).annotate(
    OpenApi.Summary,
    "A Site's Playbook: how the Engine's attempts there ended in each Mode, and how long its checks took to clear"
  ).annotate(
    OpenApi.Description,
    `${siteDescription} A Site the Engine has no attempts at answers with a Playbook of no Modes.`
  ),
  HttpApiEndpoint.delete("reset", "/v1/playbooks/:site", {
    params: siteParams,
    success: PlaybookResetResponse,
    error: everyRequest
  }).annotate(
    OpenApi.Summary,
    "Forget a Site's attempts, so that its Playbook is learned again from scratch, and answer with how many there were"
  ).annotate(
    OpenApi.Description,
    `${siteDescription} A Mode the Engine's settings pin the Site to stays pinned. A Site with nothing to forget ` +
      "answers with 0. Beside another Engine that holds the database's write lock at that moment, an attempt " +
      "recorded just before the reset can land after it."
  )
) {}

/** How every request gives the Engine's key, as the OpenAPI document names it. */
const bearer = {
  bearer: {
    type: "http",
    scheme: "bearer",
    description: `An Engine's key, sent as Authorization: Bearer <key>, which is ${engineKeyForm}`
  }
}

/** The methods a path item of the document can hold an operation under. */
const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const

/**
 * A document's component `schemas`, each written `withoutUndefined`, within
 * and as a whole: a component that is a defaulted field's schema alone, as
 * the Retry Rules', is written as one property is. A `$ref` names one of
 * them.
 */
const withoutUndefinedIn = (schemas: Record.ReadonlyRecord<string, unknown>) => {
  const resolve: Resolve = (ref) => schemas[ref.replace("#/components/schemas/", "")]
  return Record.map(schemas, (schema) => withoutUndefined(withoutUndefinedWithin(schema, resolve), resolve))
}

/**
 * The paths of the Engine's proof, its challenge for a stop and its stop,
 * served without a key, on loopback: the one list of them, which the
 * document's requirements and the Engine's refusals of them are made from.
 */
export const keylessPathList = [engineProofPath, engineChallengePath, engineStopPath] as const

/** One of the paths served without a key (`keylessPathList`). */
export type KeylessPath = (typeof keylessPathList)[number]

/** The paths served without a key (`keylessPathList`), as a set, for `isKeylessPath`. */
const keylessPaths: ReadonlySet<string> = new Set(keylessPathList)

/** Whether `path` is one of the paths served without a key (`keylessPathList`). */
export const isKeylessPath = (path: string): path is KeylessPath => keylessPaths.has(path)

/**
 * A path item of the document, at `path`, whose every operation asks for the
 * key, but for the Engine's proof, its challenge and its stop, which ask for
 * none (`keylessPathList`): a client of the Engine's machine sends them to an
 * Engine it found by its record, and a key sent with them would go to
 * whatever answers there. Their descriptions say each is served on loopback
 * alone.
 */
const askingForTheKey = (item: OpenApi.OpenAPISpecPathItem, path: string): OpenApi.OpenAPISpecPathItem => {
  const asking: OpenApi.OpenAPISpecPathItem = { ...item }
  for (const method of methods) {
    const operation = item[method]
    const keyless = isKeylessPath(path) && method === "post"
    if (operation !== undefined) asking[method] = { ...operation, security: keyless ? [] : [{ bearer: [] }] }
  }
  return asking
}

/**
 * The Engine's REST API: each operation's route, its request, its result
 * and its errors, which the Engine encodes with, and its OpenAPI document is
 * made from (`OpenApi.fromApi`), so that no second definition exists. Every
 * request needs the Engine's key, as `Authorization: Bearer <key>`, but for
 * the three in `keylessPathList`, the Engine's proof, a challenge for its stop
 * and its stop, which carry none and are served on loopback alone. A body is
 * decoded by the contract's own decoders (`decodeFetchBody`,
 * `decodeSearchRequest`, `decodeMapRequest`, `decodeBatchRequest`,
 * `decodeCrawlRequest`), which refuse a field the operation does not take, at
 * any depth. The query of a read of a job's pages refuses a parameter
 * the operation does not take. A header the operation does not name is left
 * as it is.
 */
export class RestApi extends HttpApi.make("xrio")
  .add(EngineGroup)
  .add(FetchGroup)
  .add(SearchGroup)
  .add(MapGroup)
  .add(BatchGroup)
  .add(CrawlGroup)
  .add(JobGroup)
  .add(PlaybookGroup)
  .annotate(OpenApi.Title, "Xrio Engine")
  .annotate(OpenApi.Version, "1")
  .annotate(OpenApi.Transform, (spec) => ({
    ...spec,
    // Each operation asks for the key too, but the three in `keylessPathList`: the generator writes each an empty
    // requirement, which would override the document's own and say that it needs none.
    paths: Record.map(spec.paths, askingForTheKey),
    components: {
      ...spec.components,
      // The requests' bodies are components, so their defaulted fields are there, inline ones included.
      schemas: withoutUndefinedIn(spec.components.schemas),
      securitySchemes: { ...spec.components.securitySchemes, ...bearer }
    },
    security: [{ bearer: [] }]
  }))
{}
