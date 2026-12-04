// SPDX-License-Identifier: MIT
/**
 * Each operation of an Engine's REST API as one call, sent as the contract's
 * `RestApi` defines it, a request's body as its caller wrote it once the
 * contract's decoder has taken it, and its answer read as a client reads the
 * contract's answers (`Reading`): what both clients are built on.
 *
 * @module
 */
import {
  Cause,
  Channel,
  Clock,
  Context,
  Effect,
  Exit,
  Option,
  Redacted,
  References,
  Result,
  Schema,
  Scope,
  Stream,
  Tracer
} from "effect"
import { Sse } from "effect/encoding"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import {
  type ActionFailed,
  type Blocked,
  decodeBatchRequest,
  decodeCrawlRequest,
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  decodeMapRequest,
  decodeSearchRequest,
  type EngineOutdated,
  ErrorBody,
  errorInfo,
  ErrorType,
  type ForbiddenTarget,
  fromErrorBody,
  type Internal,
  InvalidRequest,
  isJobEnd,
  JobId,
  LastEventId,
  type NavigationFailed,
  type NotFound,
  RestApi,
  SiteName,
  type Timeout,
  toErrorBody,
  type Unauthorized,
  XrioError
} from "xrio-contract"
import { EngineUnreachable, reportOf, UnexpectedResponse, UnknownError } from "./ClientError.ts"
import { isEventStream } from "./EventStream.ts"
import { checked, type Options } from "./Options.ts"
import {
  ReadBatchResponse,
  ReadBlockedDetails,
  ReadCrawlResponse,
  ReadErrorBody,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  ReadJobCursor,
  ReadJobEventResponse,
  type ReadJobPage,
  ReadJobPartResponse,
  ReadJobResponse,
  ReadMapResponse,
  ReadPlaybookResetResponse,
  ReadPlaybookResponse,
  ReadSearchResponse
} from "./Reading.ts"
import type {
  BatchRequest,
  CrawlRequest,
  FetchRequest,
  FetchUrlsRequest,
  MapRequest,
  SearchRequest
} from "./Requests.ts"

/**
 * The errors every request can end with, before or apart from its
 * operation: `EngineOutdated` once the Engine has found its database at a
 * newer release's version, which it answers every request with until it
 * stops, but for those that stop it; another Engine, of the newer release,
 * may serve the request.
 */
export type EveryRequestError = Unauthorized | InvalidRequest | Internal | EngineOutdated

/** The errors a Fetch can end with, of one URL or several. */
export type FetchError = EveryRequestError | ForbiddenTarget | Blocked | NavigationFailed | Timeout | ActionFailed

/** The errors a Search can end with. */
export type SearchError = EveryRequestError | ForbiddenTarget | Blocked | NavigationFailed | Timeout

/** The errors a Map can end with. */
export type MapError = EveryRequestError | ForbiddenTarget | Blocked | NavigationFailed | Timeout

/** The errors a Crawl's submission can end with: those of every request, and `ForbiddenTarget` for its webhook. */
export type CrawlSubmitError = EveryRequestError | ForbiddenTarget

/** The errors a request about a job can end with: those of every request, and `NotFound` for a job there is not. */
export type JobError = EveryRequestError | NotFound

/**
 * A request the Engine refused, as a call fails with it: the contract's
 * error, the response that reported it, with the request's id, and the
 * response's HTTP status. The Effect client fails with `error`, and the
 * Promise client rejects with the report.
 */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  error: XrioError,
  body: ErrorBody,
  status: Schema.Int
}) {}

/**
 * A contract error `E` with the id the Engine gave the request, when its
 * answer gave one. The contract's errors do not hold that id; with it, a
 * caller can find the request in the Engine's log. A request this client
 * refused before sending it has none.
 */
export type Answered<E extends XrioError> = E & {
  /** The request's id, as the Engine's logs name it, when it answered with one. */
  readonly requestId?: string
}

/**
 * `error`, made for one answer alone, given the request's id that answer
 * gave, as a field of its own: each refusal is made from its answer's body
 * (`errorOf`), so that no request's id reaches another's error.
 */
const answered = (error: XrioError, requestId: string | undefined): Answered<XrioError> =>
  requestId === undefined ? error : Object.assign(error, { requestId })

/** A refusal with one of the errors `E`. */
export type RefusedWith<E extends XrioError> = Refused & { readonly error: Answered<E> }

/** A refusal with `error`, typed by it. */
const refusal = <E extends XrioError>(error: Answered<E>, body: ErrorBody, status: number): RefusedWith<E> =>
  Object.assign(new Refused({ error, body, status }), { error })

/** The contract's error of the tag `Tag`. */
type ErrorOf<Tag extends XrioError["_tag"]> = Extract<XrioError, { readonly _tag: Tag }>

/**
 * How a call fails: refused by the Engine with one of the errors `E`, or
 * with an error this client does not know; not answered; or answered as no
 * contract says.
 */
export type CallFailure<E extends XrioError> = RefusedWith<E> | UnknownError | EngineUnreachable | UnexpectedResponse

/** Each operation of the Engine as one call, failing with the Engine's refusals as `Refused`. */
interface Calls {
  readonly health: Effect.Effect<typeof ReadHealthResponse.Type, CallFailure<EveryRequestError>>
  readonly fetch: (
    request: FetchRequest
  ) => Effect.Effect<typeof ReadFetchResponse.Type, CallFailure<FetchError>>
  readonly fetchUrls: (
    request: FetchUrlsRequest
  ) => Effect.Effect<typeof ReadFetchUrlsResponse.Type, CallFailure<FetchError>>
  readonly search: (
    request: SearchRequest
  ) => Effect.Effect<typeof ReadSearchResponse.Type, CallFailure<SearchError>>
  readonly map: (
    request: MapRequest
  ) => Effect.Effect<typeof ReadMapResponse.Type, CallFailure<MapError>>
  readonly submitBatch: (
    request: BatchRequest
  ) => Effect.Effect<typeof ReadBatchResponse.Type, CallFailure<EveryRequestError>>
  readonly submitCrawl: (
    request: CrawlRequest
  ) => Effect.Effect<typeof ReadCrawlResponse.Type, CallFailure<CrawlSubmitError>>
  readonly getJob: (id: string) => Effect.Effect<ReadJobResponse, CallFailure<JobError>>
  readonly jobEvents: (
    id: string,
    options?: { readonly after?: number }
  ) => Stream.Stream<ReadJobEventResponse, CallFailure<JobError>>
  readonly cancelJob: (id: string) => Effect.Effect<ReadJobResponse, CallFailure<JobError>>
  readonly showPlaybook: (
    site: string
  ) => Effect.Effect<typeof ReadPlaybookResponse.Type, CallFailure<EveryRequestError>>
  readonly resetPlaybook: (
    site: string
  ) => Effect.Effect<typeof ReadPlaybookResetResponse.Type, CallFailure<EveryRequestError>>
  readonly jobPart: (
    id: string,
    options?: { readonly cursor?: string }
  ) => Effect.Effect<ReadJobPartResponse, CallFailure<JobError>>
  readonly everyJobPage: (id: string) => Stream.Stream<ReadJobPage, CallFailure<JobError>>
}

/** The errors of every request, by tag, as the contract's `RestApi` declares them. */
const everyRequest = ["Unauthorized", "InvalidRequest", "Internal", "EngineOutdated"] as const satisfies ReadonlyArray<
  EveryRequestError["_tag"]
>

/** The errors of a Fetch, by tag. */
const fetchErrors = [
  ...everyRequest,
  "ForbiddenTarget",
  "Blocked",
  "NavigationFailed",
  "Timeout",
  "ActionFailed"
] as const satisfies ReadonlyArray<FetchError["_tag"]>

/** The errors of a Search, by tag. */
const searchErrors = [
  ...everyRequest,
  "ForbiddenTarget",
  "Blocked",
  "NavigationFailed",
  "Timeout"
] as const satisfies ReadonlyArray<SearchError["_tag"]>

/** The errors of a Map, by tag. */
const mapErrors = [
  ...everyRequest,
  "ForbiddenTarget",
  "Blocked",
  "NavigationFailed",
  "Timeout"
] as const satisfies ReadonlyArray<MapError["_tag"]>

/** The errors of a Crawl's submission, by tag. */
const crawlSubmitErrors = [...everyRequest, "ForbiddenTarget"] as const satisfies ReadonlyArray<
  CrawlSubmitError["_tag"]
>

/** The errors of a request about a job, by tag. */
const jobErrors = [...everyRequest, "NotFound"] as const satisfies ReadonlyArray<JobError["_tag"]>

/**
 * The errors each operation ends with, by its group and endpoint in
 * `RestApi`, as each call takes them: an error the Engine answers with that
 * is not on its operation's list is an `UnknownError`, as from a newer
 * Engine. A test holds
 * these lists to what the contract declares.
 */
export const declaredErrors = {
  "engine.health": everyRequest,
  "fetch.fetch": fetchErrors,
  "search.search": searchErrors,
  "map.map": mapErrors,
  "batch.submit": everyRequest,
  "crawl.submit": crawlSubmitErrors,
  "job.get": jobErrors,
  "job.events": jobErrors,
  "job.pages": jobErrors,
  "job.cancel": jobErrors,
  "playbook.show": everyRequest,
  "playbook.reset": everyRequest
} as const satisfies { readonly [Operation: string]: ReadonlyArray<XrioError["_tag"]> }

/** Whether `error` is one of the errors `tags` names. */
const isOneOf = <Tag extends XrioError["_tag"], Found extends XrioError>(
  tags: ReadonlyArray<Tag>,
  error: Found
): error is Found & ErrorOf<Tag> => tags.some((tag) => tag === error._tag)

const isErrorBody = Schema.is(ErrorBody)
const isKnownErrorType = Schema.is(ErrorType)
const readErrorBody = Schema.decodeUnknownEffect(ReadErrorBody)
const readsAsBlocked = Schema.is(ReadBlockedDetails)

/** Text read as JSON, or nothing for text that is not. */
const parsed = (text: string): { readonly json: unknown } | undefined =>
  Option.match(readJson(text), { onNone: () => undefined, onSome: (json) => ({ json }) })

const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/**
 * The body of `response`, the answer to the request sent to `url`, read
 * whole as JSON: a read that fails, as when the connection is cut, is
 * `EngineUnreachable`, and a body that is not JSON `UnexpectedResponse`.
 */
const jsonOf = (url: string, response: HttpClientResponse.HttpClientResponse) =>
  Effect.flatMap(
    response.text.pipe(Effect.mapError((error) => unreachable(url, error))),
    (text) => {
      const read = parsed(text)
      return read === undefined
        ? Effect.fail(new UnexpectedResponse({ url, status: response.status, reason: "its body is not JSON" }))
        : Effect.succeed(read.json)
    }
  )

/**
 * The error an answer of `status` to the request sent to `url` reports, as
 * the call fails with it: the Engine's refusal with one of `tags`, the
 * operation's errors, as `Refused`; an error this client does not know,
 * from a newer Engine, as `UnknownError`, with what the wire gives: one of a
 * type it does not know, one of a known type the operation did not end with,
 * or one that holds a value it does not know, as a Mode in its `meta`, or a
 * Block's Verdict or its page's Screenshot's media type, which a client
 * reads openly (`ReadBlockedDetails`); and anything else as
 * `UnexpectedResponse`: a known error that lacks what it holds, or holds a
 * value its kind has but not there, as a Block of the Verdict `ok`, or
 * carries a `meta` its type never carries.
 */
const errorOf = <Tag extends XrioError["_tag"]>(
  tags: ReadonlyArray<Tag>,
  url: string,
  status: number,
  json: unknown
): Effect.Effect<never, RefusedWith<ErrorOf<Tag>> | UnknownError | UnexpectedResponse> =>
  Effect.gen(function*() {
    const unexpected = (reason: string) => new UnexpectedResponse({ url, status, reason })
    const body = yield* readErrorBody(json).pipe(
      Effect.mapError((invalid) => unexpected(`its body is not an error the contract describes: ${invalid.message}`))
    )
    const unknown = new UnknownError(reportOf(body, status))
    if (!isKnownErrorType(body.error.type)) return yield* unknown
    // The error itself, apart from its `meta`, as the contract reads it: one of a known type that lacks what its kind
    // holds is malformed, whatever its `meta` holds, so a value this client does not know there hides nothing.
    const report = { error: body.error }
    if (!isErrorBody(report)) return yield* unknown
    yield* fromErrorBody(report).pipe(
      Effect.mapError((invalid) =>
        // A Block whose details a client reads openly holds a value it does not know, as a Screenshot's media type.
        report.error.type === "blocked" && readsAsBlocked(report.error.details)
          ? unknown
          : unexpected(`its ${report.error.type} error does not decode: ${invalid.message}`)
      )
    )
    // Its `meta`, which a newer Engine's values make one this client does not know, as a Mode.
    if (!isErrorBody(json)) return yield* unknown
    const decoded = yield* fromErrorBody(json).pipe(
      Effect.mapError((invalid) => unexpected(`its ${json.error.type} error does not decode: ${invalid.message}`))
    )
    const error = answered(decoded, json.error.requestId)
    if (!isOneOf(tags, error)) return yield* unknown
    return yield* Effect.fail(refusal(error, json, status))
  })

