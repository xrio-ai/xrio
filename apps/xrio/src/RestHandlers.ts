// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest"
import {
  Batcher,
  Crawler,
  Engine,
  Fetcher,
  JobQueue,
  Jobs,
  Mapper,
  Playbook,
  ReleaseCheck,
  Searcher,
  SessionPool,
  Site
} from "@xrio-ai/engine"
import { ByteSize, Cause, DateTime, Deferred, Effect, Layer, Option, Redacted, Schema, Semaphore, Stream } from "effect"
import { HttpIncomingMessage, type HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder, OpenApi } from "effect/http-api"
import { IncomingMessage, ServerResponse } from "node:http"
import {
  type AutoUpdateInstall,
  type BrowserCheck,
  BrowserProduct,
  BuildVersion,
  decodeBatchRequest,
  decodeCrawlRequest,
  decodeEngineProofRequest,
  decodeEngineStopRequest,
  decodeFetchBody,
  decodeMapRequest,
  decodeSearchRequest,
  type EngineBrowser,
  engineChallengePath,
  engineProofPath,
  type EngineSettings,
  engineStopPath,
  type FetchResponse,
  FetchUrlsRequest,
  type FetchUrlsResponse,
  Internal,
  InvalidRequest,
  type JobEvent,
  JobPartResponse,
  JobServerEvent,
  type KeylessPath,
  type MapResponse,
  maxEngineRequestBytes,
  maxRequestBodyBytes,
  type Playbook as ContractPlaybook,
  RestApi,
  type SearchResponse,
  serverEventsKeepAliveMs,
  toErrorBody,
  toServerErrorEvent,
  toServerEvent,
  Unauthorized,
  type XrioError
} from "xrio-contract"
import { asksStop, proofDigest } from "./EngineProof.ts"
import { declaredMapError } from "./MapErrors.ts"
import { ReadTurn } from "./ReadTurn.ts"
import { withRequestId } from "./RequestIds.ts"
import { declaredSearchError } from "./SearchErrors.ts"
import * as SteadyClock from "./SteadyClock.ts"
import * as StopChallenges from "./StopChallenges.ts"

/** An event as its stream writes it: its data as JSON. */
const encodeServerEvent = Schema.encodeEffect(JobServerEvent)

/**
 * A job's `events`, of any kind, as the server-sent events of the request `requestId`
 * that follows it, each encoded once, its data as JSON, in a span of their
 * own that records the id, as their log line does: each event a result
 * under that id, and, should they fail once begun, a last event named
 * `failed` with the error in the contract's shape, its own or `internal`
 * for a defect, its cause logged first, or `engine_outdated` in its place
 * once the Engine has found its database at a newer release's version
 * (`Engine.outdatedInPlaceOf`). An event the Engine made that its schema
 * refuses, a defect of the Engine's, ends the stream as `internal` too.
 */
export const serverEventsOf = (events: Stream.Stream<JobEvent, XrioError>, requestId: string) =>
  events.pipe(
    Stream.mapEffect((event) => encodeServerEvent(toServerEvent(event, { requestId })).pipe(Effect.orDie)),
    Stream.catchCause((cause) => {
      const error = Option.getOrElse(
        Cause.findErrorOption(cause),
        () => new Internal({ message: "The job's events could not be read" })
      )
      return Stream.fromEffect(
        Effect.logError("A job's events ended with a failure", cause).pipe(
          Effect.annotateLogs({ requestId }),
          Effect.andThen(Engine.outdatedInPlaceOf(error)),
          Effect.flatMap((ended) => encodeServerEvent(toServerErrorEvent(toErrorBody(ended, requestId)))),
          Effect.orDie
        )
      )
    }),
    Stream.withSpan("RestApi.events.stream", { attributes: { "request.id": requestId } })
  )

/**
 * An encoded event's bytes as a server-sent event, as Effect's own stream of
 * them writes it: its id, when it has one, its name, and its data, JSON, which
 * holds no line break, on one line. Written into one buffer of their size, so
 * that the JSON is copied once, from its string; the buffer is then written in
 * slices of it, views and no copy (`slicesOf`).
 */
export const serverEventBytes = (encoded: typeof JobServerEvent.Encoded): Uint8Array => {
  const head = `${"id" in encoded ? `id: ${encoded.id}\n` : ""}event: ${encoded.event}\ndata: `
  const headBytes = Buffer.byteLength(head, "utf8")
  const dataBytes = Buffer.byteLength(encoded.data, "utf8")
  const bytes = Buffer.allocUnsafe(headBytes + dataBytes + 2)
  bytes.write(head, 0, "utf8")
  bytes.write(encoded.data, headBytes, "utf8")
  bytes.write("\n\n", headBytes + dataBytes, "utf8")
  return bytes
}

/** A comment that keeps a stream of events open, as Effect's own stream of them writes it. */
const keepAliveComment = Buffer.from(": keepalive\n\n", "utf8")

/** Whether a `Content-Type` names JSON, whatever its parameters. */
const namesJson = (contentType: string) => /^application\/json\s*(;|$)/i.test(contentType.trim())

/**
 * A request's body read as JSON, within `maxBytes`, `maxRequestBodyBytes`
 * unless given: one of a type other than JSON, one longer than the bound, and
 * one that does not read or parse, are each refused with `invalid_request`.
 * Its type is left unchecked when it names none, as a client that sends JSON
 * without saying so does.
 */
