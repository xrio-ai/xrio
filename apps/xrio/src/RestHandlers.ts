// SPDX-License-Identifier: AGPL-3.0-only
import {
  type BatchEvent,
  BatchPartResponse,
  type BatchResponse,
  BatchServerEvent,
  decodeBatchRequest,
  decodeFetchBody,
  type FetchResponse,
  FetchUrlsRequest,
  type FetchUrlsResponse,
  Internal,
  InvalidRequest,
  maxRequestBodyBytes,
  type Playbook as ContractPlaybook,
  RestApi,
  toErrorBody,
  toServerErrorEvent,
  toServerEvent,
  type XrioError
} from "@xrio/contract"
import { Batcher, Fetcher, Playbook, Site } from "@xrio/engine"
import { ByteSize, Cause, Effect, Layer, Option, Schema, Semaphore, Stream } from "effect"
import { HttpIncomingMessage, type HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, OpenApi } from "effect/http-api"
import { randomUUID } from "node:crypto"

/**
 * Runs the operation `name`'s `answer` under a new request id, in a span of
 * its own that records the id, as every log line it writes does: so that a
 * trace can be found from the id a client reports. An error it ends with is
 * answered with that id, in the contract's shape at its own status, and a
 * defect as `internal`, its cause logged under the id first.
 */
export const withRequestId = <A, R>(name: string, answer: (requestId: string) => Effect.Effect<A, XrioError, R>) =>
  Effect.suspend(() => {
    const requestId = randomUUID()
    return answer(requestId).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError("The Engine failed to answer a request", Cause.die(defect)).pipe(
          Effect.andThen(Effect.fail(new Internal({ message: "The Engine failed to answer the request" })))
        )
      ),
      Effect.withSpan(name, { attributes: { "request.id": requestId } }),
      Effect.mapError((error) => toErrorBody(error, requestId)),
      Effect.annotateLogs({ requestId })
    )
  })

/** Checks that an event can be written, as the stream's encoder writes it. */
const encodeServerEvent = Schema.encodeEffect(BatchServerEvent)

/**
 * A Batch's `events` as the server-sent events of the request `requestId`
 * that follows it, in a span of their own that records the id, as their log
 * line does: each event a result under that id, and, should they fail once
 * begun, a last event named `failed` with the error in the contract's
 * shape, its own or `internal` for a defect, its cause logged first. Each
 * event is checked against its schema before it goes, so that one the
 * Engine made that cannot be written, a defect of the Engine's, ends the
 * stream as `internal` too, rather than as Effect's own failure event: at
 * the cost of encoding each event twice.
 */
export const serverEventsOf = (events: Stream.Stream<BatchEvent, XrioError>, requestId: string) =>
  events.pipe(
    Stream.mapEffect((event) => {
      const written = toServerEvent(event, { requestId })
      return encodeServerEvent(written).pipe(Effect.orDie, Effect.as(written))
    }),
    Stream.catchCause((cause) => {
      const error = Option.getOrElse(
        Cause.findErrorOption(cause),
        () => new Internal({ message: "The Batch's events could not be read" })
      )
      return Stream.fromEffect(
        Effect.logError("A Batch's events ended with a failure", cause).pipe(
          Effect.annotateLogs({ requestId }),
          Effect.as(toServerErrorEvent(toErrorBody(error, requestId)))
        )
      )
    }),
    Stream.withSpan("RestApi.events.stream", { attributes: { "request.id": requestId } })
  )

/** Whether a `Content-Type` names JSON, whatever its parameters. */
const namesJson = (contentType: string) => /^application\/json\s*(;|$)/i.test(contentType.trim())

/**
 * A request's body read as JSON, within `maxRequestBodyBytes`: one of a type
 * other than JSON, one longer than the bound, and one that does not read or
 * parse, are each refused with `invalid_request`. Its type is left unchecked
 * when it names none, as a client that sends JSON without saying so does.
 */
