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
import { Context, Effect, Option, Redacted, Result, Schema, Scope, Stream } from "effect"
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
   * Sends one request to `path`, `send` giving its answer unread: its body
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
      // The request's scope, which closes as the call ends.
      Effect.scoped,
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
      scoped.execute(HttpClientRequest.get(`${urls.batch.pages({ params, query: {} })}${query}`)),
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
        api.batch.events({ params: batch.params, headers, responseMode: "response-only" }),
        url,
        key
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
        // A follow reads an event of any length the Engine sends, as `pages` reads a page of any length: a `pageEnded`
        // carries its page whole. The decoder refuses an event when, at the end of a piece it is given, what it holds of
        // it passes `maxEventSize`, and no length passes infinity.
        Stream.pipeThroughChannel(Sse.decode({ maxEventSize: Number.POSITIVE_INFINITY })),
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
        ? "its events ended before a batchEnded or a failed event came, and before any event: follow it again"
        : `its events ended before a batchEnded or a failed event came, after the event numbered ${point}: ` +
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