const jsonBodyOf = Effect.fn("RestApi.body")(function*(
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number = maxRequestBodyBytes
) {
  const contentType = request.headers["content-type"]
  if (contentType !== undefined && !namesJson(contentType)) {
    return yield* new InvalidRequest({ message: "The Engine takes a request's body as JSON alone" })
  }
  const text = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.mapError((error) =>
      new InvalidRequest({
        message: error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
          ? `The request's body is longer than the ${maxBytes.toLocaleString("en-US")} bytes `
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
 * The browser `pool` started, as `GET /v1/engine` gives it
 * (`EngineBrowser`): its product and version only where the product is of
 * the usual form (`BrowserProduct`), so that whatever else a browser
 * reports, a path among it, is not given.
 */
export const describedBrowser = (
  pool: Pick<SessionPool.SessionPool["Service"], "browserProduct" | "browserVersion" | "xrioBrowser">
): EngineBrowser =>
  Schema.is(BrowserProduct)(pool.browserProduct) && Schema.is(BuildVersion)(pool.browserVersion)
    ? { product: pool.browserProduct, version: pool.browserVersion, xrioBrowser: pool.xrioBrowser }
    : { xrioBrowser: pool.xrioBrowser }

/** The pool's last browser check (`SessionPool.lastBrowserCheck`), as `GET /v1/engine` gives it. */
const describedBrowserCheck = (check: SessionPool.BrowserCheck): BrowserCheck => ({
  at: DateTime.makeUnsafe(check.at),
  browser: check.headed ? "headed" : "headless",
  result: check.result
})

/**
 * The parts of the Engine's description (`EngineDescription`,
 * `GET /v1/engine`) its server is given: the settings it runs with
 * (`Settings.comparable`), if it was given them, and which requests they are
 * given to (`Server.routes`); a read of the build `autoUpdate` made the
 * default in its browser directory, if it was given one, made for each
 * request; and the warnings it gave as it started of what it did not load,
 * if any.
 * Its browser and its release check's state the handler takes from the
 * Engine itself.
 */
export interface Describing {
  /** The release of `xrio` the Engine runs (`Version.version`), given to every request; none unless given. */
  readonly version?: string | undefined
  /**
   * Whether a client started the Engine in the background (`Finder.startedByClient`), given to every request; none
   * unless given.
   */
  readonly startedByClient?: boolean | undefined
  /** The level of the log the Engine writes, as `--log-level` names it (`LogFile.levelWord`); none unless given. */
  readonly logLevel?: string | undefined
  /**
   * How old a cached result may be for a Fetch an agent asks for that gives
   * no maximum age, as the MCP server's fetch tool takes it, so that
   * `xrio fetch` asks the same; none where the Engine's own setting applies.
   */
  readonly agentMaxAgeMs?: number | undefined
  readonly settings?: EngineSettings | undefined
  /** Whether `request` is given the settings, and the start warnings. */
  readonly showsSettings: (request: HttpServerRequest.HttpServerRequest) => boolean
  /** The build `autoUpdate` made the default, while it is (`BrowserBuilds.lastAutoUpdate`), as read now. */
  readonly lastAutoUpdate?: Effect.Effect<Option.Option<AutoUpdateInstall>> | undefined
  /**
   * The warnings the Engine gave as it started of what it did not load
   * (`StartWarnings`), held to the contract's
   * bounds (`startWarningsOf`), given to the requests the settings are; none
   * if empty.
   */
  readonly startWarnings?: ReadonlyArray<string> | undefined
}

/** A description with no settings, as a test's handlers give. */
const describingNothing: Describing = { showsSettings: () => false }

/**
 * What the Engine answers of itself beside its description: its proof that it
 * holds the key file's key, `key`, made over its own process id and instance
 * (`EngineProof`), and its stop by request (`POST /v1/engine/stop`), taken for
 * a request made with `key` for its own process and instance
 * (`EngineProof.asksStop`) and carried out by `stop` once the answer is
 * written, or its connection closed before it was, each over a connection
 * `onLoopback` admits alone, as is a challenge for the stop
 * (`POST /v1/engine/challenge`). With none, as a test's handlers give, the
 * three are refused.
 */
export interface Proving {
  /** The key file's key, which the proof is made with. */
  readonly key: Redacted.Redacted
  /**
   * The id of this instance of the Engine, as its record gives it
   * (`EngineRecord.instance`), which its proof and a request to stop it
   * cover: made once as `xrio serve` starts, so that no read of the system's
   * later turns a stop away.
   */
  readonly instance: string
  /**
   * Whether `request` came over a connection from a loopback address, to
   * which alone the proof, a challenge for the stop and the stop are given.
   */
  readonly onLoopback: (request: HttpServerRequest.HttpServerRequest) => boolean
  /** Stops the Engine, as SIGTERM does: run once the stop's answer has been written, or its connection closed. */
  readonly stop: Effect.Effect<void>
}

/** Why a proof asked from off loopback is refused (`Proving.onLoopback`), as a `401`. */
const proofRefused = "The Engine gives its proof to a connection from this machine alone"

/**
 * Why a stop is refused, as a `401`, the same whatever was wrong: a digest not
 * made with the key file's key for this Engine's process and instance; a
 * challenge the Engine did not give, gave too long ago or has taken; or a
 * request from off loopback.
 */
const stopRefused = "The Engine is stopped by a request made with the key file's key for this Engine's process and "
  + "instance, and a challenge it gave, over a connection from this machine"

/**
 * The one refusal, as a `401`, of a request to each of the three routes served
 * without a key that is not served: the proof's, and the stop's for a
 * challenge and the stop. The handlers give it, and so does the access check,
 * to a request to one of them from off loopback, whatever key it carries, so
 * that no credential changes the answer (`Server.requireAccess`). It is keyed
 * by the contract's `KeylessPath`, so a path served without a key needs its
 * refusal here.
 */
export const keylessRefusals: { readonly [Path in KeylessPath]: string } = {
  [engineProofPath]: proofRefused,
  [engineChallengePath]: stopRefused,
  [engineStopPath]: stopRefused
}

/**
 * The health request's answer, what the Engine says of itself, and the
 * OpenAPI document, made from `RestApi` once, as the routes are built, each
 * in a span of its own.
 */
const engineGroup = (describing: Describing, proving: Proving | undefined) =>
  HttpApiBuilder.group(RestApi, "engine", (handlers) =>
    Effect.gen(function*() {
      const document = yield* Effect.sync((): Record<string, unknown> => ({ ...OpenApi.fromApi(RestApi) }))
      // The browser the Session Pool started, and what the release check has found as the Engine warns of it.
      const pool = yield* SessionPool.SessionPool
      const releaseCheck = yield* ReleaseCheck.ReleaseCheckStatus
      const browser = describedBrowser(pool)
      const challenges = new StopChallenges.StopChallenges()
      return handlers
        .handle("health", () =>
          withRequestId("RestApi.health", (requestId) =>
            Effect.succeed({ data: { status: "ok" as const }, meta: { requestId } })))
        .handle("describe", ({ request }) =>
          withRequestId("RestApi.describe", (requestId) =>
            Effect.map(
              Effect.all([
                releaseCheck.current,
                describing.lastAutoUpdate ?? Effect.succeedNone,
                pool.lastBrowserCheck
              ]),
              ([found, lastAutoUpdate, lastBrowserCheck]) => ({
                data: {
                  ...(describing.version === undefined ? {} : { version: describing.version }),
                  ...(describing.startedByClient === undefined ? {} : { startedByClient: describing.startedByClient }),
                  ...(describing.logLevel === undefined ? {} : { logLevel: describing.logLevel }),
                  ...(describing.agentMaxAgeMs === undefined ? {} : { agentMaxAgeMs: describing.agentMaxAgeMs }),
                  browser,
                  releaseCheck: found,
                  ...(lastBrowserCheck === undefined
                    ? {}
                    : { lastBrowserCheck: describedBrowserCheck(lastBrowserCheck) }),
                  ...(Option.isSome(lastAutoUpdate) ? { lastAutoUpdate: lastAutoUpdate.value } : {}),
                  ...(describing.settings !== undefined && describing.showsSettings(request)
                    ? { settings: describing.settings }
                    : {}),
                  // Given as the settings are, since a line may name a path of this machine.
                  ...(describing.startWarnings !== undefined && describing.startWarnings.length > 0
                      && describing.showsSettings(request)
                    ? { startWarnings: describing.startWarnings }
                    : {})
                },
                meta: { requestId }
              })
            )))
        .handleRaw("prove", ({ request }) =>
          withRequestId("RestApi.prove", (requestId) =>
            Effect.gen(function*() {
              if (proving === undefined) {
                return yield* new Unauthorized({ message: "This Engine proves no key" })
              }
              if (!proving.onLoopback(request)) {
                return yield* new Unauthorized({ message: keylessRefusals[engineProofPath] })
              }
              // Read by the Engine itself, within a bound of its own, since any process of the machine may send it
              // without a key, and decoded strictly, a field it does not take refused.
              const { challenge } = yield* decodeEngineProofRequest(yield* jsonBodyOf(request, maxEngineRequestBytes))
              const digest = proofDigest(proving.key, challenge, process.pid, proving.instance)
              return { data: { digest }, meta: { requestId } }
            }), { stopsTheEngine: true }))
        .handle("challenge", ({ request }) =>
          withRequestId("RestApi.challenge", (requestId) =>
            Effect.gen(function*() {
              if (proving === undefined || !proving.onLoopback(request)) {
                return yield* new Unauthorized({ message: keylessRefusals[engineChallengePath] })
              }
              return { data: { challenge: challenges.give(yield* SteadyClock.now) }, meta: { requestId } }
            }), { stopsTheEngine: true }))
        .handleRaw("stop", ({ request }) =>
          withRequestId("RestApi.stop", (requestId) =>
            Effect.gen(function*() {
              if (proving === undefined || !proving.onLoopback(request)) {
                return yield* new Unauthorized({ message: keylessRefusals[engineStopPath] })
              }
              // Read as the proof's request is, and taken only with a digest made with the key for this process as
              // its record names it, its id and the id of this instance (`Proving.instance`), and then a challenge
              // this instance gave and has not taken, which it takes in the same step, with no effect between the
              // check and the take. A request whose digest does not hold takes nothing. A stop with no proof set up,
              // or from off loopback, gets the one `401` above, before its body is read; `requireAccess` gives every
              // stop from off loopback that same `401` before it reaches this handler, once its `Host` passes and,
              // with the key off, its `Origin` and `Host` do, so the check above is a second one. Of the stops that
              // pass it, every one refused once its body decodes gets the same `401`, and a body that does not decode
              // is refused with `400`, `invalid_request`, before any digest is checked. `requireAccess` answers some
              // stops before they reach this handler: with `400` for a `Host` the Engine's check refuses, for an
              // `Origin` or a `Host` naming no loopback address with the key off, or for a target that is not a path.
              const asked = yield* decodeEngineStopRequest(yield* jsonBodyOf(request, maxEngineRequestBytes))
              const now = yield* SteadyClock.now
              const taken = asksStop(proving.key, asked.challenge, process.pid, proving.instance, asked.digest)
                && challenges.take(asked.challenge, now)
              if (!taken) {
                return yield* new Unauthorized({ message: keylessRefusals[engineStopPath] })
              }
              // The Engine stops once Node has written its answer (`finish`), or the connection closed before it had
              // (`close`), whichever comes first; served otherwise, as in a test, once the request's scope closes.
              const response = responseOf(request)
              if (response === undefined) {
                yield* Effect.addFinalizer(() =>
                  proving.stop
                )
              } else {
                let stopping = false
                const stopOnce = () => {
                  if (stopping) {
                    return
                  }
                  stopping = true
                  runSoon(proving.stop)
                }
                response.once("finish", stopOnce)
                response.once("close", stopOnce)
              }
              return { data: { status: "stopping" as const }, meta: { requestId } }
            }), { stopsTheEngine: true }))
        .handle("openApi", () => Effect.succeed(document).pipe(Effect.withSpan("RestApi.openApi")))
    }))

/**
 * Fetch, as `xrio fetch` runs it: its body decoded as a Fetch of one URL or
 * of several by whether it names `urls`; a request of several URLs whose
 * pages share what none of them could be fetched with refused as a whole,
 * before anything starts (`Fetcher.refuseShared`); and otherwise answered
 * with each page's result or error, as one of one URL answers with its
 * result or fails with its error.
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
          yield* fetcher.refuseShared(asked)
          return yield* fetcher.fetchUrls(asked, { requestId })
        })
      ))
  }))

/**
 * Search, answered within its request: its body decoded by the contract's
 * decoder, which refuses a field a Search does not take, and run by the
 * Engine's Searcher under the request's id.
 */
const searchGroup = HttpApiBuilder.group(RestApi, "search", (handlers) =>
  Effect.gen(function*() {
    const searcher = yield* Searcher.Searcher
    return handlers.handleRaw("search", ({ request }) =>
      withRequestId(
        "RestApi.search",
        Effect.fnUntraced(function*(requestId): Effect.fn.Return<SearchResponse, XrioError> {
          const asked = yield* decodeSearchRequest(yield* jsonBodyOf(request))
          return yield* searcher.search(asked, { requestId }).pipe(Effect.mapError(declaredSearchError))
        })
      ))
  }))

/**
 * Map, answered within its request: its body decoded by the contract's
 * decoder, which refuses a field a Map does not take, and run by the
 * Engine's Mapper under the request's id, its error as every interface
 * answers it (`declaredMapError`).
 */
const mapGroup = HttpApiBuilder.group(RestApi, "map", (handlers) =>
  Effect.gen(function*() {
    const mapper = yield* Mapper.Mapper
    return handlers.handleRaw("map", ({ request }) =>
      withRequestId(
        "RestApi.map",
        Effect.fnUntraced(function*(requestId): Effect.fn.Return<MapResponse, XrioError> {
          const asked = yield* decodeMapRequest(yield* jsonBodyOf(request))
          return yield* mapper.map(asked, { requestId }).pipe(Effect.mapError(declaredMapError))
        })
      ))
  }))

/** How the REST API sends what it reads of jobs' results: the answers of parts and the events of followers. */
export interface Sending {
  /**
   * How many reads of jobs' results are sent at once at most, each a
   * read of a part or a follower's read of up to ten events; a read waits
   * for a place before it reads. At least 1.
   */
  readonly atOnce: number
  /**
   * How long a send may make no progress before it is ended and its connection
   * closed, as `watchStall` says. The watch looks once in each such time at
   * the socket's completed writes, the bytes Node has written less those it
   * still holds, and ends the send when bytes for it were held at both of two
   * looks and no write of it was completed between: so between this and twice
   * this after it stops. Those bytes include HTTP's own, a response's head and
   * a stream's chunk lines. The handlers give Node an answer's or an event's
   * bytes in slices of at most 64 KiB. Once the socket's buffer is full, Linux
   * completes a write only when about a third of the buffer is free, or when
   * the rest of the write fits, whichever needs more, so a send goes on as
   * long as one of its writes completes between each two looks, however the
   * client spreads what it frees. At least a second, 1,000, and at most
   * 2,147,483,647, the most Node's timers hold.
   */
  readonly stallMs: number
  /**
   * How often a stream of a job's events writes a keep-alive comment, events
   * or not, in milliseconds: `serverEventsKeepAliveMs`, as the contract says,
   * unless given, as a test gives a short one to see a stream begin before
   * its job's first event. At least 1, and at most 2,147,483,647.
   */
  readonly keepAliveMs?: number
}

/**
 * The least of each of `Sending`'s values: one read at once; a stall time
 * of a second, under which a client's pause, or the system's buffer filling,
 * would read as a stall; and a keep-alive interval of 1 ms.
 */
const sendingAtLeast = { atOnce: 1, stallMs: 1_000, keepAliveMs: 1 } as const

/**
 * The most of each of `Sending`'s values that has one: a stall time, and a
 * keep-alive interval, of 2,147,483,647 ms, about 24.8 days, the most Node's
 * timers hold, past which Node runs a timer after 1 ms. A number of reads at
 * once has no most.
 */
const sendingAtMost: { readonly [Setting in keyof Sending]?: number } = {
  stallMs: 2_147_483_647,
  keepAliveMs: 2_147_483_647
}

/** The values a setting of `Sending` takes, as `sendingRefused` gives them, in words. */
export const sendingRange = (refused: { readonly atLeast: number; readonly atMost?: number | undefined }) =>
  refused.atMost === undefined
    ? `a whole number of at least ${refused.atLeast}`
    : `a whole number from ${refused.atLeast} to ${refused.atMost}`

/**
 * The first of `sending`'s values that is not a whole number of at least its
 * `sendingAtLeast`, and of at most its `sendingAtMost` where it has one, none
 * when all are.
 */
export const sendingRefused = (sending: Sending) =>
  (["atOnce", "stallMs", "keepAliveMs"] as const).flatMap((setting) => {
    const value = sending[setting]
    if (value === undefined) return []
    const atMost = sendingAtMost[setting]
    return Number.isInteger(value) && value >= sendingAtLeast[setting] && (atMost === undefined || value <= atMost)
      ? []
      : [{ setting, value, atLeast: sendingAtLeast[setting], ...(atMost === undefined ? {} : { atMost }) }]
  })[0]

/**
 * At most four reads at once, the read in progress among them, each at most a
 * part's bound, 128 MiB, but for a read, a part's or a follower's, that holds
 * alone a page kept before the bounds, which can be larger; and a send ended
 * after 30 to 60 seconds without progress.
 */
const defaultSending: Sending = { atOnce: 4, stallMs: 30_000 }

/** The Node socket that serves `request`, none for a request served otherwise, as in a test's handler. */
const socketOf = (request: HttpServerRequest.HttpServerRequest) => {
  const source: unknown = NodeHttpServerRequest.toIncomingMessage(request)
  return source instanceof IncomingMessage ? source.socket : undefined
}

/** The Node response that answers `request`, none for a request served otherwise. */
const responseOf = (request: HttpServerRequest.HttpServerRequest) => {
  const response: unknown = NodeHttpServerRequest.toServerResponse(request)
  return response instanceof ServerResponse ? response : undefined
}

/**
 * The most bytes of an answer written to its connection at once: Node counts
 * a write as taken by the system only once all of it is, so an answer is
 * written in slices of this size at most (`slicesOf`), for `watchStall` to see
 * a slow client's progress.
 */
const sliceBytes = 64 * 1024

/** `bytes` as slices of `sliceBytes` at most, in order, each a view of it and none a copy. */
const slicesOf = (bytes: Uint8Array): Array<Uint8Array> => {
  const slices: Array<Uint8Array> = []
  for (let at = 0; at < bytes.length; at += sliceBytes) slices.push(bytes.subarray(at, at + sliceBytes))
  return slices
}

/**
 * The chunks a part's answer, `bytes`, is written in: its slices (`slicesOf`),
 * each a chunk of its own, which Effect's Node writer writes as it is, where it
 * joins the chunks it is given at once into one buffer, a copy.
 */
export const answerChunks = (bytes: Uint8Array): Stream.Stream<Uint8Array> =>
  Stream.fromIterable(slicesOf(bytes)).pipe(Stream.rechunk(1))

/**
 * The chunks a follower's stream is written in: each event of `events`, its
 * bytes whole beside the keep-alive comments of `comments`, then in slices,
 * each a chunk of its own, as `answerChunks` writes a part's. `given` runs
 * after an event of a read (`ofRead`), once the writer asks for what follows
 * its last slice, which Effect's Node writer does after handing that slice to
 * Node: so an event is counted as handed to Node only once it has been.
 */
export const eventChunks = <E, R, R2>(
  events: Stream.Stream<{ readonly ofRead: boolean; readonly bytes: Uint8Array }, E, R>,
  comments: Stream.Stream<Uint8Array>,
  given: Effect.Effect<void, never, R2>
): Stream.Stream<Uint8Array, E, R | R2> =>
  Stream.merge(events, Stream.map(comments, (bytes) => ({ ofRead: false, bytes })), { haltStrategy: "left" }).pipe(
    Stream.flatMap(({ bytes, ofRead }) => {
      const slices = Stream.fromIterable(slicesOf(bytes))
      return ofRead ? Stream.concat(slices, Stream.drain(Stream.fromEffect(given))) : slices
    }),
    Stream.rechunk(1)
  )

/**
 * Ends the connection of `socket` once what it was given to send makes no
 * progress for `stallMs`, and gives the way to stop watching it. Every
 * `stallMs` it compares the bytes the system has taken of the socket, what
 * Node counts as written less what it still holds, with the count at the
 * look before, and destroys the socket when it has not moved while Node held
 * bytes for it at both looks: so a stalled send is ended between `stallMs`
 * and twice it, and a socket with nothing to send, as a follower's waiting
 * for its job's next event, or a read's waiting for its turn, is never
 * stalled. It looks at what is sent alone, not at what the client sends,
 * which Node's own timeout counts as activity, so that no byte a client sends
 * keeps a stalled send alive, and it leaves the socket's timeout as Node sets
 * it, whose idle timeout closes a connection a client keeps once its answer
 * is written. What it counts is the socket's completed writes, each taken
 * whole or not at all, HTTP's own bytes among them: an answer or an event is
 * given to Node in slices of `sliceBytes` at most, and any write taken whole
 * between two looks counts, a keep-alive comment however small among them.
 * Once the socket's buffer is full, Linux completes a write only when about a
 * third of the buffer is free (its socket is writable again only then), or
 * when the rest of the write fits, whichever needs more, so a slow client's
 * progress shows only once it has freed that much.
 */
export const watchStall = (
  socket: { readonly bytesWritten: number; readonly writableLength: number; readonly destroy: () => void },
  stallMs: number
) => {
  let taken = socket.bytesWritten - socket.writableLength
  let held = socket.writableLength > 0
  const look = setInterval(() => {
    const takenNow = socket.bytesWritten - socket.writableLength
    const heldNow = socket.writableLength > 0
    if (held && heldNow && takenNow === taken) socket.destroy()
    taken = takenNow
    held = heldNow
  }, stallMs)
  return () => clearInterval(look)
}

/** Runs `effect` in the background, out of any request's scope, for a Node listener or once a scope has closed. */
const runSoon = (effect: Effect.Effect<void>) => {
  Effect.runFork(effect)
}

/**
 * A place for the send of a part's answer, the request `request`, and its stall
 * watch, from now until the answer has been handed whole to the system, Node's
 * response says, or the connection has closed: Effect's Node writer ends a
 * streamed answer without waiting for it to be sent. The wait for the place can
 * be interrupted, as Effect's Node server does when its client goes, so that a
 * reader gone while it waits takes no place and reads nothing. A request served
 * otherwise, as in a test's handler, gives both back as its scope closes.
 */
const holdPlaceForSend = Effect.fn("RestApi.holdPlaceForSend")(function*(
  request: HttpServerRequest.HttpServerRequest,
  places: Semaphore.Semaphore,
  stallMs: number
) {
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      yield* restore(places.take(1))
      const socket = socketOf(request)
      const response = responseOf(request)
      const releaseStall = socket === undefined ? () => {} : watchStall(socket, stallMs)
      let released = false
      const release = () => {
        if (released) return
        released = true
        releaseStall()
        runSoon(places.release(1))
      }
      if (response === undefined) {
        yield* Effect.addFinalizer(() => Effect.sync(release))
        return
      }
      response.once("finish", release)
      response.once("close", release)
      if (response.destroyed || response.writableFinished) release()
    })
  )
})

/**
 * The places a follower of a job's events, the request `request`, takes to
 * read them, as a read of a part does: before each read of its events, ten at
 * most, it waits until its place for the read before has been given back, then
 * takes one, then waits for the turn to read, which it gives back once read. It
 * gives each read's place back once every event of that read has been handed to
 * the system, as Node's response and socket count it, or the connection has
 * closed, out of the request's scope, which Node's writer may close first; and
 * says so to the job queue as the read's `delivered`, so that its Batch is held
 * until then. So a follower holds one place at most, for one read at a time,
 * none while it waits for the job's next event, and the events it has read
 * count among the reads being sent. Its stall watch is held from its start
 * until its response has finished or closed. `given` counts an event of a
 * read once the stream has handed Node its last slice, and `eachRead` is the
 * Batcher's hook for each read.
 */
const followerPlaces = Effect.fn("RestApi.followerPlaces")(function*(
  request: HttpServerRequest.HttpServerRequest,
  places: Semaphore.Semaphore,
  reading: Semaphore.Semaphore,
  stallMs: number
) {
  const socket = socketOf(request)
  const response = responseOf(request)
  if (socket !== undefined) {
    const releaseStall = watchStall(socket, stallMs)
    if (response === undefined) yield* Effect.addFinalizer(() => Effect.sync(releaseStall))
    else {
      response.once("finish", releaseStall)
      response.once("close", releaseStall)
    }
  }
  // Done once the follower's connection has closed, or, served otherwise, its request's scope: a read's place is
  // given back then, whatever of it was written.
  const closed = yield* Deferred.make<void>()
  if (response === undefined) yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined))
  else response.once("close", () => runSoon(Deferred.succeed(closed, undefined).pipe(Effect.asVoid)))
  // The events of the read in hand that the stream has not yet handed to Node.
  let unwritten = 0
  // Done once the stream has handed Node every event of the read in hand.
  let allWritten = Deferred.makeUnsafe<void>()
  // A response's `writableLength` counts what it and its socket still hold until the system has taken it: once
  // every event of a read has been handed to Node (`given`), the read has been handed to the system when it is 0.
  const sent = () =>
    socket === undefined || socket.destroyed || response?.destroyed === true ||
    (response?.writableLength ?? socket.writableLength) === 0
  // The read whose place is held, done once its place is given back.
  let held: Deferred.Deferred<void> | undefined
  // Once the stream has written the read's events, and, with a socket, once it has sent them, looked at every 20 ms.
  const giveBack = (done: Deferred.Deferred<void>, readWritten: Deferred.Deferred<void>) =>
    Deferred.await(readWritten).pipe(
      Effect.andThen(
        Effect.sleep("20 millis").pipe(Effect.repeat({ until: sent }), Effect.when(Effect.sync(() => !sent())))
      ),
      Effect.raceFirst(Deferred.await(closed)),
      Effect.ensuring(Effect.andThen(places.release(1), Deferred.succeed(done, undefined)))
    )
  const eachRead: JobQueue.EachRead = <A, E>(
    read: Effect.Effect<A, E>
  ): Effect.Effect<{ readonly value: A; readonly delivered: Effect.Effect<void> }, E> =>
    Effect.gen(function*() {
      if (held !== undefined) yield* Deferred.await(held)
      const done = yield* Deferred.make<void>()
      const readWritten = yield* Deferred.make<void>()
      // Counted before the place, so that the place is not given back before the read's events are written.
      unwritten = 1
      allWritten = readWritten
      yield* Effect.uninterruptibleMask((restore) =>
        restore(places.take(1)).pipe(
          // Out of the request's scope, which Node's writer may close before the last event is sent.
          Effect.andThen(Effect.forkDetach(giveBack(done, readWritten))),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              unwritten = 0
            })
          )
        )
      )
      held = done
      const events = yield* reading.withPermit(read).pipe(Effect.onError(() =>
        Effect.andThen(
          Effect.sync(() => {
            unwritten = 0
          }),
          Deferred.succeed(readWritten, undefined)
        )
      ))
      unwritten += (Array.isArray(events) ? events.length : 0) - 1
      if (unwritten === 0) yield* Deferred.succeed(readWritten, undefined)
      return { value: events, delivered: Deferred.await(done) }
    }).pipe(Effect.withSpan("RestApi.followerRead"))
  const given = Effect.gen(function*() {
    unwritten -= 1
    if (unwritten === 0) yield* Deferred.succeed(allWritten, undefined)
  })
  return { eachRead, given }
})

