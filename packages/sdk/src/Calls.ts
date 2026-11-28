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
  type ActionFailed,
  type Blocked,
  decodeBatchRequest,
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  ErrorBody,
  errorInfo,
  ErrorType,
  type ForbiddenTarget,
  fromErrorBody,
  type Internal,
  InvalidRequest,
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
} from "@xrio/contract"
import { Context, Effect, Option, Result, Schema, Stream } from "effect"
import { Sse } from "effect/encoding"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { EngineUnreachable, reportOf, UnexpectedResponse, UnknownError } from "./ClientError.ts"
import { checked, type Options } from "./Options.ts"
import {
  ReadBatchCursor,
  ReadBatchEventResponse,
  type ReadBatchPage,
  ReadBatchPartResponse,
  ReadBatchResponse,
  ReadBlockedDetails,
  ReadErrorBody,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  ReadPlaybookResetResponse,
  ReadPlaybookResponse
} from "./Reading.ts"
import type { BatchRequest, FetchRequest, FetchUrlsRequest } from "./Requests.ts"

/** The errors every request can end with, before or apart from its operation. */
export type EveryRequestError = Unauthorized | InvalidRequest | Internal

/** The errors a Fetch can end with, of one URL or several. */
export type FetchError = EveryRequestError | ForbiddenTarget | Blocked | NavigationFailed | Timeout | ActionFailed

/** The errors a request about a Batch can end with: those of every request, and `NotFound` for a Batch there is not. */
export type BatchError = EveryRequestError | NotFound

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
  readonly submitBatch: (
    request: BatchRequest
  ) => Effect.Effect<typeof ReadBatchResponse.Type, CallFailure<EveryRequestError>>
  readonly getBatch: (id: string) => Effect.Effect<typeof ReadBatchResponse.Type, CallFailure<BatchError>>
  readonly batchEvents: (
    id: string,
    options?: { readonly after?: number }
  ) => Stream.Stream<ReadBatchEventResponse, CallFailure<BatchError>>
  readonly cancelBatch: (id: string) => Effect.Effect<typeof ReadBatchResponse.Type, CallFailure<BatchError>>
  readonly showPlaybook: (
    site: string
  ) => Effect.Effect<typeof ReadPlaybookResponse.Type, CallFailure<EveryRequestError>>
  readonly resetPlaybook: (
    site: string
  ) => Effect.Effect<typeof ReadPlaybookResetResponse.Type, CallFailure<EveryRequestError>>
  readonly batchPart: (
    id: string,
    options?: { readonly cursor?: string }
  ) => Effect.Effect<ReadBatchPartResponse, CallFailure<BatchError>>
  readonly everyBatchPage: (id: string) => Stream.Stream<ReadBatchPage, CallFailure<BatchError>>
}

/** The errors of every request, by tag, as the contract's `RestApi` declares them. */
const everyRequest = ["Unauthorized", "InvalidRequest", "Internal"] as const satisfies ReadonlyArray<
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

/** The errors of a request about a Batch, by tag. */
const batchErrors = [...everyRequest, "NotFound"] as const satisfies ReadonlyArray<BatchError["_tag"]>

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
  "batch.submit": everyRequest,
  "batch.get": batchErrors,
  "batch.events": batchErrors,
  "batch.pages": batchErrors,
  "batch.cancel": batchErrors,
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
const checkedPage = (url: string, status: number, where: string, page: ReadBatchPage) =>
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
 * a part of a Batch's, checked by its place (`checkedPage`).
 */
const checkedPages = (url: string, status: number, pages: ReadonlyArray<ReadBatchPage>) =>
  Effect.forEach(pages, (page, position) => checkedPage(url, status, `pages[${position}]`, page), { discard: true })

/** Every error's tag, as a page's error may be any. */
const everyErrorTag = XrioError.members.map((member) => member.fields._tag.schema.literal)

/** Of an event's data, what tells it apart from another: its kind and its sequence, whatever they are. */
const EventHead = Schema.Struct({
  data: Schema.Struct({ type: Schema.String, sequence: Schema.Unknown }),
  meta: Schema.Unknown
})

const readEventHead = Schema.decodeUnknownOption(EventHead)
const readEvent = Schema.decodeUnknownEffect(ReadBatchEventResponse)