/**
 * A page of an answer that failed, its error checked as the call reads an
 * error (`errorOf`): one of a known type that lacks what that error holds,
 * as a `forbidden_target` without its `url`, fails as `UnexpectedResponse`
 * naming the page, as the whole answer's would; one this client does not
 * know is the page's, as the wire has it.
 */
const checkedPage = (url: string, status: number, where: string, page: ReadJobPage) =>
  !("error" in page)
    ? Effect.void
    : errorOf(everyErrorTag, url, status, {
      error: page.error,
      ...(page.meta === undefined ? {} : { meta: page.meta })
    })
      .pipe(
        Effect.catchTag(
          "UnexpectedResponse",
          (unexpected) => Effect.fail(new UnexpectedResponse({ url, status, reason: `${where}: ${unexpected.reason}` }))
        ),
        Effect.catchTags({ Refused: () => Effect.void, UnknownError: () => Effect.void })
      )

/**
 * Each page of an answer of `status` from `url`, a Fetch of several URLs' or
 * a part of a job's, checked by its place (`checkedPage`).
 */
const checkedPages = (url: string, status: number, pages: ReadonlyArray<ReadJobPage>) =>
  Effect.forEach(pages, (page, position) => checkedPage(url, status, `pages[${position}]`, page), { discard: true })

/** Every error's tag, as a page's error may be any. */
const everyErrorTag = XrioError.members.map((member) => member.fields._tag.schema.literal)

/** Of an event's data, what tells it apart from another: its kind and its sequence, whatever they are. */
const EventHead = Schema.Struct({
  data: Schema.Struct({ type: Schema.String, sequence: Schema.Unknown }),
  meta: Schema.Unknown
})

const readEventHead = Schema.decodeUnknownOption(EventHead)
const readEvent = Schema.decodeUnknownEffect(ReadJobEventResponse)

/**
 * A job's event as its stream gave it, read as a client reads one: its
 * data JSON with the event and the request's `meta`; its name and its id its
 * payload's type and sequence; and the whole read by `ReadJobEventResponse`,
 * which hands on an event of a kind this client does not know with all it
 * carried, and a page it ended with that failed checked as the call reads an
 * error (`checkedPage`). Any other is an `UnexpectedResponse`, so that no
 * event is taken for what it does not say.
 */
const eventOf = (url: string, status: number, event: Sse.Event) => {
  const unexpected = (reason: string) => new UnexpectedResponse({ url, status, reason })
  return Effect.gen(function*() {
    const id = event.id ?? "with no id"
    const json = readJson(event.data)
    const head = Option.flatMap(json, readEventHead)
    if (head._tag === "None" || json._tag === "None") {
      return yield* unexpected(`its event ${id} is not one the contract describes`)
    }
    const { sequence, type } = head.value.data
    if (event.event !== type || event.id !== String(sequence)) {
      return yield* unexpected(`its event ${id} named ${event.event} holds the ${type} numbered ${String(sequence)}`)
    }
    const read = yield* readEvent(json.value).pipe(
      Effect.mapError((invalid) =>
        unexpected(`its ${type} numbered ${String(sequence)} does not decode: ${invalid.message}`)
      )
    )
    if ("page" in read.data) {
      yield* checkedPage(url, status, `the event numbered ${read.data.sequence}`, read.data.page)
    }
    return read
  })
}

/** What each system error code a connection fails with means, as a reason for `EngineUnreachable`. */
const systemReasons: Readonly<Record<string, string>> = {
  ECONNREFUSED: "nothing listens there",
  ECONNRESET: "the connection was reset",
  EPIPE: "the connection was closed",
  ETIMEDOUT: "the connection timed out",
  ENOTFOUND: "its host name has no address",
  EAI_AGAIN: "its host name could not be looked up",
  EHOSTUNREACH: "its host cannot be reached",
  ENETUNREACH: "its network cannot be reached",
  UND_ERR_SOCKET: "the connection was closed"
}

/** The system's error code a runtime's `fetch` gives for a failure, on the error or on its causes. */
const systemCode = (error: unknown): string | undefined => {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth++) {
    if ("code" in cause && typeof cause.code === "string") return cause.code
  }
  return undefined
}

/**
 * A request to `url` that no whole answer came to. Its reason is made of
 * the system's error code alone, never of the runtime's message, which can
 * quote what the request held, as a header's value that the runtime refused.
 */
const unreachable = (url: string, error: HttpClientError.HttpClientError) => {
  const code = systemCode(error.reason.cause)
  return new EngineUnreachable({
    url,
    reason: code === undefined
      ? "the connection failed, or ended before the answer did"
      : `${systemReasons[code] ?? "the connection failed"} (${code})`
  })
}

/**
 * The answer to the request `send` makes to `url`, unread; or
 * `EngineUnreachable` when none came; or, for an answer that is a redirect,
 * which the client does not follow, `UnexpectedResponse` (`redirected`), its
 * body given up (`giveUp`). A transport of the program's may fail with the
 * answer attached: a failure of its own status, as one filtered by
 * `HttpClient.filterStatusOk` gives, is read as the answer it carries when
 * that is an error's status, 400 or more, the Engine's error among them; any
 * failure that carries a redirect, as a decoding of the transport's own
 * does, is read as that redirect; and the transport's refusal of any other
 * answer, as of one of 200 to 299 that it did not want, stays a failure. The
 * request is aborted as its scope closes, which a one-shot call's and a
 * follow's do as they end.
 */
const answerTo = <R>(
  send: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError | Schema.SchemaError, R>,
  url: string,
  key: Redacted.Redacted
) =>
  send.pipe(
    // The request was decoded by the contract's own schema, so encoding it cannot fail.
    Effect.catchTag("SchemaError", (error) => Effect.die(error)),
    Effect.catch((error) => {
      const carried = error.response
      return carried !== undefined &&
          ((error.reason._tag === "StatusCodeError" && carried.status >= 400) || isRedirect(carried.status))
        ? Effect.succeed(carried)
        : Effect.fail(unreachable(url, error))
    }),
    Effect.flatMap((response) => {
      if (!isRedirect(response.status)) return Effect.succeed(response)
      const refused = redirected(url, response, key)
      giveUp(response)
      return Effect.fail(refused)
    })
  )

/** A route as the contract's document names it, with its method, such as `GET /v1/jobs/{id}`. */
interface Route {
  readonly method: "GET" | "POST" | "DELETE"
  readonly template: string
  /** Its segments: each literal one as it is, and `undefined` for each path parameter. */
  readonly segments: ReadonlyArray<string | undefined>
}

/** The route of `method` and `template`, its segments read once. */
const routeOf = (method: Route["method"], template: string): Route => ({
  method,
  template,
  segments: template.slice(1).split("/").map((segment) => segment.startsWith("{") ? undefined : segment)
})

/**
 * The path the Engine's router matches against its routes, decoded with
 * `decodeURI`, which leaves an escape of a reserved character such as `%2F`
 * or `%3B` encoded. It is the path for choosing a route only: the router
 * keeps a `%25` encoded, where `decodeURI` gives `%`. None where the Engine
 * refuses the path before routing it, for either of its two reasons: the
 * path does not decode, like `/v1/jobs/%ZZ`, or it holds a raw `;`, like
 * `/v1/playbooks/example.com;v=1`.
 */
const routedPath = (path: string): string | undefined => {
  if (path.includes(";")) return undefined
  try {
    return decodeURI(path)
  } catch {
    return undefined
  }
}

/**
 * Whether `path`, as a request writes it, is one of `route`'s, as the
 * Engine reads a path (`routedPath`), so that `/v1/%68ealth` is
 * `/v1/health`, and a path it refuses before routing is no route's: each
 * literal segment equal to the route's, and each path parameter any one
 * segment, the empty one included, as the router takes `/v1/jobs//events`
 * for the events of a job whose id is empty.
 */
const isRouteOf = (route: Route, path: string): boolean => {
  const decoded = routedPath(path)
  if (decoded === undefined) return false
  const parts = decoded.slice(1).split("/")
  return parts.length === route.segments.length
    && parts.every((part, at) => {
      const segment = route.segments[at]
      return segment === undefined || part === segment
    })
}

/**
 * Every route the SDK's calls send a request of, as the contract's
 * document writes it, so that a request to the Engine, a redirect's next
 * one among them, is named by its own route.
 */
const routes: ReadonlyArray<Route> = [
  routeOf("GET", "/v1/health"),
  routeOf("POST", "/v1/fetch"),
  routeOf("POST", "/v1/search"),
  routeOf("POST", "/v1/map"),
  routeOf("POST", "/v1/batch"),
  routeOf("POST", "/v1/crawl"),
  routeOf("GET", "/v1/jobs/{id}"),
  routeOf("DELETE", "/v1/jobs/{id}"),
  routeOf("GET", "/v1/jobs/{id}/events"),
  routeOf("GET", "/v1/jobs/{id}/pages"),
  routeOf("GET", "/v1/playbooks/{site}"),
  routeOf("DELETE", "/v1/playbooks/{site}")
]

/** Why a span of the SDK's own failed, in words that quote nothing of a request: its URL can hold a parameter's value. */
class SpanFailure extends Schema.TaggedError<SpanFailure>()("SpanFailure", { message: Schema.String }) {}

/**
 * Ends `span`, a span of the SDK's own, as `exit` came, but with a failure
 * whose message is `failed` alone, so that nothing a call's error holds,
 * as the URL `EngineUnreachable` and `UnexpectedResponse` name, a
 * parameter's value in it, reaches the tracer: a success as one, each
 * interruption by the same fiber, without its annotations
 * (`quietInterrupt`), and any other failure as `failed`. It ends at time 0
 * where the tracer's timing is turned off
 * (`References.TracerTimingEnabled`), as Effect ends its own spans then.
 */
const endQuietly = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>, failed: string | undefined) =>
  Effect.gen(function*() {
    const now = (yield* References.TracerTimingEnabled) ? yield* Clock.currentTimeNanos : BigInt(0)
    yield* Effect.sync(() =>
      span.end(
        now,
        Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          ? Exit.failCause(
            Cause.fromReasons(
              exit.cause.reasons.flatMap((reason) => reason._tag === "Interrupt" ? [quietInterrupt(reason)] : [])
            )
          )
          : failed === undefined
          ? Exit.void
          : Exit.fail(new SpanFailure({ message: failed }))
      )
    )
  })

/** The `_tag` of `value`, when it is a tagged object. */
const tagOf = (value: unknown): string | undefined =>
  typeof value === "object" && value !== null && "_tag" in value && typeof value._tag === "string"
    ? value._tag
    : undefined

/**
 * What a call's failure is, in words that quote nothing of it: the kind of
 * its error, and, for a refusal, whether the Engine answered with it, as one
 * with the request's id did, or the client refused the call before sending
 * it, as one without did.
 */
const failureName = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  if (failure === undefined) return "The call ended with a defect"
  if (!(failure instanceof Refused)) return `The call failed with ${tagOf(failure) ?? "an error"}`
  const { _tag } = failure.error
  return !("requestId" in failure.error) || typeof failure.error.requestId !== "string"
    ? `The call was refused with ${_tag}`
    : `The Engine refused the call with ${_tag}`
}

/**
 * `effect`, an operation of the client's, in a span named `name`, as
 * `Effect.fn` would run it, so that a trace names the operation; but ended
 * with a failure that names only the kind of the error (`endQuietly`),
 * since the error's own message can name the URL the request went to. It
 * records no request id: what an answer gives as its id is the answerer's
 * text, which can echo a request's value; the caller's error holds it,
 * and, for a refusal an operation of the Engine gave, that operation's
 * span records it, in the same trace where the request carried its trace
 * context.
 */
const inOperation = (name: string) => <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.makeSpan(name),
    (span) => Effect.withParentSpan(effect, span),
    (span, exit) => endQuietly(span, exit, failureName(exit))
  )

/**
 * The stream `build` makes, an operation of the client's that gives a
 * stream, in a span named `name` for as long as the stream runs, which
 * quotes nothing of its failure (`endQuietly`), as `inOperation` runs one
 * that gives a value. The span ends with the operation's own outcome, its
 * whole cause kept as it passes, a defect's included, not its consumer's: a
 * failure of what the caller does with an element, or the caller's mapping
 * of a refusal, is not the operation's. It records no request id, as
 * `inOperation` records none.
 */
const inStreamOperation = <A, E, R>(
  name: string,
  build: Effect.Effect<Stream.Stream<A, E, R>, E, R>
): Stream.Stream<A, E, R> =>
  Stream.unwrap(Effect.gen(function*() {
    let failed: Exit.Exit<never, unknown> | undefined
    const span = yield* Effect.acquireRelease(
      Effect.makeSpan(name),
      (made, exit) => {
        const own = failed ?? (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? exit : Exit.void)
        return endQuietly(made, own, failureName(own))
      }
    )
    const keepCause = (cause: Cause.Cause<E>) =>
      Effect.sync(() => {
        failed = Exit.failCause(cause)
      })
    const stream = yield* build.pipe(Effect.tapCause(keepCause), Effect.withParentSpan(span))
    return stream.pipe(Stream.tapCause(keepCause), Stream.provideService(Tracer.ParentSpan, span))
  }))