const jsonBodyOf = Effect.fn("RestApi.body")(function*(request: HttpServerRequest.HttpServerRequest) {
  const contentType = request.headers["content-type"]
  if (contentType !== undefined && !namesJson(contentType)) {
    return yield* new InvalidRequest({ message: "The Engine takes a request's body as JSON alone" })
  }
  const text = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxRequestBodyBytes)),
    Effect.mapError((error) =>
      new InvalidRequest({
        message: error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
          ? `The request's body is longer than the ${maxRequestBodyBytes.toLocaleString("en-US")} bytes `
            + "the Engine reads of one"
          : "The request's body could not be read"
      })
    )
  )
  return yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => new InvalidRequest({ message: "The request's body is not JSON" })
  })
})

/**
 * The health request's answer, and the OpenAPI document, made from
 * `RestApi` once, as the routes are built, each in a span of its own.
 */
const engineGroup = HttpApiBuilder.group(RestApi, "engine", (handlers) =>
  Effect.gen(function*() {
    const document = yield* Effect.sync((): Record<string, unknown> => ({ ...OpenApi.fromApi(RestApi) }))
    return handlers
      .handle("health", () =>
        withRequestId("RestApi.health", (requestId) =>
          Effect.succeed({ data: { status: "ok" as const }, meta: { requestId } })))
      .handle("openApi", () =>
        Effect.succeed(document).pipe(Effect.withSpan("RestApi.openApi")))
  }))

/**
 * Fetch, as `xrio fetch` runs it: its body decoded as a Fetch of one URL or
 * of several by whether it names `urls`; a request of several URLs whose
 * pages share an option the Fetcher cannot carry out refused as a whole,
 * before anything starts, and otherwise answered with each page's result or
 * error, as one of one URL answers with its result or fails with its error.
 */
const fetchGroup = HttpApiBuilder.group(RestApi, "fetch", (handlers) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    return handlers.handleRaw("fetch", ({ request }) =>
      withRequestId(
        "RestApi.fetch",
        Effect.fnUntraced(function*(requestId): Effect.fn.Return<FetchResponse | FetchUrlsResponse, XrioError> {
          const asked = yield* decodeFetchBody(yield* jsonBodyOf(request))
          if (!(asked instanceof FetchUrlsRequest)) return yield* fetcher.fetch(asked, { requestId })
          yield* Fetcher.checkPageOptions(asked)
          return yield* fetcher.fetchUrls(asked, { requestId })
        })
      ))
  }))

/** A part of a Batch's pages as the JSON of its answer. */
const encodePart = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(BatchPartResponse)))

/** A Batch as the answer to a request about it, under the request's id. */
const batchResponse = (requestId: string) => (data: BatchResponse["data"]): BatchResponse => ({
  data,
  meta: { requestId }
})

/**
 * Batch: a submission, a read and a cancel each answer with the Batch as it
 * then stands, a read of its pages with a part of them, and its events
 * follow it as server-sent events, each under the following request's id.
 * A Batch the Engine does not have is `not_found` before its stream starts;
 * a failure once it has begun ends the stream with a `failed` event in the
 * contract's shape, which a defect does as `internal` (`serverEventsOf`).
 *
 * Parts are read, decoded and encoded as JSON one at a time: one read of a
 * part of large pages holds four to six times its answer's bytes while it
 * does, measured, so that reads side by side would hold as many times that.
 * A read waits for the one before it to have encoded its answer, which
 * then goes out to its client after its turn has ended.
 */