/**
 * A Batch's event as its stream gave it, read as a client reads one: its
 * data JSON with the event and the request's `meta`; its name and its id its
 * payload's type and sequence; and the whole read by `ReadBatchEventResponse`,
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

/** The answer to the request `send` makes to `url`, unread, or `EngineUnreachable` when none came. */
const answerTo = <R>(
  send: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError | Schema.SchemaError, R>,
  url: string
) =>
  send.pipe(
    // The request was decoded by the contract's own schema, so encoding it cannot fail.
    Effect.catchTag("SchemaError", (error) => Effect.die(error)),
    Effect.mapError((error) => unreachable(url, error))
  )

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
 * `text` written as one segment of a request's path, for a route that names
 * what it is about by it, `what`, such as a Batch's id: refused, before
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

/** A Batch's id, as a request's parameters give it, and its path. */
interface Job {
  readonly params: { readonly id: JobId }
  readonly path: string
}

/**
 * A Batch's id as a request's path takes it, or a refusal of one no path can
 * name: an id that is not text, as a program without types may give one,
 * an empty one, which leaves the path no segment for it, and one `segment`
 * refuses. The Engine gives no Batch such an id.
 */
const job = (id: string): Effect.Effect<Job, RefusedWith<InvalidRequest>> =>
  typeof (id as unknown) !== "string"
    ? Effect.fail(invalid("A Batch's id is text"))
    : id === ""
    ? Effect.fail(invalid("A Batch's id is text that is not empty"))
    : Effect.map(
      segment(id, "Batch's id"),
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
 * What a follow of a Batch's events tells as one of its reads fails, where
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

/** Whether `event` is its Batch's end, the last event a follow of it gives. */
export const isBatchEnd = (event: ReadBatchEventResponse): boolean => event.data.type === "batchEnded"

/** The options of a read of a part of a Batch's pages, its own, beside any its caller's client takes. */
export const batchPartOptions = ["cursor"] as const

/** The options of a follow of a Batch's events, its own, beside any its caller's client takes. */
export const batchEventsOptions = ["after"] as const

const encodeLastEventId = Schema.encodeUnknownEffect(LastEventId)

const isCursor = Schema.is(ReadBatchCursor)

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

  const keyed = httpClient.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(key)))
  const api = yield* HttpApiClient.makeWith(RestApi, { httpClient: keyed, baseUrl: base })
  // A follow's request belongs to the follow's scope, which ends with its stream: so that its connection closes
  // as the stream ends, whether it ended, failed, as for an answer that is not events, or was left.
  const scopedApi = yield* HttpApiClient.makeWith(RestApi, { httpClient: HttpClient.withScope(keyed), baseUrl: base })
  const urls = HttpApiClient.urlBuilder(RestApi, { baseUrl: base })

  /**
   * The sending of `request` to `url` as its caller wrote it: written once
   * as JSON text, which `decode`, the contract's decoder, checks as the
   * Engine checks it, and which is then the body as it is, so that what is
   * checked is what is sent, whatever object the caller gave, and the
   * client fills in no default, which the Engine applies as it decodes the
   * request, so that a newer Engine whose default has changed applies its
   * own to what the caller did not name. A request that cannot be written as
   * JSON, or that does not decode, is refused before anything is sent.
   */
  const checkedAndSent = (
    request: unknown,
    decode: (input: unknown) => Effect.Effect<unknown, InvalidRequest>,
    url: string
  ): Effect.Effect<
    Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
    RefusedWith<InvalidRequest>
  > =>
    Effect.gen(function*() {
      const text = yield* Effect.try({
        try: () => JSON.stringify(request),
        catch: () => invalid("the request cannot be written as JSON")
      })
      // `JSON.stringify` gives no text for what JSON has no form of, as `undefined` or a function.
      if (text === undefined) return yield* invalid("the request cannot be written as JSON")
      yield* decode(JSON.parse(text)).pipe(Effect.mapError(refusedHere))
      // The request is written, as the call reads it, before this pause, and sent after it. A `toJSON` or getter of
      // it may have aborted the caller's signal as it was written, and the Promise client's `runPromiseExit` hears
      // that signal only once the fiber first pauses: this pause lets it stop the call before the request begins.
      yield* Effect.yieldNow
      return keyed.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyText(text, "application/json")))
    })

  /**
   * Sends one request to `path`, `send` giving its answer unread: its body
   * read whole, a read the connection's failure ends being
   * `EngineUnreachable`; a status of success read as JSON by `schema`, the
   * operation's result as a client reads it; any other status as the error
   * it reports (`errorOf`), with the operation's errors, `tags`.
   */
  const call = <S extends Schema.Top & { readonly DecodingServices: never }, Tag extends XrioError["_tag"]>(
    path: string,
    tags: ReadonlyArray<Tag>,
    send: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError | Schema.SchemaError>,
    schema: S
  ): Effect.Effect<{ readonly value: S["Type"]; readonly status: number }, CallFailure<ErrorOf<Tag>>> => {
    const sent = `${base}${path}`
    const decode = Schema.decodeUnknownEffect(schema)
    return Effect.gen(function*() {
      const response = yield* answerTo(send, sent)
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
      Effect.tapError((failure) =>
        failure._tag === "Refused" && failure.error.requestId !== undefined
          ? Effect.annotateCurrentSpan("xrio.request_id", failure.error.requestId)
          : Effect.void
      )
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
   * The part of a Batch's pages after the one `cursor` names, or the first
   * without it, as the Engine bounds a part: each failed page's error is
   * checked as a Fetch of several URLs' is (`checkedPage`).
   */
  const batchPart = Effect.fn("Calls.batchPart")(function*(
    id: string,
    reading: { readonly cursor?: string } = {}
  ) {
    yield* optionsOf(reading, batchPartOptions)
    const { params, path } = yield* job(id)
    // Read as a program without types may give it, and read as it is got, as by a getter: a cursor as a part's
    // `next` is read (`ReadBatchCursor`), which a URL can carry; its form and meaning are the Engine's to judge.
    const cursor: unknown = reading.cursor
    if (cursor !== undefined && !isCursor(cursor)) {
      return yield* invalid("cursor is text that is not empty and is well formed, as a part's next is")
    }
    const pagesPath = `${path}/pages`
    // A cursor is the Engine's opaque text: sent as the caller gave it, a part's `next` among them, for the Engine
    // to judge, its `invalid_request` passing through, and so written into the query here, not by the contract's
    // schema of today's form of one.
    const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`
    const { status, value } = yield* call(
      pagesPath,
      declaredErrors["batch.pages"],
      keyed.execute(HttpClientRequest.get(`${urls.batch.pages({ params, query: {} })}${query}`)),
      ReadBatchPartResponse
    )
    yield* checkedPages(`${base}${pagesPath}`, status, value.data.pages)
    return value
  })

  const getBatch = Effect.fn("Calls.getBatch")(function*(id: string) {
    const { params, path } = yield* job(id)
    const { value } = yield* call(
      path,
      declaredErrors["batch.get"],
      api.batch.get({ params, responseMode: "response-only" }),
      ReadBatchResponse
    )
    return value
  })

  /**
   * A Batch's events after `after`, as the Engine streams them, or, at or
   * past an ended Batch's `batchEnded`, that end again. A failure
   * once the stream has begun is the stream's: its connection cut, or what
   * arrived on it not decoding. Once the Batch's `batchEnded` has arrived,
   * the stream ends there, whether or not the Engine has closed it.
   */
  const follow = (batch: Job, after: number | undefined) =>
    Effect.gen(function*() {
      const headers = yield* lastEvent(after)
      const url = `${base}${batch.path}/events`
      const response = yield* answerTo(
        scopedApi.batch.events({ params: batch.params, headers, responseMode: "response-only" }),
        url
      )
      const { status } = response
      if (status < 200 || status > 299) {
        return yield* errorOf(declaredErrors["batch.events"], url, status, yield* jsonOf(url, response))
      }
      const contentType = response.headers["content-type"] ?? ""
      if (!/^text\/event-stream\s*(;|$)/i.test(contentType)) {
        return yield* new UnexpectedResponse({
          url,
          status,
          reason: `it is ${contentType || "untyped"}, not server-sent events`
        })
      }
      return bodyOf(response).pipe(
        Stream.decodeText(),
        Stream.pipeThroughChannel(Sse.decode()),
        // Mapped where it fails, as `Stream.catch` would close the failed stream first, before `toldOnFailure`.
        Stream.mapError((cause): CallFailure<BatchError> =>
          HttpClientError.isHttpClientError(cause)
            ? unreachable(url, cause)
            : new UnexpectedResponse({ url, status, reason: "its events are not server-sent events" })
        ),
        Stream.mapEffect((event): Effect.Effect<ReadBatchEventResponse, CallFailure<BatchError>> => {
          if (event.event !== "failed") return eventOf(url, status, event)
          const read = parsed(event.data)
          return read === undefined
            ? Effect.fail(new UnexpectedResponse({ url, status, reason: "its failed event is not JSON" }))
            : errorOf(declaredErrors["batch.events"], url, status, read.json)
        }),
        toldOnFailure,
        Stream.takeUntil(isBatchEnd)
      )
    }).pipe(Stream.unwrap)

  /**
   * The failure of a follow of a Batch's events after `after` that the
   * Engine closed before the Batch's `batchEnded`, `last` being the last
   * event it gave: an answer that ended before it was whole, as when the
   * Engine stops mid-stream, since the Engine ends every follow of a Batch
   * with that Batch's end, so that no follower takes the end of a stream for
   * the end of its Batch, and can follow it again after the last event it
   * gave.
   */
  const endedEarly = (batch: Job, after: number | undefined, last: number | undefined) => {
    const point = last ?? after
    return new EngineUnreachable({
      url: `${base}${batch.path}/events`,
      reason: point === undefined
        ? "its events ended before the Batch did, before the first: follow it again"
        : `its events ended before the Batch did, after the event numbered ${point}: follow it again after it`
    })
  }

  const calls: Calls = {
    health: call(
      "/v1/health",
      declaredErrors["engine.health"],
      api.engine.health({ responseMode: "response-only" }),
      ReadHealthResponse
    )
      .pipe(Effect.map(({ value }) => value), Effect.withSpan("Calls.health")),
    fetch: Effect.fn("Calls.fetch")(function*(request) {
      return yield* fetchAs(request, decodeFetchRequest, ReadFetchResponse)
    }),
    fetchUrls: Effect.fn("Calls.fetchUrls")(function*(request) {
      return yield* fetchAs(request, decodeFetchUrlsRequest, ReadFetchUrlsResponse)
    }),
    submitBatch: Effect.fn("Calls.submitBatch")(function*(request) {
      const send = yield* checkedAndSent(request, decodeBatchRequest, urls.batch.submit())
      const { value } = yield* call("/v1/batch", declaredErrors["batch.submit"], send, ReadBatchResponse)
      return value
    }),
    getBatch,
    batchEvents: (id, following = {}) =>
      Stream.unwrap(Effect.gen(function*() {
        yield* optionsOf(following, batchEventsOptions)
        const batch = yield* job(id)
        // Read once, for the request and a failure's point to follow again from, as a getter may give another each time.
        const after = following.after
        // Whether this follow gave the Batch's end, and the sequence of the last event it gave.
        let last: number | undefined
        let ended = false
        return follow(batch, after).pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              last = event.data.sequence
              ended = isBatchEnd(event)
            })
          ),
          Stream.concat(
            Stream.fromEffectDrain(
              Effect.suspend(() => ended ? Effect.void : Effect.fail(endedEarly(batch, after, last)))
            )
          )
        )
      })).pipe(Stream.withSpan("Calls.batchEvents")),
    batchPart,
    everyBatchPage: (id) =>
      Stream.paginate(
        undefined as string | undefined,
        (cursor) =>
          Effect.map(
            batchPart(id, cursor === undefined ? {} : { cursor }),
            ({ data }) => [data.pages, Option.fromUndefinedOr(data.next)] as const
          )
      ).pipe(Stream.withSpan("Calls.everyBatchPage")),
    cancelBatch: Effect.fn("Calls.cancelBatch")(function*(id) {
      const { params, path } = yield* job(id)
      const { value } = yield* call(
        path,
        declaredErrors["batch.cancel"],
        api.batch.cancel({ params, responseMode: "response-only" }),
        ReadBatchResponse
      )
      return value
    }),
    showPlaybook: Effect.fn("Calls.showPlaybook")(function*(site) {
      const { params, path } = yield* namedSite(site)
      const { value } = yield* call(
        path,
        declaredErrors["playbook.show"],
        api.playbook.show({ params, responseMode: "response-only" }),
        ReadPlaybookResponse
      )
      return value
    }),
    resetPlaybook: Effect.fn("Calls.resetPlaybook")(function*(site) {
      const { params, path } = yield* namedSite(site)
      const { value } = yield* call(
        path,
        declaredErrors["playbook.reset"],
        api.playbook.reset({ params, responseMode: "response-only" }),
        ReadPlaybookResetResponse
      )
      return value
    })
  }
  return calls
})