/** The attributes Effect's HTTP client gives a request's span that write its URL, a path parameter's value in it. */
const urlAttributes = new Set(["url.full", "url.path", "url.query"])

/**
 * Whether `name` is a header's attribute, which the SDK never records on its
 * requests' spans, whatever a program's header filter lets through: the
 * key's, a redirect's `Location`, and any other that can name the request's
 * URL, as `Content-Location` does.
 */
const isHeaderAttribute = (name: string) =>
  name.startsWith("http.request.header.") || name.startsWith("http.response.header.")

/** `key` of `from`, read as a tracer would, or nothing where reading it fails, as a getter that throws does. */
const readSafely = (from: object, key: string): unknown => {
  try {
    return Reflect.get(from, key)
  } catch {
    return undefined
  }
}

/**
 * The names an error of a failed request's span is exported by: those of
 * the runtime's own errors, each of JavaScript's and the platform's,
 * `WebAssembly`'s among them, the platform's for an abort and a timeout,
 * those of Node's `fetch` for a connection's, an answer's headers' and its
 * body's timeouts, Effect's for an HTTP client's and a transport's
 * failures, and the SDK's own. Any other name, which could quote the
 * request, is exported as `Error`, and no name is compared with a
 * request's values.
 */
export const exportedErrorNames: ReadonlySet<string> = new Set([
  "Error",
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "SuppressedError",
  "DOMException",
  "QuotaExceededError",
  "CompileError",
  "LinkError",
  "RuntimeError",
  "SuspendError",
  "AbortError",
  "TimeoutError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "HttpClientError",
  "TransportError",
  "EncodeError",
  "InvalidUrlError",
  "StatusCodeError",
  "DecodeError",
  "EmptyBodyError",
  "EngineUnreachable",
  "InvalidOptions",
  "KeyUnavailable",
  "UnexpectedResponse",
  "UnknownError",
  "XrioApiError"
])

/**
 * Whether `error` is an `Error`, of this realm or another's, as one a
 * `node:vm` context makes, which `instanceof` does not see: by the
 * runtime's own `Error.isError`, which reads no field and cannot throw,
 * where the runtime has it; and by `instanceof` where it has not, which a
 * proxy's prototype can make throw, so that is asked guarded, and an error
 * that cannot be asked is taken as no `Error`.
 */
const isError = (error: object): boolean => {
  try {
    const check: unknown = Reflect.get(Error, "isError")
    return typeof check === "function" ? check(error) === true : error instanceof Error
  } catch {
    return false
  }
}

/**
 * `error`, an error of a failed request, as one that says `message` and
 * whose cause is `cause`, of the kind it is: a primitive as the message
 * itself; an `Error` as an `Error`; any other object as an object. It keeps
 * its name where the name is one of `exportedErrorNames`, and is named
 * `Error` otherwise; and has no stack but its name and `message`: no frame,
 * which can quote the request. What else it holds, its class's other fields
 * among them, can hold the request, and is left out.
 */
const quietOne = (error: unknown, message: string, cause: unknown): unknown => {
  if (typeof error !== "object" || error === null) return message
  const name = readSafely(error, "name")
  const named = typeof name === "string" && exportedErrorNames.has(name) ? name : "Error"
  if (isError(error)) {
    const made = cause === undefined ? new Error(message) : new Error(message, { cause })
    made.name = named
    made.stack = `${named}: ${message}`
    return made
  }
  return { name: named, message, ...(cause === undefined ? {} : { cause }) }
}

/**
 * `error`, a reason's error or defect, made so that it says `message` and
 * nothing of the request (`quietOne`), with each error of its cause chain
 * made so too, with a message that says its own is left out. The chain is
 * read as a list, not by recursion, so a chain of any length is made, and a
 * chain that leads back to an error already read ends there, as Effect's
 * export ends it. A field that cannot be read, as a getter that throws, is
 * taken as absent.
 */
const quietError = (error: unknown, message: string): unknown => {
  const chain: Array<unknown> = [error]
  const seen = new Set<unknown>([error])
  let link = error
  while (typeof link === "object" && link !== null) {
    const cause = readSafely(link, "cause")
    if (cause === undefined || seen.has(cause)) break
    chain.push(cause)
    seen.add(cause)
    link = cause
  }
  let made: unknown = undefined
  for (let at = chain.length - 1; at >= 0; at -= 1) {
    made = quietOne(chain[at], at === 0 ? message : "Its message is left out, as it can quote the request", made)
  }
  return made
}

/**
 * Whether `error` is one of Effect's HTTP client's, or not where asking
 * throws, as a proxy's `has` can.
 */
const isHttpClientError = (error: unknown): error is HttpClientError.HttpClientError => {
  try {
    return HttpClientError.isHttpClientError(error)
  } catch {
    return false
  }
}

/**
 * What a request's span holds of an answer's status: whether one was
 * written on it, by Effect's client or by the context's annotations, and
 * the one kept, where it was an HTTP status (`record`).
 */
interface KeptStatus {
  readonly written: boolean
  readonly status: number | undefined
}

/**
 * Why a request failed, as `error` says, in words that quote nothing of the
 * request, its fields read guarded (`readSafely`, `isHttpClientError`), and
 * that hold whatever wrote the span's status (`kept`):
 * - where the error holds an answer: its status, where it is an HTTP status
 *   and the span holds no other; that it came with no HTTP status; or that
 *   it came with another than the one the span holds;
 * - where it holds none, as when a header filter throws once Effect's client
 *   has written the status: that the request failed after a status was
 *   recorded on its span, or after one that is no HTTP status was written
 *   there; or that no answer came.
 */
const whyFailed = (error: unknown, kept: KeptStatus) => {
  const response = isHttpClientError(error) ? readSafely(error, "response") : undefined
  if (typeof response !== "object" || response === null) {
    if (kept.status !== undefined) return "The request failed after a status was recorded on its span"
    if (kept.written) return "The request failed after a status that is no HTTP status was written on its span"
    return "No answer came"
  }
  // Read once, and named only where it is an HTTP status (`isHttpStatus`), as a transport's answer can give any
  // number, as a job's id, and only where the span holds no other, as one can change as it is read.
  const status = readSafely(response, "status")
  if (!isHttpStatus(status)) return "An answer came with no HTTP status"
  if (kept.status !== undefined && status !== kept.status) {
    return "An answer came with a status other than the one its span holds"
  }
  return `The Engine answered ${status}`
}

/**
 * An interruption, by the same fiber, without its annotations, which a
 * tracer can export and which can quote the request.
 */
const quietInterrupt = (reason: Cause.Interrupt): Cause.Interrupt => Cause.makeInterruptReason(reason.fiberId)

/**
 * How a request's span ended with `exit`, holding nothing of the request: a
 * success with no value, where Effect's client ends it with the answer,
 * which holds the request, its URL and its key's header among it; or each of
 * its reasons kept, of its own kind, an interruption by the same fiber, and
 * a failure's error made one that says why in words that quote nothing of
 * the request (`quietError`), as `whyFailed` gives them from the error and
 * what the span holds of its status (`kept`). A reason's
 * annotations, which a tracer can export, as Effect's OTLP tracer writes
 * them into an error's stack, can quote the request too, so each reason is
 * made without them.
 */
const quietExit = (exit: Exit.Exit<unknown, unknown>, kept: KeptStatus): Exit.Exit<unknown, unknown> => {
  if (Exit.isSuccess(exit)) return Exit.void
  return Exit.failCause(Cause.fromReasons(exit.cause.reasons.map((reason): Cause.Reason<unknown> => {
    if (reason._tag === "Interrupt") return quietInterrupt(reason)
    const original = reason._tag === "Fail" ? reason.error : reason.defect
    const quiet = quietError(original, whyFailed(original, kept))
    return reason._tag === "Fail" ? Cause.makeFailReason(quiet) : Cause.makeDieReason(quiet)
  })))
}

/**
 * The start of each run among `written`, a span's attributes in the order
 * written, the last first. A run is what Effect's HTTP client's runner
 * writes first on a request's span: its method, then its URL, `url.full`,
 * then its path, `url.path`. Every run is one, wherever it is, the
 * context's annotations and what a transport writes after the runner among
 * them, since a bound on where a run may be, or which of them counts, could
 * miss a span of the SDK's, which would then be exported with its request's
 * values.
 */
const runsAt = function*(written: ReadonlyArray<readonly [string, unknown]>): Generator<number> {
  for (let at = written.length - 3; at >= 0; at -= 1) {
    if (
      written[at]?.[0] === "http.request.method" && written[at + 1]?.[0] === "url.full"
      && written[at + 2]?.[0] === "url.path"
    ) yield at
  }
}

/**
 * The name of a request's span that Effect's HTTP client's runner began and
 * did not finish: one whose last `http.request.method` has no `url.full`
 * written after it, named by that method where it is one of HTTP's own and
 * `HTTP` otherwise (`methodName`); or none. In effect 4.1.4 the runner
 * writes the method first (`src/http/HttpClient.ts:884`); then it reads the
 * request's query entries again for the kinds of their values
 * (`src/http/HttpClient.ts:889`, `src/http/internal/tracing.ts:48`),
 * computes the redacted query and `url.full` with the program's
 * `UrlParams.CurrentRedactedNames`, and writes `url.full` and `url.path`
 * back to back (`src/http/internal/tracing.ts:22-24`): a query entry of the
 * program's that throws as it is read again, and a pattern that throws, are
 * the program code that can end a request's span with a method and no URL.
 * It is told before any run is, since a run before its last method, as the
 * context's annotations write one, is not the request the runner began.
 * With no URL to say whose request it is, such a span is taken for one of
 * the SDK's, since a span of the SDK's missed would be exported with its
 * request's values.
 */
const cutShortAt = (
  written: ReadonlyArray<readonly [string, unknown]>
): { readonly name: string; readonly methodIsKnown: boolean } | undefined => {
  for (let at = written.length - 1; at >= 0; at -= 1) {
    const name = written[at]?.[0]
    if (name === "url.full") return undefined
    if (name === "http.request.method") {
      const method = written[at]?.[1]
      return { name: methodName(method), methodIsKnown: isKnownMethod(method) }
    }
  }
  return undefined
}

/** Whether `value` is an HTTP status: a whole number from 100 to 599, compared converting nothing. */
const isHttpStatus = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599

/**
 * The methods a span of the SDK's is named by and keeps, HTTP's own, as
 * OpenTelemetry's conventions know them.
 */
const knownMethods: ReadonlySet<unknown> = new Set([
  "CONNECT",
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "QUERY",
  "TRACE"
])

/** Whether `method` is one of HTTP's own (`knownMethods`), compared with `===`, which converts nothing. */
const isKnownMethod = (method: unknown): method is string => knownMethods.has(method)

/**
 * A request's method as a span's name holds it: the method where it is one
 * of HTTP's own (`knownMethods`), and `HTTP`, as OpenTelemetry's
 * conventions name a span of a method they do not know, for any other
 * value, which is never converted, read or kept, since it can hold what the
 * program put there, a key among it; such a span holds `_OTHER` as its
 * method, the conventions' value for one they do not know. A transport can
 * make Effect's client write such a method, since the runner writes
 * `request.method` as the request it was given holds it
 * (`src/http/HttpClient.ts:884`).
 */
const methodName = (method: unknown): string => isKnownMethod(method) ? method : "HTTP"

/**
 * The request a run beginning at `start` among `written` names, by its
 * method, whatever it is, and its URL, where its `url.full` is a string
 * that is a URL, which every span of the SDK's holds: Effect's client
 * writes it as the redacted `href` of the URL it sends to
 * (`src/http/internal/tracing.ts:23`), a string whatever the program's
 * redaction does. Nothing else is checked, since a span of the SDK's that a
 * further check missed would be exported with its request's values. None
 * otherwise, as for a program's span with another kind of value there,
 * whose values are never converted, so that nothing the program wrote can
 * throw here.
 */
const requestWrittenAt = (
  written: ReadonlyArray<readonly [string, unknown]>,
  start: number
): { readonly method: unknown; readonly url: URL } | undefined => {
  const method = written[start]?.[1]
  const full = written[start + 1]?.[1]
  if (typeof full !== "string") return undefined
  const url = URL.parse(full)
  return url === null ? undefined : { method, url }
}

/**
 * The options of each span the SDK has had a tracer make as one of its own
 * (`urlDecidedSpan`). A call made within another call's request asks the
 * outer call's tracer for its spans, so the outer call is given a span the
 * inner one has already decided, with no `url.full`, and makes it as it is
 * asked: deciding it again would take it for a request cut short and name
 * it by its method alone. Only the SDK adds to it, so no options a program
 * made are among them.
 */
const decidedByTheSdk = new WeakSet<object>()