const batchGroup = HttpApiBuilder.group(RestApi, "batch", (handlers) =>
  Effect.gen(function*() {
    const batcher = yield* Batcher.Batcher
    const reading = yield* Semaphore.make(1)
    return handlers
      .handleRaw("submit", ({ request }) =>
        withRequestId("RestApi.submit", (requestId) =>
          jsonBodyOf(request).pipe(
            Effect.flatMap(decodeBatchRequest),
            Effect.flatMap(batcher.submitAndRead),
            Effect.map(batchResponse(requestId))
          )))
      .handle("get", ({ params }) =>
        withRequestId("RestApi.get", (requestId) =>
          Effect.map(batcher.get(params.id), batchResponse(requestId))))
      .handle("cancel", ({ params }) =>
        withRequestId("RestApi.cancel", (requestId) =>
          Effect.map(batcher.cancel(params.id), batchResponse(requestId))))
      .handle("pages", ({ params, query }) =>
        withRequestId("RestApi.pages", (requestId) =>
          reading.withPermit(Effect.gen(function*() {
            const data = yield* batcher.pages(params.id, query.cursor === undefined ? {} : { cursor: query.cursor })
            const body = yield* encodePart({ data, meta: { requestId } }).pipe(Effect.orDie)
            return HttpServerResponse.text(body, { contentType: "application/json" })
          }))))
      .handle("events", ({ headers, params }) =>
        withRequestId("RestApi.events", (requestId) => {
          const lastSeen = headers["last-event-id"]
          const events = batcher.events(params.id, lastSeen === undefined ? {} : { after: lastSeen })
          return Effect.as(batcher.get(params.id), serverEventsOf(events, requestId))
        }))
  }))

/**
 * The Site a route about a Playbook names, as the Engine keeps its
 * Playbooks (`Site.named`): refused with `invalid_request` when it is no
 * host, or a host that is not a Site as the Engine writes one, which names
 * its Site, so that no request covers more than it says, as a pinned Mode's
 * Site is refused in the settings. Nothing of the text is quoted, since
 * the message goes to the Engine's traces too, and the text may be a URL
 * with a password, encoded any number of times, which no cut of a
 * credential reads: even one read as a host, since reading it as one drops
 * the `.` and `..` segments of a path it holds. The Site the Engine read is
 * named, which holds no such thing.
 */
const siteNamed = (name: string): Effect.Effect<Site.Site, InvalidRequest> => {
  const read = Site.named(name)
  if (read._tag === "Site") return Effect.succeed(read.site)
  return Effect.fail(
    new InvalidRequest({
      message: read.site === undefined
        ? "The Site named is no host name: a Site is written as one, such as example.com"
        : `The Site named is not a Site as the Engine writes one; its Site is ${read.site}`
    })
  )
}

/** A Playbook that could not be read or changed, as the Engine answers: its own failure, with the reason. */
const playbookUnavailable = (error: Playbook.PlaybookFailed) =>
  new Internal({ message: `The Site's Playbook could not be read or changed: ${error.reason}` })

/** A Site's Playbook as the contract writes it, with no field for what it does not have. */
const playbookOf = ({ checks, modes, pinnedMode, site }: Playbook.Playbook): ContractPlaybook => ({
  site,
  ...(pinnedMode === undefined ? {} : { pinnedMode }),
  modes,
  ...(checks === undefined ? {} : { checks })
})

/**
 * Playbooks: a Site's read, and its reset, which forgets the Site's attempts
 * and answers with how many there were, 0 for none, each by the Site the
 * path names (`siteNamed`).
 */
const playbookGroup = HttpApiBuilder.group(RestApi, "playbook", (handlers) =>
  Effect.gen(function*() {
    const playbooks = yield* Playbook.Playbooks
    return handlers
      .handle("show", ({ params }) =>
        withRequestId("RestApi.playbook.show", (requestId) =>
          siteNamed(params.site).pipe(
            Effect.flatMap((site) => Effect.mapError(playbooks.show(site), playbookUnavailable)),
            Effect.map((playbook) => ({ data: playbookOf(playbook), meta: { requestId } }))
          )))
      .handle("reset", ({ params }) =>
        withRequestId("RestApi.playbook.reset", (requestId) =>
          siteNamed(params.site).pipe(
            Effect.flatMap((site) =>
              Effect.map(Effect.mapError(playbooks.reset(site), playbookUnavailable), (forgotten) => ({
                data: { site, forgotten },
                meta: { requestId }
              }))
            )
          )))
  }))

/**
 * The handlers of every operation of the REST API, which need the Engine's
 * Fetcher, Batcher and Playbooks.
 */
export const layer = Layer.mergeAll(engineGroup, fetchGroup, batchGroup, playbookGroup)