/** A part of a job's pages, of any kind, as the JSON of its answer. */
const encodePart = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(JobPartResponse)))

/**
 * A job as the answer to its submission, a read of it or its cancel, under
 * the request's id alone: a Batch's or a Crawl's submission, or a job of
 * either kind on the job routes.
 */
const answeredAs = (requestId: string) => <Data>(data: Data) => ({ data, meta: { requestId } })

/** Batch: a submission answers with the Batch as it was queued, at once. */
const batchGroup = HttpApiBuilder.group(RestApi, "batch", (handlers) =>
  Effect.gen(function*() {
    const batcher = yield* Batcher.Batcher
    return handlers.handleRaw("submit", ({ request }) =>
      withRequestId("RestApi.submit", (requestId) =>
        jsonBodyOf(request).pipe(
          Effect.flatMap(decodeBatchRequest),
          Effect.flatMap(batcher.submitAndRead),
          Effect.map(answeredAs(requestId))
        ), { commits: true }))
  }))

/**
 * Crawl: a submission answers with the Crawl as it was queued, its start
 * URL's page alone, at once.
 */
const crawlGroup = HttpApiBuilder.group(RestApi, "crawl", (handlers) =>
  Effect.gen(function*() {
    const crawler = yield* Crawler.Crawler
    return handlers.handleRaw("submit", ({ request }) =>
      withRequestId("RestApi.crawl.submit", (requestId) =>
        jsonBodyOf(request).pipe(
          Effect.flatMap(decodeCrawlRequest),
          Effect.flatMap(crawler.submitAndRead),
          Effect.map(answeredAs(requestId))
        ), { commits: true }))
  }))