/**
 * The span the tracer made for each stand-in the SDK hands out
 * (`urlDecidedSpan`), made at its first read that is not of an attribute,
 * or at its end: one record for every request of every call and client,
 * kept only as long as the stand-in is, so that the tracer is given its own
 * span wherever the SDK hands it one of its stand-ins, as a span's parent,
 * in a link a span is made with, or in one added to a stand-in later,
 * whichever call made it. A call made within another call's request asks
 * the outer call's tracer for its spans: one it has decided is the SDK's is
 * passed on as it decided it (`decidedByTheSdk`), and any other, as another
 * host's request it sends, is made over a stand-in of the outer call's, so
 * the record is followed to its end (`own`).
 */
const madeBy = new WeakMap<object, () => Tracer.Span>()

/**
 * The tracer's own span for `span`, one of the SDK's stand-ins, followed
 * through each stand-in it was made over, or `span` itself for any other.
 */
const own = (span: Tracer.AnySpan): Tracer.AnySpan => {
  let at = span
  for (let made = madeBy.get(at); made !== undefined; made = madeBy.get(at)) at = made()
  return at
}

/**
 * A link that reads both from `link` whenever the tracer reads them, and
 * never before, as the tracer would read them from `link`: its span, with
 * the tracer's own span for any of the SDK's stand-ins (`own`), and its
 * attributes, a getter's among them. So a span getter that names another
 * span later, or keeps the first it names, gives the tracer what it would
 * without the SDK. The link is another object than `link`, a plain one
 * with these two fields alone, so a tracer that looks links up by their
 * identity as objects, or reads a link's class or another field of it,
 * sees the difference.
 */
const ownLink = (link: Tracer.SpanLink): Tracer.SpanLink => ({
  get span() {
    return own(link.span)
  },
  get attributes() {
    return link.attributes
  }
})

/**
 * A client span the caller's `tracer` makes at its first read that is not
 * of an attribute, or at its end, the attributes before then kept for it,
 * as one of the SDK's where any run on it of what Effect's HTTP client's
 * runner writes first on a request's span, its method, its URL and its
 * path, in that order, names the Engine's origin, `engine`'s, wherever the
 * run is (`runsAt`), or where its last method has no URL after it
 * (`cutShortAt`), and as any other otherwise. One cut short is named by its
 * last method, decided first, whatever runs come before it; any other of
 * the SDK's is named by the last run that names a URL on the Engine's
 * origin: for a request's span the runner's own, written after the
 * context's annotations, a transport's among them, so it keeps its own
 * route where the annotations name another. A span whose only such run is
 * among the context's annotations, or one a transport writes, is decided by
 * that run. The rule, whole: a client span within a call is the SDK's if
 * any `url.full` on it, in a run, is a string that names a URL on the
 * Engine's origin, or if its last `http.request.method` has no `url.full`
 * after it (`cutShortAt`), whatever the method is; a method that is not one
 * of HTTP's own, a string or not, is never converted, read or exported
 * (`methodName`), and a `url.full` that is not a string names no URL, its
 * value never converted (`requestWrittenAt`). Nothing else a span holds
 * decides. Of the URL, its origin alone decides, whatever its path, and its
 * path, where it is at or under the client URL's own, names its route. A
 * span of a request to the Engine's origin is made as the SDK records one:
 * named by its method and its route's template, its route being the one of
 * the routes the SDK's calls send whose method and path are its, or, for a
 * `HEAD`, the `GET` route of its path, as the Engine serves it, with that
 * template as `url.path` and `url.template`; and, where no route is its, by
 * its method alone, with no `url.path`; keeping no `url.template` but the
 * route's; with neither `url.full` nor `url.query`, nor any header; keeping
 * an answer's status only where it is an HTTP status, a whole number from
 * 100 to 599, and `error.type` only where it is that status as text; with
 * `_OTHER` as the method of one whose method is not one of HTTP's own; and
 * ended with a success that holds no value, or a failure that quotes
 * nothing of the request (`quietExit`). Everything else is Effect's own.
 * Any other span, of a request elsewhere or of none, a caller's span with a
 * URL in its attributes among them, is made as the tracer would make it,
 * with every attribute as it came. Every read of the span, `in`, its keys
 * and its prototype among them, goes to the span the tracer made (`made`),
 * and a link added to it later is given the tracer's own span for any of
 * the SDK's stand-ins (`ownLink`). Its stand-in is kept in `madeBy` by
 * `inRouteSpan`.
 */
const urlDecidedSpan = (
  tracer: Tracer.Tracer,
  options: Parameters<Tracer.Tracer["span"]>[0],
  engine: URL
) => {
  const enginePath = engine.pathname.endsWith("/") ? engine.pathname : `${engine.pathname}/`
  const written: Array<readonly [string, unknown]> = []
  let made: Tracer.Span | undefined
  let route: Route | undefined
  let routed = false
  let methodIsKnown = true
  // Whether a status was written on the span, by Effect's client or the context's annotations, and the one kept,
  // where it is an HTTP status (`record`).
  let held: KeptStatus = { written: false, status: undefined }
  // The last `error.type` written, written on the span as it ends where it is the status it holds then, as text.
  let heldErrorType: { readonly value: unknown } | undefined
  const record = (span: Tracer.Span, name: string, value: unknown) => {
    if (!routed) return span.attribute(name, value)
    // The route's own template, written as the span is made, is the one it keeps: a context's annotation of one
    // is left out, as every header and URL but the path.
    if (isHeaderAttribute(name) || name === "url.template" || (urlAttributes.has(name) && name !== "url.path")) return
    // A method that is not one of HTTP's own is never exported: a span whose method is not one holds `_OTHER`, the
    // value OpenTelemetry's conventions give a method they do not know, whatever an annotation wrote under that
    // name, and on one whose method is, any write of another is left out.
    if (name === "http.request.method") {
      if (!methodIsKnown) return span.attribute(name, "_OTHER")
      if (!isKnownMethod(value)) return
    }
    // The answer's status, as the transport gave it, which Effect's client writes as it is and as text in
    // `error.type` (`src/http/HttpClient.ts:898`, `:903`): kept only where it is an HTTP status, a whole number from 100
    // to 599, and `error.type` only where it is the status the span holds as it ends, so that a transport's answer
    // puts no text of its own on a span of the SDK's, and an annotation of another status leaves none beside it.
    if (name === "http.response.status_code") {
      // A status that is no HTTP status is not written, so the span still holds the one before it, if any.
      held = { written: true, status: isHttpStatus(value) ? value : held.status }
      if (isHttpStatus(value)) span.attribute(name, value)
      return
    }
    if (name === "error.type") {
      heldErrorType = { value }
      return
    }
    if (name === "url.path") {
      if (route === undefined) return
      // The route's template, in place of the path Effect's client wrote: a tracer that refuses a template that is
      // not that path goes without `url.path`, and the request goes on, as it does with the path; one that refuses
      // the path itself, where the template is it, refuses it as it does without the SDK.
      if (route.template === value) return span.attribute(name, route.template)
      try {
        span.attribute(name, route.template)
      } catch {
        // Left out.
      }
      return
    }
    span.attribute(name, value)
  }
  // How a span of the SDK's is made: its route, if one is its, its name, and whether its method is one of HTTP's own,
  // without which no method of any write is kept on it.
  type Decided = { readonly route: Route | undefined; readonly name: string; readonly methodIsKnown: boolean }
  // The route and name of the request to the Engine's origin whose run begins at `start`, whatever its path, none for
  // a run of any other. Its path names its route only where it is at or under the client URL's own; elsewhere on
  // that origin, as a redirect the transport followed can lead, no route is its.
  const engineRequestAt = (start: number): Decided | undefined => {
    const request = requestWrittenAt(written, start)
    if (request === undefined) return undefined
    const { method, url } = request
    if (url.origin !== engine.origin) return undefined
    const underEngine = url.pathname === engine.pathname || url.pathname.startsWith(enginePath)
    const path = underEngine ? `/${url.pathname.slice(enginePath.length)}` : undefined
    // A HEAD is served by its path's GET route, as the Engine's router serves it, and by no other. A method that is
    // not a string is equal to no route's, `===` converting nothing, and one that is a string but not HTTP's own names
    // the span `HTTP`.
    const found = path === undefined ?
      undefined :
      routes.find((each) =>
        (each.method === method || (method === "HEAD" && each.method === "GET")) && isRouteOf(each, path)
      )
    const named = methodName(method)
    return {
      route: found,
      name: found === undefined ? named : `${named} ${found.template}`,
      methodIsKnown: isKnownMethod(method)
    }
  }
  // How the span is made, decided once, at its first read that is not of an attribute, or at its end, from what was
  // written before then: as one cut short, named by its last method, where that method has no URL after it,
  // decided first, since a run before that method, as the context's annotations write one, is not the request the
  // runner began; or else as one of the SDK's where any run on it names a URL on the Engine's origin, named by the last
  // that does; or else none, for a span the tracer makes as it would without the SDK.
  const decide = (): Decided | undefined => {
    const cut = cutShortAt(written)
    if (cut !== undefined) return { route: undefined, name: cut.name, methodIsKnown: cut.methodIsKnown }
    for (const start of runsAt(written)) {
      const request = engineRequestAt(start)
      if (request !== undefined) return request
    }
    return undefined
  }
  // What the tracer threw when it was asked for the span, kept so that it is never asked again.
  let refused: { readonly error: unknown } | undefined
  // The span the tracer made, kept as soon as it is made, then given the route's template, which the SDK writes
  // itself and a tracer that refuses it loses alone, as it loses nothing of Effect's client then, and what was
  // written before it was decided (`record`).
  const span = () => {
    if (made !== undefined) return made
    if (refused !== undefined) throw refused.error
    const decided = decide()
    routed = decided !== undefined
    route = decided?.route
    methodIsKnown = decided?.methodIsKnown ?? true
    try {
      if (decided === undefined) made = tracer.span(options)
      else {
        const named = { ...options, name: decided.name }
        decidedByTheSdk.add(named)
        made = tracer.span(named)
      }
    } catch (error) {
      refused = { error }
      throw error
    }
    const kept = made
    if (route !== undefined) {
      try {
        kept.attribute("url.template", route.template)
      } catch {
        // The template is the SDK's own write, which Effect's client would not have made: a tracer that refuses it
        // goes without it, and the request goes on as it would without the SDK.
      }
    }
    for (const [name, value] of written) record(kept, name, value)
    return kept
  }
  // The proxy's own target is never read: every read goes to the span the tracer made.
  const proxy = new Proxy<Tracer.Span>(Object.create(null), {
    get: (_target, key) => {
      if (key === "attribute") {
        return (name: string, value: unknown) => {
          if (made !== undefined) return record(made, name, value)
          written.push([name, value])
        }
      }
      // A span the tracer refused to make reads as ended, so that Effect's end of it, which reads its status first
      // (`src/internal/effect.ts:6249`), asks the tracer nothing more and throws nothing more, which Effect would
      // combine with the tracer's own throw, as Effect's client alone makes no span then.
      if (refused !== undefined && made === undefined && key === "status") {
        return { _tag: "Ended", startTime: options.startTime, endTime: options.startTime, exit: Exit.void }
      }
      const inner = span()
      if (key === "end" && routed) {
        return (time: bigint, exit: Exit.Exit<unknown, unknown>) => {
          try {
            if (held.status !== undefined && heldErrorType?.value === String(held.status)) {
              inner.attribute("error.type", heldErrorType.value)
            }
          } finally {
            inner.end(time, quietExit(exit, held))
          }
        }
      }
      if (key === "addLinks") {
        return (links: ReadonlyArray<Tracer.SpanLink>) => inner.addLinks(links.map(ownLink))
      }
      // Read with the span the tracer made as its receiver, as a tracer whose spans keep private fields needs.
      const value: unknown = Reflect.get(inner, key, inner)
      return typeof value === "function" ? value.bind(inner) : value
    },
    has: (_target, key) => Reflect.has(span(), key),
    ownKeys: () => Reflect.ownKeys(span()),
    getOwnPropertyDescriptor: (_target, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(span(), key)
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(span())
  })
  return { proxy, span }
}

/**
 * `send`, a call's sending of a request and its reading of the answer, its
 * body's read among it, run so that Effect's own HTTP client makes each
 * request's span, each request it sends its own, retries and redirects
 * included, as it would anyway; and so that the span of a request to the
 * Engine's origin, `engine`'s, whatever its path, decided by the URL Effect
 * writes on it, is named by its method and its route's template, as the
 * contract's document writes the route, such as `GET /v1/jobs/{id}`, a
 * `HEAD` by the `GET` route the Engine serves it by, or by its method alone
 * where no route is its, and recorded with no path parameter's value
 * (`urlDecidedSpan`). Every other span the call's tracer is given, of the
 * caller's program, or of a request to another origin, as one a transport
 * makes as it prepares the SDK's, is the tracer's own. The caller's own
 * switches of tracing are Effect's client's to read, as for any request.
 *
 * Its limits: a transport that sets a tracer of its own inside its client
 * records its requests itself, and the SDK never sees them. A tracer given
 * only to the transport's layer is not the one used during a call, which is
 * the tracer of the context the call runs in. Within a call, a span of a
 * request to the Engine's origin is the SDK's, whatever its path and
 * whoever sends it, and a redirect that leaves the Engine's origin is not:
 * a followed redirect's span is Effect's own, whether a redirect is
 * followed being the transport's; on a hop to another origin Effect's
 * `followRedirects` takes `Authorization` off, as Node's `fetch` does on
 * one it follows itself, and a transport of the program's own that sends it
 * there is that program's. A cleanup the follow's code adds to the caller's
 * scope, as a pull or a finalizer of the follow's own scope adds one to the
 * scope of the context it runs in, runs where Effect alone runs it: in the
 * caller's scope's close, or, added once that scope is closed, at once in
 * the context that adds it. One that keeps no context of its own, added
 * while that scope is open, runs in the context that closes that scope,
 * under the SDK's wrapper only where that close is within a call, as within
 * a pull or the follow's own close; and one added once that scope is closed
 * runs under the wrapper of the pull, or of the follow's close, that adds
 * it, so that a request one a pull, or the follow's close, adds then sends
 * to the Engine's origin is taken as one of the SDK's, which differs from
 * Effect alone. What code that kept that scope, or a scope or fiber it made
 * from it, does through it from a context outside the call runs in that
 * code's own context: a request either sends outside a call is the
 * program's own, and its span is the program's tracer's own, the Site and
 * the key among what it may hold. One that keeps the context it was added
 * in, as one `Effect.addFinalizer` or `Effect.acquireRelease` adds, runs in
 * that context, with the wrapper of the pull, or of the follow's close,
 * that added it: a request it sends to the Engine's origin is taken as one
 * of the SDK's, named by its route, or by its method alone where no route
 * is its, which differs from Effect alone, where it is exported with its
 * URL. A transport that writes a request's URL onto a span itself, under a
 * name of its own, records what it writes; and so does a program that
 * annotates spans with a request's values itself, through the context, on
 * the SDK's call spans as on its own. A client span a program makes within
 * a call that holds a run of a method, whatever it is, a URL on the
 * Engine's origin as `url.full`, in any spelling of it, and a `url.path`,
 * in the order Effect's client writes a request's, whether the program
 * writes them itself or through the context's annotations, is taken for one
 * of the SDK's requests whatever else it holds: it is named by the last
 * such run's method and route, by its method alone where no route is its,
 * or `HTTP`, with `_OTHER` as its method, for a method that is not one of
 * HTTP's own, and loses its URL; and so is one whose last method has no
 * `url.full` after it, whatever runs come before it, named by that method
 * alone, or `HTTP`, which is decided first where a span is both. That takes
 * in a request to another origin made within a call under annotations that
 * name the Engine's origin, and one whose redaction throws before its URL
 * is written: the SDK decides by nothing that a span of its own could fail
 * to hold, since one it missed would be exported with its request's values.
 * Both are decided once, at the span's first read that is not of an
 * attribute, or at its end, from what was written before then, so a span
 * decided then to be neither keeps what is written on it after, as written.
 * A request whose own accessors throw as Effect's client reads them before
 * it writes anything on the span, with a name generator of the program's
 * that names a span by the request's values, has its span named as that
 * generator names it, where what was written before, the context's
 * annotations among it, makes it neither of the two kinds of span above
 * that are taken, and as above where they do: Effect's client has then
 * written nothing on the span, no method, no URL and no header. And within
 * a call the SDK stands between the HTTP client and the tracer
 * (`urlDecidedSpan`): code that reads the tracer's own state during a call,
 * a span's identity as an object, the moment the tracer is asked for a
 * span, or the order of calls on it, may see the stand-in and its timing,
 * and a tracer that looks spans or links up by their identity as objects
 * may not find the stand-in or the link it was given, while what the tracer
 * exports from a span's ids and fields is as above. A tracer that throws as
 * it is asked for a span, or as an attribute is written: since the SDK
 * keeps a span's writes until it decides it, and its `error.type` until it
 * ends, the throw can come later than under Effect alone, so that the span
 * can be ended or left unended, and the call can end, otherwise than under
 * Effect alone; whatever it does, no span of the SDK's requests holds a
 * query, the key, a path parameter's value, or a name that holds one,
 * beyond what the limits above allow. A follow runs in a scope of its own,
 * closed under the wrapper as the follow ends; each pull, and that close,
 * runs with the scope of the context it runs in, as under Effect alone, so
 * that what either adds to that scope is the caller's, run where Effect
 * alone runs it, as above. Whether a failure of a finalizer after the
 * follow's consumer stops is recorded on the follow's own span can differ
 * from Effect alone. No span of the SDK's requests holds a query, the key,
 * a path parameter's value, or a name that holds one, from what the SDK or
 * Effect's client writes, and the caller gets every failure it would get
 * without it.
 */
const inRouteSpan = (engine: URL) => <A, E, R>(send: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(routedTracer(engine), (routed) => send.pipe(Effect.withTracer(routed)))

/**
 * `stream`, a call's stream of what the Engine answers, with each of its
 * pulls, and the close of a scope of its own, run as `inRouteSpan` runs a
 * call, under a wrapper of the tracer of the context each runs in, so that
 * a request to the Engine's origin made as its body is read, or as a
 * finalizer of its own scope runs, a transport's among them, is one of the
 * SDK's too. Each runs with the scope of the context it runs in, as under
 * Effect alone: what a pull, or a finalizer of the follow's own scope, adds
 * to that scope is the caller's, run where Effect alone runs it. One that
 * keeps no context of its own runs in the context that closes that scope,
 * or, added once that scope is closed, at once in the context that adds it,
 * and one that keeps the context it was added in keeps the wrapper of the
 * pull, or the close, that added it.
 */
const inRouteStream = (engine: URL) => {
  const underWrapper = inRouteSpan(engine)
  return <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
    Stream.fromChannel(Channel.fromTransform((_upstream, streamScope: Scope.Scope) =>
      Effect.gen(function*() {
        const scope = yield* Scope.make()
        // Closed as the scope the stream is run in closes, in the context it is closed in, under its own wrapper, not
        // in the first pull's context, which `Effect.addFinalizer` would restore.
        yield* Scope.addFinalizerExit(streamScope, (exit) => underWrapper(Scope.close(scope, exit)))
        // Each pull runs in the context it is pulled in, under a wrapper made from its own tracer, so that a pull under
        // another tracer, or another switch of tracing, is traced as it says; `Stream.toPull` would keep the first
        // pull's context for every pull after it.
        const pull = yield* Channel.toPullScoped(stream.channel, scope)
        return underWrapper(pull)
      })
    ))
}

/** The wrapper of the context's tracer that `inRouteSpan` runs a call's whole read with, and `inRouteStream` a stream. */
const routedTracer = (engine: URL) =>
  Effect.gen(function*() {
    const tracer = yield* Effect.tracer
    return Tracer.make({
      span: (asked) => {
        const options = {
          ...asked,
          parent: Option.map(asked.parent, own),
          links: asked.links.map(ownLink)
        }
        if (decidedByTheSdk.has(asked)) {
          // Passed on marked, so that a call further out, which asks for the span next, passes it on too.
          decidedByTheSdk.add(options)
          return tracer.span(options)
        }
        if (options.kind !== "client") return tracer.span(options)
        const { proxy, span } = urlDecidedSpan(tracer, options, engine)
        madeBy.set(proxy, span)
        return proxy
      },
      ...(tracer.context === undefined ? {} : { context: tracer.context })
    })
  })

/**
 * Gives up the body of `response`, an answer the client does not read: hands
 * it over from Effect's response and cancels it, so that a transport's body
 * is released at once, its cancel's failure being nothing of the caller's. A
 * transport whose answers are not the runtime's `Response`s keeps its own,
 * and is told by its request's signal, aborted as the request's scope closes.
 */
const giveUp = (response: HttpClientResponse.HttpClientResponse): void => {
  Option.match(HttpClientResponse.toWeb(response), {
    onNone: () => undefined,
    onSome: ({ body }) => void body?.cancel().catch(() => undefined)
  })
}

/** Whether `status` is a redirect's, one of 300 to 399. */
const isRedirect = (status: number): boolean => status >= 300 && status <= 399

/**
 * The failure of a request whose answer was a redirect, which the client
 * does not follow: an `UnexpectedResponse` that names the answer's status
 * and, at most, the origin its `Location` names, never its path or query,
 * which may hold what the caller would not have quoted, nor user
 * information, which no origin holds. The `Location` is read against the URL
 * the answer came from, as its transport gives it, after any redirect that
 * transport followed, or else the URL of the request it answers. No origin
 * is named when the `Location` is missing, cannot be read, has none, as a
 * `data:` URL, or holds the client's `key`, as an answer that echoes it
 * would. The Engine answers with no redirect; a transport that follows
 * redirects hides one from the client, which then reads what it was led to.
 */
const redirected = (
  url: string,
  response: HttpClientResponse.HttpClientResponse,
  key: Redacted.Redacted
): UnexpectedResponse => {
  const location = response.headers["location"]
  const origin = location === undefined
    ? undefined
    : URL.parse(location, response.url === "" ? response.request.url : response.url)?.origin
  const named =
    origin === undefined || origin === "null" || origin.toLowerCase().includes(Redacted.value(key).toLowerCase())
      ? undefined
      : origin
  return new UnexpectedResponse({
    url,
    status: response.status,
    reason: `it is a redirect${named === undefined ? "" : ` to ${named}`}, which the client does not follow`
  })
}

/**
 * A refusal of a request before it is sent, of one the Engine would refuse
 * or that no request can carry, as the Engine reports an `InvalidRequest`:
 * with no request id, since the Engine never saw it.
 */
const refusedHere = (error: InvalidRequest): RefusedWith<InvalidRequest> =>
  refusal(error, toErrorBody(error), errorInfo.InvalidRequest.status)

/** A refusal before sending (`refusedHere`) of an invalid request, for the reason `message`. */
const invalid = (message: string) => refusedHere(new InvalidRequest({ message }))

/**
 * What a value is, in words, when JSON has no form of it, in a place where
 * `JSON.stringify` would write it as something else or leave it out, so
 * that what is sent is not what the caller gave: a number that is not
 * finite, which it writes as `null`, and so a `NaN` `referer` as one from no
 * page; a function or a symbol, which it leaves out of an object, so that a
 * misspelt field holding one is not seen, or writes as `null` in an array;
 * `undefined` in an array, which it writes as `null`; or a bigint, which it
 * cannot write at all. `undefined` as an object's field is left out, as a
 * field not given, and is no reason.
 */
const noJsonForm = (value: unknown, inArray: boolean): string | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? undefined : String(value)
  if (typeof value === "function") return "a function"
  if (typeof value === "symbol") return "a symbol"
  if (typeof value === "bigint") return "a bigint"
  return inArray && value === undefined ? "undefined in a list" : undefined
}

/** `object`'s own data property `key`, read without running a getter: `undefined` for an accessor or none. */
const ownData = (object: object, key: string): unknown => Reflect.getOwnPropertyDescriptor(object, key)?.value

/**
 * The properties every realm's `Object.prototype` is made with, by
 * ECMAScript and its Annex B, none of them enumerable, each but `__proto__`
 * a method.
 */
const objectPrototypeNames = [
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__"
] as const

/**
 * Whether `prototype` is the `Object.prototype` of some realm, this one's or
 * another's: an object of no prototype that holds, as its own, one of the
 * methods every realm's `Object.prototype` is made with
 * (`objectPrototypeNames`), made in the realm whose `Object.prototype` it
 * is: a function whose prototype is a `Function.prototype` whose own
 * prototype is `prototype`, as each of those methods, a built-in function of
 * its realm, has. Only descriptors and prototypes are read, so that no
 * getter runs. So one is told whatever has been added to it or taken from
 * it, short of all of those methods. An object of no prototype that a
 * program makes, as defaults of `Object.create(null)` given a `toString` of
 * its own, or the prototype of a class that extends `null`, holds no such
 * method: its methods were made in the program's realm, whose
 * `Object.prototype` it is not. An object would pass only if made to, as one
 * whose method's prototype was set to make it so: this guards against a
 * mistake, not against code written to get past it.
 */
const isObjectPrototype = (prototype: object): boolean =>
  Reflect.getPrototypeOf(prototype) === null && objectPrototypeNames.some((name) => {
    const method: unknown = Reflect.getOwnPropertyDescriptor(prototype, name)?.value
    const functions = typeof method === "function" ? Reflect.getPrototypeOf(method) : null
    return functions !== null && Reflect.getPrototypeOf(functions) === prototype
  })

/**
 * Whether `prototype` is the `Array.prototype` of some realm: an array, as
 * every realm's `Array.prototype` is, whose own prototype is the
 * `Object.prototype` of some realm (`isObjectPrototype`). Any other array
 * made by the language's ordinary means has an `Array.prototype`, or a
 * prototype of a class that extends `Array`, as its prototype, so an array
 * a program uses as a prototype is not taken for one.
 */
const isArrayPrototype = (prototype: object): boolean => {
  const above = Reflect.getPrototypeOf(prototype)
  return Array.isArray(prototype) && above !== null && isObjectPrototype(above)
}

/**
 * The first enumerable property `value` inherits and does not hold itself,
 * of a symbol key or of text, which JSON does not write, or `undefined`: a
 * value or a getter, not a method, which is no data of the caller's. It
 * is looked for in each of `value`'s prototypes in turn, up to the first that
 * is null, the `Object.prototype` of some realm (`isObjectPrototype`), or the
 * `Array.prototype` of some realm (`isArrayPrototype`), so that what a
 * program has added to either of those is not taken for the caller's. A
 * property a nearer prototype holds, or `value` itself, shadows one of the
 * same key further on. Keys are read by their descriptors, so that no
 * getter runs.
 */
const inheritedKey = (value: object): string | symbol | undefined => {
  const held = new Set(Reflect.ownKeys(value))
  let prototype = Reflect.getPrototypeOf(value)
  while (prototype !== null && !isObjectPrototype(prototype) && !isArrayPrototype(prototype)) {
    for (const key of Reflect.ownKeys(prototype)) {
      const inherited = Reflect.getOwnPropertyDescriptor(prototype, key)
      if (!held.has(key) && inherited?.enumerable === true && typeof inherited.value !== "function") return key
      held.add(key)
    }
    prototype = Reflect.getPrototypeOf(prototype)
  }
  return undefined
}

/**
 * Whether `value` is a raw JSON value, made by `JSON.rawJSON`, which JSON
 * writes as the text it holds, not as the object it is: told by the
 * runtime's own `JSON.isRawJSON`, by its slot, of any realm. A runtime
 * without it has no raw JSON values either.
 */
const isRawJson = (value: object): boolean => {
  const isRaw: unknown = Reflect.get(JSON, "isRawJSON")
  return typeof isRaw === "function" && Reflect.apply(isRaw, JSON, [value]) === true
}

/**
 * Each wrapper object's slot, read by its primitive's own `valueOf`, which
 * throws for an object that has not that slot, of any realm.
 */
const wrapperSlots = [
  ["Number", (value: object) => Number.prototype.valueOf.call(value)],
  ["String", (value: object) => String.prototype.valueOf.call(value)],
  ["Boolean", (value: object) => Boolean.prototype.valueOf.call(value)],
  ["BigInt", (value: object) => BigInt.prototype.valueOf.call(value)],
  ["Symbol", (value: object) => Symbol.prototype.valueOf.call(value)]
] as const

/**
 * The kind of wrapper object `value` is, by its slot (`wrapperSlots`), or
 * `undefined` for any other object: so that one made with a plain
 * prototype, as by `Reflect.construct(Number, [1], Object)`, is told as well
 * as one of its own kind's prototype. JSON converts a Number or String
 * object as `ToNumber` or `ToString` does, through what it finds on the
 * object and its prototype, so it writes `Reflect.construct(Number, [1],
 * Object)` as `null`, though it holds 1, and `Reflect.construct(String,
 * ["a"], Object)` as `"[object String]"`. It writes a Boolean object as the
 * value it wraps, read from its slot; a Symbol object as an ordinary
 * object, its own enumerable properties of text keys alone, `{}` with none;
 * and a BigInt object not at all. `BigInt` and `Symbol` each throw when
 * called with a new target, as by `new` or `Reflect.construct`, so a BigInt
 * or Symbol object of a plain prototype is made only by replacing its
 * prototype after it was made, which is outside the guard; their entries
 * are kept, as they cost nothing.
 */
const wrapperKind = (value: object): string | undefined =>
  wrapperSlots.find(([, read]) => Result.isSuccess(Result.try(() => read(value))))?.[0]

/** The kind of an object that is not plain data, in words: the name its prototype's own `constructor` has, if any. */
const kindOf = (prototype: object): string | undefined => {
  const made = ownData(prototype, "constructor")
  const name = typeof made === "function" ? ownData(made, "name") : undefined
  return typeof name === "string" && name !== "" ? `an instance of ${name}` : undefined
}

/** A property's key as a refusal names it: text as JSON writes it, a symbol as its description shows it. */
const keyName = (key: string | symbol): string => typeof key === "symbol" ? String(key) : JSON.stringify(key)

/** Whether `key` is an index of an array of `length` items, which JSON writes, from 0 to `length` less one. */
const isIndexBelow = (key: string, length: number): boolean => /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < length

/**
 * Why `value`, an object `JSON.stringify` is about to write, is not plain
 * data, in words, or `undefined` when it is: plain data is an array, or an
 * object whose prototype is null or the `Object.prototype` of some realm
 * (`isObjectPrototype`), with no own property JSON does not write and no
 * enumerable property it inherits and does not hold itself (`inheritedKey`).
 * JSON writes an array's items, from its `length`, and an object's own
 * enumerable properties of text keys. So an array with a named property, or
 * an object with a property of a symbol key or one not enumerable, would be
 * sent without it; an array or an object that inherits an enumerable
 * property, as one made by `Object.create` from defaults, or an instance of
 * a class whose prototype holds one, would be sent without what it inherits,
 * save an index below its length that an array inherits, which JSON writes
 * in a hole's place, and which is refused as a hole (`firstHole`); an object
 * of any other kind would be sent as its own enumerable properties alone, as
 * `{}` for a `Map`, without what it holds otherwise; a wrapper object as
 * `wrapperKind` says; and a raw JSON value (`isRawJson`) would be sent as
 * the text it holds, such as `null`, a `referer` from no page, without this
 * check seeing it. For an array, what it inherits is named; for an object of
 * another kind, its kind when it has a name, and what it inherits otherwise,
 * so that a refusal names what would be lost when its kind does not say
 * more. A hole in an array is found before JSON walks into it (`firstHole`).
 * Keys are read by their descriptors, so that no getter runs.
 */
const notPlainData = (value: object): string | undefined => {
  if (isRawJson(value)) return "is a raw JSON value, which is not plain data"
  const inherits = (key: string | symbol) => `inherits the property ${keyName(key)}, which JSON does not write`
  if (Array.isArray(value)) {
    const inherited = inheritedKey(value)
    if (inherited !== undefined) return inherits(inherited)
    const length = Reflect.get(value, "length")
    const named = Reflect.ownKeys(value).find((key) =>
      key !== "length" && !(typeof key === "string" && typeof length === "number" && isIndexBelow(key, length))
    )
    return named === undefined ? undefined : `is a list with the property ${keyName(named)}, which JSON does not write`
  }
  const prototype = Reflect.getPrototypeOf(value)
  if (prototype !== null && !isObjectPrototype(prototype)) {
    const kind = kindOf(prototype)
    if (kind !== undefined) return `is ${kind}, which is not plain data`
    const inherited = inheritedKey(value)
    return inherited === undefined ? "is an object of another kind, which is not plain data" : inherits(inherited)
  }
  const wrapper = wrapperKind(value)
  if (wrapper !== undefined) return `is a ${wrapper} object, which is not plain data`
  const hidden = Reflect.ownKeys(value).find((key) =>
    typeof key === "symbol" || Reflect.getOwnPropertyDescriptor(value, key)?.enumerable !== true
  )
  return hidden === undefined ? undefined : `has the property ${keyName(hidden)}, which JSON does not write`
}

/**
 * The first index of `list` below its `length` that it does not hold
 * itself, a hole, which JSON writes as `null` or fills from the list's
 * prototype, or `undefined` when it has none: looked for before JSON walks
 * into the list, so that a list whose length JSON cannot write is told by
 * its hole too. It counts up from 0 against the indexes the list holds, and
 * stops at the first it does not, so a long list with few items costs
 * little.
 */
const firstHole = (list: object): number | undefined => {
  const length = Reflect.get(list, "length")
  const indexes = new Set(Reflect.ownKeys(list))
  const size = typeof length === "number" ? length : 0
  for (let index = 0; index < size; index += 1) if (!indexes.has(String(index))) return index
  return undefined
}

/** The place of `key` of the object at `place`: an array's index bare, an object's key as JSON writes it. */
const placeOf = (place: string, key: string, inArray: boolean): string =>
  `${place}[${inArray ? key : JSON.stringify(key)}]`

/** A place in a request as a refusal names it: `the request` for its top. */
const placeName = (place: string): string => place === "" ? "the request" : place

/** The message refusing a request that cannot be written as JSON, with the reason `why` when one is known. */
const unwritableMessage = (why?: string) =>
  `the request cannot be written as JSON${why === undefined ? "" : `: ${why}`}`

/**
 * Why `JSON.stringify` could not write a request, in words: that writing
 * the value at `place` threw, as a getter or `toJSON` of it may, with the
 * message of what was thrown when that is an own data property of it, as an
 * `Error`'s is, of any realm, or a class's, read so that no getter runs;
 * none when it is empty.
 */
const thrownReason = (error: unknown, place: string): string => {
  const message = (typeof error === "object" || typeof error === "function") && error !== null
    ? Result.getOrUndefined(Result.try(() => ownData(error, "message")))
    : undefined
  return `writing ${placeName(place)} threw${typeof message === "string" && message !== "" ? `: ${message}` : ""}`
}

/**
 * An object `JSON.stringify` is writing: how many keys it will write,
 * `size`, the place of each of them in the request, `placeAt`, in its order,
 * and how many of them it has given the replacer, `given`.
 */
interface Writing {
  readonly holder: object
  readonly size: number
  readonly placeAt: (index: number) => string
  given: number
}

/**
 * `value`, an object `JSON.stringify` is about to write at `place`, as it
 * will write it: an array's indexes below its `length`, counted, never
 * listed, and an object's own enumerable keys of text, in its order, read
 * by their descriptors.
 */
const writingOf = (value: object, place: string): Writing => {
  if (Array.isArray(value)) {
    const length = Reflect.get(value, "length")
    return {
      holder: value,
      size: typeof length === "number" ? length : 0,
      placeAt: (index) => placeOf(place, String(index), true),
      given: 0
    }
  }
  const keys = Reflect.ownKeys(value).filter((key): key is string =>
    typeof key === "string" && Reflect.getOwnPropertyDescriptor(value, key)?.enumerable === true
  )
  return { holder: value, size: keys.length, placeAt: (index) => placeOf(place, keys[index] ?? "", false), given: 0 }
}

/**
 * `request` written as JSON text, as `JSON.stringify` writes it, when it is
 * plain data; or why it cannot be (`unwritableMessage`), naming where, as
 * `["persona"]["os"]` or `["urls"][1]`: at the first value JSON has no form
 * of (`noJsonForm`), the first object that is not plain data
 * (`notPlainData`), or the first object that holds itself, which JSON
 * cannot write; or for a request `JSON.stringify` writes nothing of, as one
 * whose `toJSON` gives `undefined`, or whose writing throws, as a `toJSON`
 * or getter of it may, with a reason found before it threw, or else what it
 * threw and where (`thrownReason`). A hole in a list, an index below its
 * length it does not hold, is refused at its place, found as the list is
 * given before JSON walks into it (`firstHole`), as JSON would write it as
 * `null` or fill it from the list's prototype.
 *
 * The check is made inside the one walk that writes the text,
 * `JSON.stringify`'s own, as its replacer, and not by a walk of its own
 * before it: so each value is judged as `JSON.stringify` has read it, by
 * its own reading of each property, once, after it has applied any
 * `toJSON` as it does, with the key, when that is a function, so that a
 * `Date` or a `URL` is judged as the text it gives; and what is judged is
 * what is written. An object's own keys are read just before
 * `JSON.stringify` lists them to write. It guards against a mistake, not
 * against code written to get past it. A value made by the language's
 * ordinary means, a literal, a constructor, a class, `Object.create`, the
 * result of `JSON.parse` or of a spread, or a built-in such as a `Map`, a
 * `Date` or a typed array, is inside it: refused when it is not plain data,
 * sent when it is; a constructor is one called as `new` calls it. Outside
 * it are a prototype replaced after the value was made, as by
 * `Object.setPrototypeOf` or an assigned `__proto__`, or set as it was made,
 * by `Reflect.construct` with another new target, so that a built-in holds
 * its data in slots behind a plain prototype; a built-in prototype the
 * program changed; and an object that answers differently each time it is
 * read, as a `Proxy`, a getter that gives another value each time or
 * changes the object, or a `toJSON` that gives other things at other times.
 */
const asJson = (request: unknown): Result.Result<string, string> => {
  // Where each object written so far is in the request: the replacer is called with the object holding a value. An
  // object is written once where it stands, so an object whose place is above the one it is now given holds itself.
  const places = new WeakMap<object, string>()
  // The objects JSON is writing, outermost first: JSON reads a value, by a getter or a `toJSON` of it, before the
  // replacer is given it, so a throw belongs to the next key of the innermost object it has not finished.
  const writing: Array<Writing> = []
  let refused: string | undefined
  const replacer = function(this: object, key: string, value: unknown): unknown {
    // Once a value is refused, the replacer gives `undefined` for each value JSON gives it after, which JSON has read,
    // by any getter or `toJSON` of it, and writes as nothing or as `null`, without walking into an object, in text that
    // is not sent.
    if (refused !== undefined) return undefined
    // JSON is back at `this`, so each object it began since has been written.
    while (writing.length > 0 && writing.at(-1)?.holder !== this) writing.pop()
    const current = writing.at(-1)
    if (current !== undefined) current.given += 1
    // The request itself is held by an object of `JSON.stringify`'s own, which `places` has not seen.
    const above = places.get(this)
    const inArray = Array.isArray(this)
    const place = above === undefined ? "" : placeOf(above, key, inArray)
    const noForm = noJsonForm(value, inArray)
    const object = typeof value === "object" && value !== null ? value : undefined
    // A hole in a list, found before JSON walks into it, at its own place.
    const hole = object !== undefined && Array.isArray(object) ? firstHole(object) : undefined
    if (hole !== undefined) {
      refused = `${placeOf(place, String(hole), true)} is a hole in the list, ` +
        "which JSON would fill from its prototype or write as null"
      return undefined
    }
    const holder = object === undefined ? undefined : places.get(object)
    const reason = noForm !== undefined
      ? `is ${noForm}, which JSON has no form of`
      : holder !== undefined && place.startsWith(`${holder}[`)
      ? `is ${placeName(holder)} itself, which holds it, so JSON cannot write it`
      : object === undefined
      ? undefined
      : notPlainData(object)
    if (reason !== undefined) {
      refused = `${placeName(place)} ${reason}`
      return undefined
    }
    if (object !== undefined) {
      places.set(object, place)
      writing.push(writingOf(object, place))
    }
    return value
  }
  const text = Result.try((): string | undefined => JSON.stringify(request, replacer))
  if (Result.isFailure(text)) {
    // The key JSON was reading as it threw: of the innermost object it had not finished, or the request itself.
    const reading = writing.findLast((each) => each.given < each.size)
    const at = reading === undefined ? "" : reading.placeAt(reading.given)
    return Result.fail(unwritableMessage(refused ?? thrownReason(text.failure, at)))
  }
  return refused === undefined && text.success !== undefined
    ? Result.succeed(text.success)
    : Result.fail(unwritableMessage(refused))
}

/**
 * `text` written as one segment of a request's path, for a route that names
 * what it is about by it, `what`, such as a job's id: refused, before
 * anything is sent, when it is `.` or `..`, which a URL reads as a step
 * through the path rather than as a segment, or when it holds half of a
 * character, which no URL can carry.
 */
const segment = (text: string, what: string): Effect.Effect<string, RefusedWith<InvalidRequest>> =>
  text === "." || text === ".."
    ? Effect.fail(invalid(`${text} is no ${what}: no path can name it`))
    : !text.isWellFormed()
    ? Effect.fail(invalid(`A ${what} is text that is well formed: this one holds half of a character`))
    : Effect.succeed(encodeURIComponent(text))

/** A job's id, as a request's parameters give it, and its path. */
interface Job {
  readonly params: { readonly id: JobId }
  readonly path: string
}

/**
 * A job's id as a request's path takes it, or a refusal of one no path can
 * name: an id that is not text, as a program without types may give one,
 * an empty one, which leaves the path no segment for it, and one `segment`
 * refuses. The Engine gives no job such an id.
 */
const job = (id: string): Effect.Effect<Job, RefusedWith<InvalidRequest>> =>
  typeof (id as unknown) !== "string"
    ? Effect.fail(invalid("A job's id is text"))
    : id === ""
    ? Effect.fail(invalid("A job's id is text that is not empty"))
    : Effect.map(
      segment(id, "job's id"),
      (written) => ({ params: { id: JobId.make(id) }, path: `/v1/jobs/${written}` })
    )

/** A Site, as a route about its Playbook names it: its path parameter, and the path the request goes to. */
interface NamedSite {
  readonly params: { readonly site: string }
  readonly path: string
}

const isSiteName = Schema.is(SiteName)

/**
 * The Site `site` as a route about its Playbook names it, refused as the
 * Engine refuses it before anything is sent: empty text, text longer than a
 * DNS name, and text no path segment can carry (`segment`). Which text is a
 * Site, and which a host inside one, is the Engine's to read, by the Public
 * Suffix List.
 */
const namedSite = (site: string): Effect.Effect<NamedSite, RefusedWith<InvalidRequest>> =>
  // Its length first, so that no text longer than a Site may be is encoded.
  !isSiteName(site)
    ? Effect.fail(invalid("A Site is a host name, such as example.com, of at most 253 bytes"))
    : Effect.map(segment(site, "Site"), (written) => ({ params: { site }, path: `/v1/playbooks/${written}` }))

/**
 * A refusal, before anything is sent, of a call's options, as a program
 * without types may give them (`refusalOf`). So that a misspelled `cursor`
 * fails in the caller's program, rather than read the first part again and
 * again, as the REST API refuses a query parameter it does not take.
 */
const optionsOf = (
  options: unknown,
  known: ReadonlyArray<string>
): Effect.Effect<void, RefusedWith<InvalidRequest>> => {
  const refused = refusalOf(options, known)
  return refused === undefined ? Effect.void : Effect.fail(refused)
}

/**
 * The refusal of a call's options, as a program without types may give
 * them, or none: when they are given and are not an object, or hold an
 * option the call does not take, one of `keysOf` that is not in `known`.
 */
const refusalOf = (options: unknown, known: ReadonlyArray<string>): RefusedWith<InvalidRequest> | undefined => {
  if (options === undefined) return undefined
  if (typeof options !== "object" || options === null) return invalid("a call's options are an object")
  const unknownKeys = keysOf(options).filter((key) => !known.includes(key))
  return unknownKeys.length === 0
    ? undefined
    : invalid(
      unknownKeys.length === 1
        ? `the option ${unknownKeys.join(", ")} is not one this call takes`
        : `the options ${unknownKeys.join(", ")} are not ones this call takes`
    )
}

/**
 * The names an option may have in `options`: each of its own properties'
 * names, and those of each of its prototypes, as a class's getter or field
 * gives an option, but a prototype's `constructor` and its methods, which no
 * option is. The prototypes end before one that has no prototype of its own,
 * as `Object`'s, in this realm or another's.
 */
const keysOf = (options: object): ReadonlyArray<string> => {
  const keys = Object.getOwnPropertyNames(options)
  for (
    let at: unknown = Object.getPrototypeOf(options);
    typeof at === "object" && at !== null && Object.getPrototypeOf(at) !== null;
    at = Object.getPrototypeOf(at)
  ) {
    const prototype = at
    keys.push(
      ...Object.getOwnPropertyNames(prototype).filter((key) =>
        key !== "constructor" && typeof Object.getOwnPropertyDescriptor(prototype, key)?.value !== "function"
      )
    )
  }
  return keys
}

/**
 * `AbortSignal`'s own read of `aborted`, which only a signal it made can
 * answer; a runtime that gives it none is left to `instanceof` alone, as no
 * other check is then to be had.
 */
// Taken from its prototype to be called with another `this`, which is the check.
// oxlint-disable-next-line typescript/unbound-method
const abortedOfSignal = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get

/** Whether `value` is an `AbortSignal` the runtime made, not one that only has its prototype. */
const isSignal = (value: unknown): value is AbortSignal => {
  if (!(value instanceof AbortSignal)) return false
  if (abortedOfSignal === undefined) return true
  try {
    abortedOfSignal.call(value)
    return true
  } catch {
    return false
  }
}

/**
 * The signal of a call of the Promise client, from its options as a program
 * without types may give them, read once, as by a getter: none, or an
 * `AbortSignal` the runtime made. Options that are given and are not an
 * object, that hold an option the call does not take, one not in `known`
 * (`refusalOf`), or whose signal is not such an `AbortSignal`, are refused
 * before anything is sent.
 */
export const checkedSignal = (
  options: unknown,
  known: ReadonlyArray<string>
): Result.Result<AbortSignal | undefined, RefusedWith<InvalidRequest>> => {
  const refused = refusalOf(options, known)
  if (refused !== undefined) return Result.fail(refused)
  const signal = typeof options === "object" && options !== null && "signal" in options ? options.signal : undefined
  return signal === undefined || isSignal(signal)
    ? Result.succeed(signal)
    : Result.fail(invalid("signal is an AbortSignal"))
}

/**
 * `body`, read through a stream whose cancel begins `body`'s and does not
 * wait on it: a cancel that fails is no read's and no caller's, and one that
 * waits, as on the request's own signal, which aborts only once the read's
 * cleanup has run, would hold that cleanup, and its caller, open. `body` is
 * released as it ends, fails or is cancelled.
 */
const unheld = (body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const read = await reader.read().catch((failure: unknown) => {
        reader.releaseLock()
        throw failure
      })
      if (read.done) {
        reader.releaseLock()
        controller.close()
      } else controller.enqueue(read.value)
    },
    cancel: (reason) => {
      reader.cancel(reason).catch(() => undefined)
      reader.releaseLock()
    }
  }, { highWaterMark: 0 })
}