/**
 * The job routes, which a job of any kind, a Batch or a Crawl, is read
 * through (`Jobs`): a read and a cancel each answer with the job as it then
 * stands, its kind named, a read of its pages with a part of them, and its events follow it
 * as server-sent events, each under the following request's id. A job the
 * Engine does not have is `not_found` before its stream starts; a failure
 * once it has begun ends the stream with a `failed` event in the contract's
 * shape, which a defect does as `internal` (`serverEventsOf`).
 *
 * Parts are read, decoded and encoded as JSON one at a time, in the Engine's
 * one turn to read jobs' results, which the MCP server's reads take too
 * (`ReadTurn`): one read of a part of large pages held 2.8 to 5.0 times its
 * answer's bytes while it did, in the cases measured, so that reads side by
 * side would hold as many times that. A follower's reads of its events, ten at
 * most and their pages' requests and results within a part's bound, take the
 * same turn, and its events are each encoded once into one buffer, written in
 * slices of it. Reads are sent `sending.atOnce` at a time at most, a part's
 * answer or one read of a follower's events, each holding a place from before
 * its read until it has been handed whole to the system or its connection has
 * closed, so that the Engine holds no more of them than that on their way to
 * clients, and a read waits for a place before it reads anything, so that
 * nothing is read with nowhere to go. A follower holds a place for one read at
 * a time, and none while it waits for the job's next event. A place is apart
 * from the turn to read, which a read gives back once read, so that a slow
 * client's send holds a place and never the turn: another client's read waits
 * only while every place is held. A send for which the Engine held bytes at
 * both of two looks `sending.stallMs` apart, and of which the system took
 * nothing between, is ended and its connection closed (`watchStall`), so that a
 * client that stops reading gives its place back; a follower then asks again
 * with its last event's id. So a follower waiting for a slow page, whose client
 * takes what it is sent, holds no bytes and is not ended for the wait.
 *
 * So, whatever the number of clients, the Engine holds for jobs' results
 * `sending.atOnce` reads at most for the REST API's clients, one more of the
 * MCP server's while it has the turn to read, and the MCP server's held
 * results, within their own bound (`McpParts.maxHeldLength`), or the one just
 * held alone when it is longer, as a rendered part of a Batch's pages can be. A
 * REST read takes its place before its turn to read, so the places are shared
 * by reads waiting for the turn, a REST read in progress if there is one, and
 * reads being sent; the MCP server's reads take the turn and no place. Each
 * read is of a part's bound at most in stored requests and results, but for a
 * page kept before the bounds, alone: what it holds is that read decoded,
 * encoded, and on its way to the system, several times its bytes. In the cases
 * measured, one read of a part raised the Engine's resident memory by 2.8 to
 * 5.0 times its answer's bytes. With sixteen slow clients against four places,
 * its resident memory rose about as much as with eight, where without the bound
 * it rose with each.
 */