/**
 * The body of `response` as a stream, read from the runtime's own response
 * when it has one, `unheld`: so its cleanup waits on no cancel of the body's
 * and cannot fail, and the request's signal aborts as the stream ends. That
 * cleanup still takes a few microtasks, which a caller's own can come
 * between, so a follow tells its failure before it (`OnReadFailure`).
 */
const bodyOf = (
  response: HttpClientResponse.HttpClientResponse
): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> =>
  Option.match(HttpClientResponse.toWeb(response), {
    onNone: () => response.stream,
    onSome: ({ body }) =>
      body === null
        ? response.stream
        : Stream.fromReadableStream({
          evaluate: () => unheld(body),
          onError: (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.DecodeError({ request: response.request, response, cause })
            })
        })
  })

/**
 * What a follow of a job's events tells as one of its reads fails, where
 * the failure happens, before the failed read's cleanup runs: nothing, unless
 * a caller provides it. The Promise client notes by it which came first of a
 * follow's failure and its caller's abort or close, so that a caller's action
 * made while that cleanup runs, in microtasks, comes after the failure.
 */
export const OnReadFailure = Context.Reference<(failure: CallFailure<XrioError>) => void>(
  "xrio/sdk/Calls/OnReadFailure",
  { defaultValue: () => () => undefined }
)

/** Tells `OnReadFailure` of a failure of `stream`'s, where it happens. */
const toldOnFailure = <A, E extends CallFailure<XrioError>, R>(
  stream: Stream.Stream<A, E, R>
): Stream.Stream<A, E, R> =>
  stream.pipe(Stream.tapError((failure) => Effect.map(OnReadFailure, (told) => told(failure))))

/**
 * Whether `event` is its job's end, the last event a follow of it gives: a
 * Batch's `batchEnded`, or the `jobEnded` of a job of any other kind, one
 * this client does not know among them (`isJobEnd`).
 */
export const endsJob = (event: ReadJobEventResponse): boolean => isJobEnd(event.data)

/** The options of a read of a part of a job's pages, its own, beside any its caller's client takes. */
export const jobPartOptions = ["cursor"] as const

/** The options of a follow of a job's events, its own, beside any its caller's client takes. */
export const jobEventsOptions = ["after"] as const

const encodeLastEventId = Schema.encodeUnknownEffect(LastEventId)

const isCursor = Schema.is(ReadJobCursor)

/**
 * The event a follower saw last, as `Last-Event-ID` gives it, checked by the
 * contract's own `LastEventId`, as the Engine checks the header: a refusal
 * of a number that is no event's sequence.
 */
const lastEvent = (
  after: number | undefined
): Effect.Effect<{ readonly "last-event-id"?: number }, RefusedWith<InvalidRequest>> =>
  after === undefined
    ? Effect.succeed({})
    : encodeLastEventId(after).pipe(
      Effect.as({ "last-event-id": after }),
      Effect.mapError((error) => invalid(`after is no event's sequence: ${error.message}`))
    )

/**
 * The calls of a client of the Engine at `options.url`, sending its key with
 * each request through `httpClient`. The options are checked, and the key
 * read, once, here, as `checked` says. A request is first decoded as the Engine decodes
 * it, by the contract's decoder, so that one with a field its operation
 * does not take fails with `InvalidRequest` before anything is sent; each
 * request is made by the contract's `RestApi`, and each answer read by the
 * reading's schemas, open to a newer Engine.
 */