const jobGroup = (sending: Sending) =>
  HttpApiBuilder.group(RestApi, "job", (handlers) =>
    Effect.gen(function*() {
      // `Server.layer` refuses such a value with `SendingInvalid`; this is for the routes served otherwise.
      const refused = sendingRefused(sending)
      if (refused !== undefined) {
        return yield* Effect.die(
          new Error(
            `The REST API's sending.${refused.setting} must be ${sendingRange(refused)}, not ${refused.value}`
          )
        )
      }
      const jobs = yield* Jobs.Jobs
      const reading = yield* ReadTurn
      const sendingPlaces = yield* Semaphore.make(sending.atOnce)
      const keepAlive = Stream.tick(sending.keepAliveMs ?? serverEventsKeepAliveMs).pipe(
        Stream.drop(1),
        Stream.map(() => keepAliveComment)
      )
      return handlers
        .handle("get", ({ params }) =>
          withRequestId("RestApi.get", (requestId) => Effect.map(jobs.get(params.id), answeredAs(requestId))))
        .handle("cancel", ({ params }) =>
          withRequestId("RestApi.cancel", (requestId) =>
            Effect.map(jobs.cancel(params.id), answeredAs(requestId))))
        .handle("pages", ({ params, query, request }) =>
          withRequestId("RestApi.pages", (requestId) =>
            Effect.gen(function*() {
              // Held until its answer has been handed whole to the system, or its connection closed.
              yield* holdPlaceForSend(request, sendingPlaces, sending.stallMs)
              const body = yield* reading.withPermit(Effect.gen(function*() {
                const data = yield* jobs.pages(params.id, query.cursor === undefined ? {} : { cursor: query.cursor })
                // Its bytes, made under the turn, so that the send holds them once: a string body would be held
                // beside Node's copy of it, made to write it.
                return Buffer.from(yield* encodePart({ data, meta: { requestId } }).pipe(Effect.orDie), "utf8")
              }))
              // In slices, each written alone, so that a slow client's progress shows (`watchStall`).
              return HttpServerResponse.stream(answerChunks(body), {
                contentType: "application/json",
                contentLength: body.length
              })
            })))
        .handle("events", ({ headers, params, request }) =>
          withRequestId("RestApi.events", (requestId) =>
            Effect.gen(function*() {
              yield* jobs.get(params.id)
              const lastSeen = headers["last-event-id"]
              const { eachRead, given } = yield* followerPlaces(request, sendingPlaces, reading, sending.stallMs)
              const events = jobs.events(params.id, {
                ...(lastSeen === undefined ? {} : { after: lastSeen }),
                eachRead
              })
              const written = serverEventsOf(events, requestId).pipe(
                // The event's bytes alone, and whether it is a read's, which the failed event that ends a stream is
                // not: its encoded form, as large as its JSON, is let go once its bytes are made, and not held
                // while they are sent.
                Stream.map((encoded) => ({ ofRead: "id" in encoded, bytes: serverEventBytes(encoded) }))
              )
              // The stream runs as its answer is written, after this handler: it is given the request's context, as
              // Effect gives a stream a handler returns, so that it keeps the request's clock, span and log annotations.
              const context = yield* Effect.context()
              return HttpServerResponse.stream(
                // In slices, so that a slow client's progress shows (`watchStall`), each event counted once Node
                // has its last (`eventChunks`).
                Stream.provideContext(eventChunks(written, keepAlive, given), context),
                { contentType: "text/event-stream" }
              )
            })))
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
 * Fetcher, Searcher, Mapper, Batcher, Crawler, reader of jobs (`Jobs`) and Playbooks and its turn to read jobs' results
 * (`ReadTurn`), sending reads of jobs' results, parts' answers and
 * followers' events, as `sending` says, `defaultSending` unless given, and
 * describing the Engine as `describing` says (`Describing`), with no
 * settings unless given.
 */
export const layer = (
  options: {
    readonly sending?: Sending | undefined
    readonly describing?: Describing | undefined
    readonly proving?: Proving | undefined
  } = {}
) =>
  Layer.mergeAll(
    engineGroup(options.describing ?? describingNothing, options.proving),
    fetchGroup,
    searchGroup,
    mapGroup,
    batchGroup,
    crawlGroup,
    jobGroup(options.sending ?? defaultSending),
    playbookGroup
  )