export const make = Effect.fn("Calls.make")(function*(httpClient: HttpClient.HttpClient, options: Options) {
  const { base, key } = yield* checked(options)

  const engine = new URL(base)
  const keyed = httpClient.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(key)))
  // Each request belongs to its call's scope, a one-shot call's or, for a follow, its stream's: so that it is aborted,
  // and its connection closed, as the call ends, whether it succeeded, failed, as on a redirect, or was interrupted.
  const scoped = HttpClient.withScope(keyed)
  const api = yield* HttpApiClient.makeWith(RestApi, { httpClient: scoped, baseUrl: base })
  const urls = HttpApiClient.urlBuilder(RestApi, { baseUrl: base })

  /**
   * The sending of `request` to `url` as its caller wrote it: written once
   * as JSON text, which `decode`, the contract's decoder, checks as the
   * Engine checks it, and which is then the body as it is, so that what is
   * checked is what is sent, whatever object the caller gave, and the
   * client fills in no default, which the Engine applies as it decodes the
   * request, so that a newer Engine whose default has changed applies its
   * own to what the caller did not name. A request that cannot be written as
   * JSON, that holds a value JSON would write as another or leave out
   * (`asJson`), or that does not decode, is refused before anything is sent.
   */
  const checkedAndSent = (
    request: unknown,
    decode: (input: unknown) => Effect.Effect<unknown, InvalidRequest>,
    url: string
  ): Effect.Effect<
    Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError, Scope.Scope>,
    RefusedWith<InvalidRequest>
  > =>
    Effect.gen(function*() {
      const written = asJson(request)
      if (Result.isFailure(written)) return yield* invalid(written.failure)
      const text = written.success
      yield* decode(JSON.parse(text)).pipe(Effect.mapError(refusedHere))
      // The request is written, as the call reads it, before this pause, and sent after it. A `toJSON` or getter of
      // it may have aborted the caller's signal as it was written, and the Promise client's `runPromiseExit` hears
      // that signal only once the fiber first pauses: this pause lets it stop the call before the request begins.
      yield* Effect.yieldNow
      return scoped.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyText(text, "application/json")))
    })

  /**
   * Sends one request to `path`, its whole read under the wrapper of the
   * caller's tracer (`inRouteSpan`), `send` giving its answer unread: its body
   * read whole, a read the connection's failure ends being
   * `EngineUnreachable`; a status of success read as JSON by `schema`, the
   * operation's result as a client reads it; a redirect's as the redirect
   * the client does not follow (`answerTo`); any other status as the error
   * it reports (`errorOf`), with the operation's errors, `tags`.
   */
  const call = <S extends Schema.Top & { readonly DecodingServices: never }, Tag extends XrioError["_tag"]>(
    path: string,
    tags: ReadonlyArray<Tag>,
    send: Effect.Effect<
      HttpClientResponse.HttpClientResponse,
      HttpClientError.HttpClientError | Schema.SchemaError,
      Scope.Scope
    >,
    schema: S
  ): Effect.Effect<{ readonly value: S["Type"]; readonly status: number }, CallFailure<ErrorOf<Tag>>> => {
    const sent = `${base}${path}`
    const decode = Schema.decodeUnknownEffect(schema)
    return Effect.gen(function*() {
      const response = yield* answerTo(send, sent, key)
      const { status } = response
      const json = yield* jsonOf(sent, response)
      if (status < 200 || status > 299) return yield* errorOf(tags, sent, status, json)
      const value = yield* decode(json).pipe(
        Effect.mapError((refused) =>
          new UnexpectedResponse({
            url: sent,
            status,
            reason: `its body is not what the contract declares: ${refused.message}`
          })
        )
      )
      return { value, status }
    }).pipe(
      // The request's scope, which closes as the call ends, under the wrapper.
      Effect.scoped,
      inRouteSpan(engine)
    )
  }

  /**
   * A Fetch of `request`, as its caller wrote it, once `decode` has checked
   * it as the Engine checks it (`checkedAndSent`), whose result `schema`
   * reads: a result of the other kind is an `UnexpectedResponse`, and each
   * failed page's error is checked (`checkedPage`).
   */
  const fetchAs = <S extends typeof ReadFetchResponse | typeof ReadFetchUrlsResponse>(
    request: unknown,
    decode: (input: unknown) => Effect.Effect<unknown, InvalidRequest>,
    schema: S
  ) =>
    Effect.gen(function*() {
      const send = yield* checkedAndSent(request, decode, urls.fetch.fetch())
      const { status, value } = yield* call("/v1/fetch", declaredErrors["fetch.fetch"], send, schema)
      if ("pages" in value.data) yield* checkedPages(`${base}/v1/fetch`, status, value.data.pages)
      return value
    })

  /**
   * The part of a job's pages after the one `cursor` names, or the first
   * without it, as the Engine bounds a part: each failed page's error is
   * checked as a Fetch of several URLs' is (`checkedPage`).
   */
  const jobPart = Effect.fnUntraced(function*(
    id: string,
    reading: { readonly cursor?: string } = {}
  ) {
    yield* optionsOf(reading, jobPartOptions)
    const { params, path } = yield* job(id)
    // Read as a program without types may give it, and read as it is got, as by a getter: a cursor as a part's
    // `next` is read (`ReadJobCursor`), which a URL can carry; its form and meaning are the Engine's to judge.
    const cursor: unknown = reading.cursor
    if (cursor !== undefined && !isCursor(cursor)) {
      return yield* invalid("cursor is text that is not empty and is well formed, as a part's next is")
    }
    const pagesPath = `${path}/pages`
    // A cursor is the Engine's opaque text: sent as the caller gave it, a part's `next` among them, for the Engine
    // to judge, its `invalid_request` passing through, and so written into the query here, not by the contract's
    // schema of today's form of one.
    const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`
    const asked = HttpClientRequest.get(`${urls.job.pages({ params, query: {} })}${query}`)
    const { status, value } = yield* call(
      pagesPath,
      declaredErrors["job.pages"],
      scoped.execute(asked),
      ReadJobPartResponse
    )
    yield* checkedPages(`${base}${pagesPath}`, status, value.data.pages)
    return value
  }, inOperation("Calls.jobPart"))

  // Each operation in a span of its own (`inOperation`), which quotes nothing of its failure.
  const getJob = Effect.fnUntraced(function*(id: string) {
    const { params, path } = yield* job(id)
    const { value } = yield* call(
      path,
      declaredErrors["job.get"],
      api.job.get({ params, responseMode: "response-only" }),
      ReadJobResponse
    )
    return value
  }, inOperation("Calls.getJob"))

  /**
   * A job's events after `after`, as the Engine streams them, or, at or
   * past an ended job's end, a Batch's `batchEnded` or another kind's
   * `jobEnded`, that end again. A failure
   * once the stream has begun is the stream's: its connection cut, or what
   * arrived on it not decoding. Once the job's end has arrived,
   * the stream ends there, whether or not the Engine has closed it.
   */
  const follow = (target: Job, after: number | undefined) =>
    Effect.gen(function*() {
      const headers = yield* lastEvent(after)
      const url = `${base}${target.path}/events`
      const response = yield* answerTo(
        api.job.events({ params: target.params, headers, responseMode: "response-only" }),
        url,
        key
      )
      const { status } = response
      if (status < 200 || status > 299) {
        return yield* errorOf(declaredErrors["job.events"], url, status, yield* jsonOf(url, response))
      }
      // The one value the HTTP client gives, which is all the check can read. A runtime's `fetch` joins several
      // fields with a comma, which the grammar refuses outside a quoted value, so that one of server-sent events
      // does not pass for all; but two whose joined text is itself one such type pass, and a client that keeps one
      // field of several, as Node's `http` module keeps the first, gives that one alone.
      const contentType = response.headers["content-type"] ?? ""
      if (!isEventStream(contentType)) {
        return yield* new UnexpectedResponse({
          url,
          status,
          reason: `it is ${contentType || "untyped"}, not server-sent events`
        })
      }
      return bodyOf(response).pipe(
        Stream.decodeText(),
        // A follow reads an event of any length the Engine sends, as `pages` reads a page of any length: a `pageEnded`
        // carries its page whole. The decoder refuses an event when, at the end of a piece it is given, what it holds of
        // it passes `maxEventSize`, and no length passes infinity.
        Stream.pipeThroughChannel(Sse.decode({ maxEventSize: Number.POSITIVE_INFINITY })),
        // Mapped where it fails, as `Stream.catch` would close the failed stream first, before `toldOnFailure`.
        Stream.mapError((cause): CallFailure<JobError> =>
          HttpClientError.isHttpClientError(cause)
            ? unreachable(url, cause)
            : new UnexpectedResponse({ url, status, reason: "its events are not server-sent events" })
        ),
        Stream.mapEffect((event): Effect.Effect<ReadJobEventResponse, CallFailure<JobError>> => {
          if (event.event !== "failed") return eventOf(url, status, event)
          const read = parsed(event.data)
          return read === undefined
            ? Effect.fail(new UnexpectedResponse({ url, status, reason: "its failed event is not JSON" }))
            : errorOf(declaredErrors["job.events"], url, status, read.json)
        }),
        toldOnFailure,
        Stream.takeUntil(endsJob)
      )
    }).pipe(Stream.unwrap, inRouteStream(engine))

  /**
   * The failure of a follow of a job's events after `after` that the Engine
   * closed before the job's end, a Batch's `batchEnded` or any other kind's
   * `jobEnded`, `last` being the last event it gave: an answer that ended
   * before it was whole, as when the Engine stops mid-stream, since the
   * Engine ends every follow of a job with that job's end, so that no
   * follower takes the end of a stream for the end of its job, and can
   * follow it again after the last event it gave.
   */
  const endedEarly = (target: Job, after: number | undefined, last: number | undefined) => {
    const point = last ?? after
    return new EngineUnreachable({
      url: `${base}${target.path}/events`,
      reason: point === undefined
        ? "its events ended before its end, a batchEnded or a jobEnded, or a failed event came, and before any event: " +
          "follow it again"
        : "its events ended before its end, a batchEnded or a jobEnded, or a failed event came, after the event " +
          `numbered ${point}: ` +
          "follow it again after it"
    })
  }

  const calls: Calls = {
    health: call(
      "/v1/health",
      declaredErrors["engine.health"],
      api.engine.health({ responseMode: "response-only" }),
      ReadHealthResponse
    )
      .pipe(Effect.map(({ value }) => value), inOperation("Calls.health")),
    fetch: Effect.fnUntraced(function*(request) {
      return yield* fetchAs(request, decodeFetchRequest, ReadFetchResponse)
    }, inOperation("Calls.fetch")),
    fetchUrls: Effect.fnUntraced(function*(request) {
      return yield* fetchAs(request, decodeFetchUrlsRequest, ReadFetchUrlsResponse)
    }, inOperation("Calls.fetchUrls")),
    search: Effect.fnUntraced(function*(request) {
      const send = yield* checkedAndSent(request, decodeSearchRequest, urls.search.search())
      const { value } = yield* call("/v1/search", declaredErrors["search.search"], send, ReadSearchResponse)
      return value
    }, inOperation("Calls.search")),
    map: Effect.fnUntraced(function*(request) {
      const send = yield* checkedAndSent(request, decodeMapRequest, urls.map.map())
      const { value } = yield* call("/v1/map", declaredErrors["map.map"], send, ReadMapResponse)
      return value
    }, inOperation("Calls.map")),
    submitBatch: Effect.fnUntraced(function*(request) {
      const send = yield* checkedAndSent(request, decodeBatchRequest, urls.batch.submit())
      const { value } = yield* call("/v1/batch", declaredErrors["batch.submit"], send, ReadBatchResponse)
      return value
    }, inOperation("Calls.submitBatch")),
    submitCrawl: Effect.fnUntraced(function*(request) {
      const send = yield* checkedAndSent(request, decodeCrawlRequest, urls.crawl.submit())
      const { value } = yield* call("/v1/crawl", declaredErrors["crawl.submit"], send, ReadCrawlResponse)
      return value
    }, inOperation("Calls.submitCrawl")),
    getJob,
    jobEvents: (id, following = {}) =>
      inStreamOperation(
        "Calls.jobEvents",
        Effect.gen(function*() {
          yield* optionsOf(following, jobEventsOptions)
          const target = yield* job(id)
          // Read once, for the request and a failure's point to follow again from, as a getter may give another each
          // time.
          const after = following.after
          // Whether this follow gave the job's end, and the sequence of the last event it gave.
          let last: number | undefined
          let ended = false
          return follow(target, after).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                last = event.data.sequence
                ended = endsJob(event)
              })
            ),
            Stream.concat(
              Stream.fromEffectDrain(
                Effect.suspend(() => ended ? Effect.void : Effect.fail(endedEarly(target, after, last)))
              )
            )
          )
        })
      ),
    jobPart,
    everyJobPage: (id) =>
      inStreamOperation(
        "Calls.everyJobPage",
        Effect.succeed(
          Stream.paginate(
            undefined as string | undefined,
            (cursor) =>
              Effect.map(
                jobPart(id, cursor === undefined ? {} : { cursor }),
                ({ data }) => {
                  // A part's pages, of whichever kind it is.
                  const pages: ReadonlyArray<ReadJobPage> = data.pages
                  return [pages, Option.fromUndefinedOr(data.next)] as const
                }
              )
          )
        )
      ),
    cancelJob: Effect.fnUntraced(function*(id) {
      const { params, path } = yield* job(id)
      const { value } = yield* call(
        path,
        declaredErrors["job.cancel"],
        api.job.cancel({ params, responseMode: "response-only" }),
        ReadJobResponse
      )
      return value
    }, inOperation("Calls.cancelJob")),
    showPlaybook: Effect.fnUntraced(function*(site) {
      const { params, path } = yield* namedSite(site)
      const { value } = yield* call(
        path,
        declaredErrors["playbook.show"],
        api.playbook.show({ params, responseMode: "response-only" }),
        ReadPlaybookResponse
      )
      return value
    }, inOperation("Calls.showPlaybook")),
    resetPlaybook: Effect.fnUntraced(function*(site) {
      const { params, path } = yield* namedSite(site)
      const { value } = yield* call(
        path,
        declaredErrors["playbook.reset"],
        api.playbook.reset({ params, responseMode: "response-only" }),
        ReadPlaybookResetResponse
      )
      return value
    }, inOperation("Calls.resetPlaybook"))
  }
  return calls
})
