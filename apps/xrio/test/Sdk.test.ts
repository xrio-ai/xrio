// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Batcher, Crawler, JobQueue, Jobs, Playbook, Site, Storage, Telemetry } from "@xrio-dev/engine"
import { exportedAt, isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { crawlWebhooks } from "@xrio-dev/engine/test/CrawlWebhooks"
import { macosOnLinux } from "@xrio-dev/engine/test/OsRefusals"
import { openedStateDirectory } from "@xrio-dev/engine/test/Paths"
import { eventually, listen, unusedPort } from "@xrio-dev/engine/test/Servers"
import {
  Array as Arr,
  Cause,
  Channel,
  Clock,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Hash,
  Layer,
  Logger,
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
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  UrlParams
} from "effect/http"
import { OpenApi } from "effect/http-api"
import { createServer, type Server } from "node:http"
import type { Socket } from "node:net"
import { join } from "node:path"
import { inspect } from "node:util"
import { runInNewContext } from "node:vm"
import {
  BatchResponse,
  CrawlResponse,
  type FetchResponse,
  Health,
  HttpUrl,
  JobId,
  makeEngineKey,
  RequestMeta,
  RestApi
} from "xrio-contract"
import {
  createClient,
  EngineUnreachable,
  InvalidOptions,
  KeyUnavailable,
  UnexpectedResponse,
  XrioApiError
} from "xrio-sdk"
import { isBatch, isCrawl, ReadBatchPage, ReadBatchResponse, XrioClient } from "xrio-sdk/effect"
import * as SdkKeyFile from "xrio-sdk/KeyFile"
import * as Folders from "../src/Folders.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as EngineServer from "../src/Server.ts"
import * as Settings from "../src/Settings.ts"
import { headedToLaunch, idleEngine } from "./IdleEngine.ts"
import { mappedSite, mappingEngine, refusedSite } from "./MappingEngine.ts"
import { withoutShellProxies, withProxyEnv } from "./Proxies.ts"
import { key, listenerPort, listening, otherKey } from "./RestClient.ts"
import { refusedQuery, searchingEngine } from "./SearchingEngine.ts"

/** The URL of the listener this test runs (`listening`). */
const listenerUrl = Effect.map(listenerPort, (port) => `http://127.0.0.1:${port}`)

/** A Batch's id and a Site with a password a caller pasted into them, which no exported text may hold. */
const jobSecret = "JOBSECRET4417"
const secretJob = `job-${jobSecret}`
const siteSecret = "PASSWORDSECRET5521"
const secretSite = `reader:${siteSecret}@example.com`

/** The telemetry of a test's own, sent to `collector`. */
const telemetryTo = (collector: { readonly endpoint: string }) =>
  Telemetry.layer({ collector: Schema.decodeUnknownSync(Telemetry.CollectorUrl)(collector.endpoint) }).pipe(Layer.orDie)

/** A span as OTLP/HTTP's JSON exports it, with what these tests read of it. */
const ExportedSpan = Schema.Struct({
  name: Schema.String,
  kind: Schema.Number,
  traceId: Schema.String,
  spanId: Schema.String,
  attributes: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Record(Schema.String, Schema.Unknown) })),
  status: Schema.optional(
    Schema.Struct({ code: Schema.optional(Schema.Number), message: Schema.optional(Schema.String) })
  ),
  startTimeUnixNano: Schema.optional(Schema.Unknown),
  endTimeUnixNano: Schema.optional(Schema.Unknown),
  parentSpanId: Schema.optional(Schema.String)
})
type ExportedSpan = typeof ExportedSpan.Type

/** OTLP's code for a client's span, a request's (`SPAN_KIND_CLIENT`). */
const clientSpan = 3

const decodeTraces = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({
      resourceSpans: Schema.Array(Schema.Struct({
        scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(ExportedSpan) }))
      }))
    }))
  )
)

/** Every span `collector` received, as it was exported. */
const spansIn = (collector: { readonly received: Parameters<typeof exportedAt>[0] }) =>
  decodeTraces(exportedAt(collector.received, "/v1/traces")).flatMap((sent) =>
    sent.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
  )

/** The value of `span`'s attribute `name`, as JSON gives it. */
const attributeOf = (span: ExportedSpan | undefined, name: string): unknown => {
  const value = span?.attributes.find((attribute) => attribute.key === name)?.value
  return value === undefined ? undefined : Object.values(value)[0]
}

/** That nothing `collector` received holds any of `texts`. */
const assertNoneOf = (
  collector: { readonly received: ReadonlyArray<{ readonly body: string }> },
  texts: ReadonlyArray<string>
) => {
  const everything = collector.received.map((sent) => sent.body).join("\n")
  for (const text of texts) assert.notInclude(everything, text)
}

/** A stand-in of an Engine on 127.0.0.1 that keeps the trace context each request carries, and answers its health. */
const traceRecorder = Effect.gen(function*() {
  const carried: Array<string | undefined> = []
  const server = createServer((request, response) => {
    const header = request.headers["traceparent"]
    carried.push(Array.isArray(header) ? header[0] : header)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: { status: "ok" }, meta: { requestId: "the stand-in's" } }))
  })
  return { carried, url: `http://127.0.0.1:${yield* listen(server, new Set())}` }
})

/** A span a test's own tracer records: its name, its attributes, and whether it ended, each kept in a private field. */
class RecordedSpan implements Tracer.Span {
  readonly _tag = "Span"
  readonly #name: string
  readonly #attributes = new Map<string, unknown>()
  #status: Tracer.SpanStatus
  readonly parent: Tracer.Span["parent"]
  readonly annotations: Tracer.Span["annotations"]
  readonly links: Array<Tracer.SpanLink>
  readonly sampled: boolean
  readonly kind: Tracer.SpanKind
  readonly spanId = "a".repeat(16)
  readonly traceId = "b".repeat(32)
  constructor(options: Parameters<Tracer.Tracer["span"]>[0]) {
    this.#name = options.name
    this.parent = options.parent
    this.annotations = options.annotations
    this.links = options.links
    this.sampled = options.sampled
    this.kind = options.kind
    this.#status = { _tag: "Started", startTime: options.startTime }
  }
  get name() {
    return this.#name
  }
  get attributes(): ReadonlyMap<string, unknown> {
    return this.#attributes
  }
  get status() {
    return this.#status
  }
  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    this.#status = { _tag: "Ended", startTime: this.#status.startTime, endTime, exit }
  }
  attribute(name: string, value: unknown) {
    this.#attributes.set(name, value)
  }
  event() {}
  addLinks(links: ReadonlyArray<Tracer.SpanLink>) {
    this.links.push(...links)
  }
}

/** A client of the SDK's Effect API. */
type SdkClient = Effect.Success<ReturnType<typeof XrioClient.make>>

/**
 * Every span a tracer records of the SDK's health request, sent to
 * `http://127.0.0.1`, during which the program makes a client span holding
 * `attributes` as the request is prepared; the request asserted, under
 * `written`, the case's name, to be sent once and answered.
 */
const withCallersSpan = (written: string, attributes: Readonly<Record<string, unknown>>) =>
  Effect.gen(function*() {
    const { spans, tracer } = recordingTracer()
    let sent = 0
    const preparing = Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) =>
        Effect.sync(() => {
          sent += 1
          return answerWith(request, { status: "ok" })
        })
      ).pipe(
        HttpClient.mapRequestEffect((request) =>
          Effect.as(
            Effect.void.pipe(Effect.withSpan("the caller's own", { kind: "client", attributes })),
            request
          )
        )
      )
    )
    const answer = yield* Effect.flatMap(
      XrioClient.make({ url: "http://127.0.0.1", key }).pipe(Effect.provide(preparing)),
      (client) => client.health
    ).pipe(Effect.withTracer(tracer))
    assert.strictEqual(answer.data.status, "ok", written)
    assert.strictEqual(sent, 1, written)
    return spans
  })

/**
 * What `call` gives, its transport answering each request with `answer`,
 * with the context's annotations, `annotations`, naming the Engine's own URL
 * by another route than the call's, and a transport sending a request to
 * another host as it prepares the SDK's: whether it `succeeded`, and its
 * client `spans` by name, `url.path`, `url.template` and `url.full`. The
 * SDK's request is named by its runner's own run, the last that names the
 * Engine's URL; the other host's, whose only run naming it is the
 * annotations', is taken for one of the SDK's by that run, as a program's
 * own client span within a call is when a run on it names the Engine's
 * origin.
 */
const underAnnotations = <A, E>(
  annotations: Readonly<Record<string, string>>,
  answer: unknown,
  call: (client: SdkClient) => Effect.Effect<A, E>
) =>
  Effect.gen(function*() {
    const { spans, tracer } = recordingTracer()
    const other = HttpClient.make((request) => Effect.succeed(answerWith(request, {})))
    const preparing = Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) => Effect.succeed(answerWith(request, answer))).pipe(
        HttpClient.mapRequestEffect((request) => Effect.as(Effect.orDie(other.get("https://other.test/page")), request))
      )
    )
    const exit = yield* Effect.exit(
      Effect.flatMap(XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)), call)
    ).pipe(Effect.annotateSpans(annotations), Effect.withTracer(tracer))
    return {
      succeeded: Exit.isSuccess(exit),
      spans: spans.filter((span) => span.kind === "client").map((span) => [
        span.name,
        span.attributes.get("url.path"),
        span.attributes.get("url.template"),
        span.attributes.get("url.full")
      ])
    }
  })

/**
 * `span`'s attribute `name` written as `value`, through its own `attribute`
 * where it has one, read as nothing else of it is.
 */
const writeOn = (span: object, name: string, value: unknown): void => {
  const attribute: unknown = Reflect.get(span, "attribute")
  assert.isFunction(attribute, "the span has an attribute to write with")
  if (typeof attribute === "function") Reflect.apply(attribute, span, [name, value])
}

/** Whether any of `spans` holds `value` in its name or in an attribute that is text. */
const holdsAnywhere = (spans: ReadonlyArray<RecordedSpan>, value: string): boolean =>
  spans.some((span) =>
    span.name.includes(value)
    || [...span.attributes.values()].some((each) => typeof each === "string" && each.includes(value))
  )

/**
 * A pattern, as a program may give Effect's redaction, that throws at its
 * second search, and matches as its source does at the others.
 */
class ThrowsAtSecondSearch extends RegExp {
  #searches = 0
  override [Symbol.search](text: string): number {
    this.#searches += 1
    if (this.#searches === 2) throw new Error("The pattern failed")
    return super[Symbol.search](text)
  }
}

/**
 * `request` with `method` as its method, whatever it is, as a transport
 * that builds its requests by hand may give one.
 */
const withMethod = (request: HttpClientRequest.HttpClientRequest, method: unknown) => {
  const changed: unknown = Reflect.apply(HttpClientRequest.setMethod, undefined, [request, method])
  assert.isTrue(HttpClientRequest.isHttpClientRequest(changed))
  return HttpClientRequest.isHttpClientRequest(changed) ? changed : request
}

/**
 * `request` with `params` as its query, entries and values kept as they
 * are given, as a transport that builds its requests by hand may give one.
 */
const withQuery = (request: HttpClientRequest.HttpClientRequest, params: unknown) => {
  const urlParams: unknown = Reflect.apply(UrlParams.make, undefined, [params])
  assert.isTrue(UrlParams.isUrlParams(urlParams))
  return UrlParams.isUrlParams(urlParams)
    ? HttpClientRequest.makeWith(request.method, request.url, urlParams, request.hash, request.headers, request.body)
    : request
}

/**
 * `request` with a method that throws as it is read, its other fields as
 * they are, as a transport that builds its requests by hand may give one.
 */
const withThrowingMethod = (request: HttpClientRequest.HttpClientRequest) => {
  const changed: unknown = Object.create(Reflect.getPrototypeOf(request))
  assert.isObject(changed)
  if (typeof changed !== "object" || changed === null) return request
  for (const name of Reflect.ownKeys(request)) {
    if (name !== "method") {
      Reflect.defineProperty(changed, name, { value: Reflect.get(request, name), enumerable: true })
    }
  }
  assert.isTrue(
    Reflect.defineProperty(changed, "method", {
      get: () => {
        throw new Error("The method failed")
      }
    })
  )
  assert.isTrue(HttpClientRequest.isHttpClientRequest(changed))
  return HttpClientRequest.isHttpClientRequest(changed) ? changed : request
}

/**
 * A tracer that throws `error` as it is asked for its first client span,
 * and records every other, with the spans it recorded.
 */
const refusingOnce = (error: unknown = new Error("The tracer failed")) => {
  const { spans, tracer } = recordingTracer()
  let refused = false
  return {
    spans,
    tracer: Tracer.make({
      span: (options) => {
        if (options.kind === "client" && !refused) {
          refused = true
          throw error
        }
        return tracer.span(options)
      }
    })
  }
}

/** A pattern, as a program may give Effect's redaction, that throws at every search. */
class ThrowsAtEverySearch extends RegExp {
  override [Symbol.search](_text: string): number {
    throw new Error("The pattern failed")
  }
}

/**
 * What a Playbook's read of `site` gives, every header recorded and none
 * redacted by Effect, with `around` given the call to run it in a context
 * of the program's own: whether it `succeeded`; its client spans as a
 * tracer records them, by name and status; and whether any span `holds`
 * the Site or the key. Its options: `tracerOf`, the program's tracer over
 * the one that records; `prepare`, the transport's preparation of each
 * request; `onSend`, run as the transport is sent each request.
 */
const playbookReadUnder = (
  site: string,
  around: <A, E>(call: Effect.Effect<A, E>) => Effect.Effect<A, E>,
  options: {
    readonly tracerOf?: (record: Tracer.Tracer) => Tracer.Tracer
    readonly prepare?: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest
    readonly onSend?: () => void
  } = {}
) =>
  Effect.gen(function*() {
    const { spans, tracer } = recordingTracer()
    const answering = Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) =>
        Effect.sync(() => {
          options.onSend?.()
          return answerWith(request, { site, modes: {} })
        })
      ).pipe(HttpClient.mapRequest((request) => options.prepare?.(request) ?? request))
    )
    const exit = yield* Effect.exit(
      around(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(answering)),
          (client) => client.playbooks.show(site)
        )
      )
    ).pipe(
      Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
      Effect.provideService(Headers.CurrentRedactedNames, []),
      Effect.withTracer(options.tracerOf?.(tracer) ?? tracer)
    )
    return {
      succeeded: Exit.isSuccess(exit),
      client: spans.filter((span) => span.kind === "client").map((span) => [span.name, span.status._tag]),
      holds: holdsAnywhere(spans, site) || holdsAnywhere(spans, key)
    }
  })

/**
 * A pattern that keeps state, as a program may give Effect's redaction: it
 * matches a name its source matches at every other search of it, the first
 * among them, and never at the rest, so two redactions of one request's
 * query give different answers.
 */
class EveryOtherMatch extends RegExp {
  #searches = 0
  override [Symbol.search](text: string): number {
    this.#searches += 1
    return this.#searches % 2 === 1 ? super[Symbol.search](text) : -1
  }
}

/** A tracer of the test's own, which keeps every span it makes (`RecordedSpan`). */
const recordingTracer = () => {
  const spans: Array<RecordedSpan> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new RecordedSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

/**
 * A span, as `RecordedSpan`, that throws as a write `refuses` names is
 * written on a client span, as a tracer may refuse a key or a value there.
 */
class RefusingSpan extends RecordedSpan {
  readonly #refuses: (name: string, value: unknown) => boolean
  constructor(options: Parameters<Tracer.Tracer["span"]>[0], refuses: (name: string, value: unknown) => boolean) {
    super(options)
    this.#refuses = refuses
  }
  override attribute(name: string, value: unknown) {
    if (this.kind === "client" && this.#refuses(name, value)) throw new Error(`The tracer refused ${name}`)
    super.attribute(name, value)
  }
}

/**
 * A tracer that records its spans, each refusing the attribute `refused`,
 * or each write `refused` says, as it is written (`RefusingSpan`).
 */
const refusingAttribute = (refused: string | ((name: string, value: unknown) => boolean)) => {
  const refuses = typeof refused === "string" ? (name: string) => name === refused : refused
  const spans: Array<RecordedSpan> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new RefusingSpan(options, refuses)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

/** What `exit` failed with, each reason of its cause by its defect where it is one, and as it is otherwise. */
const defectsOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.map((reason) => reason._tag === "Die" ? reason.defect : reason) : []

/** A tracer that refuses `/v1/health` as a path, the path Effect's client writes and the route's template both. */
const refusingHealthPath = () => refusingAttribute((name, value) => name === "url.path" && value === "/v1/health")

/** How many of `spans` are client spans of a request to `https://other.test/page`. */
const toOtherIn = (spans: ReadonlyArray<RecordedSpan>) =>
  spans.filter((span) => span.kind === "client" && span.attributes.get("url.full") === "https://other.test/page").length

/** An answer to `request` whose status is what `status` gives at each read. */
const answerWithStatus = (request: HttpClientRequest.HttpClientRequest, status: () => unknown) =>
  new Proxy(answerWith(request, { status: "ok" }), {
    get: (target, name) => name === "status" ? status() : Reflect.get(target, name, target)
  })

/**
 * The spans of the SDK's health read whose answer's status is what
 * `status` gives at each read, as the transport gives it, which Effect's
 * client writes as it is, and as text in `error.type`.
 */
const withStatusRead = (status: () => unknown) =>
  healthSpansThrough(HttpClient.make((request) => Effect.sync(() => answerWithStatus(request, status))))

/** The spans of the SDK's health read through `answering`, run `under` what the caller sets. */
const healthSpansThrough = (
  answering: HttpClient.HttpClient,
  under: <A, E>(read: Effect.Effect<A, E>) => Effect.Effect<A, E> = (read) => read,
  { spans, tracer }: { readonly spans: ReadonlyArray<RecordedSpan>; readonly tracer: Tracer.Tracer } = recordingTracer()
) =>
  Effect.gen(function*() {
    yield* Effect.exit(
      Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
        ),
        (client) => under(client.health)
      ).pipe(Effect.withTracer(tracer))
    )
    return spans
  })

/** A transport that fails every request with an answer whose status is `status`, as a check of its own can. */
const failingWithAnswer = (status: unknown) =>
  HttpClient.make((request) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({ request, response: answerWithStatus(request, () => status) })
      })
    )
  )

/** A transport that answers every request with `status`, and a header, `x-answered`, no request has. */
const answeringWithHeader = (status: number) =>
  HttpClient.make((request) =>
    Effect.sync(() =>
      new Proxy(
        HttpClientResponse.fromWeb(
          request,
          new Response("{}", { status: 404, headers: { "content-type": "application/json", "x-answered": "1" } })
        ),
        { get: (target, name) => name === "status" ? status : Reflect.get(target, name, target) }
      )
    )
  )

/** A read under a header filter of the caller's that throws at the answer's `x-answered`. */
const throwingAtTheHeader = <A, E>(read: Effect.Effect<A, E>) =>
  Effect.provideService(read, HttpClient.TracerHeaderFilter, (name) => {
    if (name === "x-answered") throw new Error("The filter failed")
    return false
  })

/** The messages of the errors `spans` end with, as Effect's OTLP tracer exports them. */
const exportedMessages = (spans: ReadonlyArray<RecordedSpan>) =>
  spans.flatMap(exportedErrors).map((error) => error.message)

/** The keys of the finalizers `scope` holds, as Effect keys them: a fiber that `Fiber.runIn` put there among them. */
const finalizerKeysOn = (scope: Scope.Scope): ReadonlyArray<unknown> => {
  const state = scope.state
  if (state._tag !== "Open") return []
  return state.finalizers === undefined ? [state.finalizerKey] : [...state.finalizers.keys()]
}

/** Whether `scope` is one that can be closed, as every scope Effect makes is, though the context types it as a `Scope`. */
const isCloseable = (scope: Scope.Scope): scope is Scope.Closeable => "~effect/Scope/Closeable" in scope

/** A follow's body whose code closes the scope it is given, as a program that finds it can be closed can. */
const closingItsScope: Shape = (body) =>
  body.pipe(
    Stream.tap(() =>
      Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
        Option.isSome(scope) && isCloseable(scope.value) ? Scope.close(scope.value, Exit.void) : Effect.void)
    )
  )

/**
 * A caller that reads a follow's first event in a scope of its own, holding
 * a finalizer of its own, and gives whether that scope is then open.
 */
const ownScopeAfter: Consume = (events) =>
  Effect.scoped(
    Effect.gen(function*() {
      yield* Effect.addFinalizer(() => Effect.void)
      yield* Stream.runHead(events)
      return (yield* Effect.scope).state._tag === "Closed" ? "Closed" : "Open"
    })
  )

/** How the health read ends through a transport that fails with `error`, by its failure's kind, or a defect's. */
const endedWith = (error: (request: HttpClientRequest.HttpClientRequest) => HttpClientError.HttpClientError) =>
  Effect.map(
    Effect.flatMap(
      XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(
          Layer.succeed(HttpClient.HttpClient)(HttpClient.make((request) => Effect.fail(error(request))))
        )
      ),
      (client) => Effect.exit(client.health)
    ),
    (ended) => {
      if (Exit.isSuccess(ended)) return "succeeded"
      const failure = Option.getOrUndefined(Cause.findErrorOption(ended.cause))
      return typeof failure === "object" && failure !== null && "_tag" in failure ? failure._tag : "died"
    }
  )

/** A caller that reads a follow's first event in a scope of its own, closed after it, and its second outside it. */
const firstPullScoped: Consume = (events) =>
  Effect.scoped(
    Effect.gen(function*() {
      const pull = yield* Channel.toPullScoped(events.channel, yield* Effect.scope)
      yield* Effect.scoped(pull)
      return yield* pull
    })
  )

/** How a cleanup names the exit it sees. */
const exitSeen = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.hasInterrupts(exit) ? "interrupted" : Exit.isFailure(exit) ? "failed" : "succeeded"

/**
 * Adds to the scope `kept` holds a cleanup that records the exit it sees in
 * `seen`, once the caller's scope has closed, where it runs at once, as on
 * any closed scope, through the SDK as under Effect alone.
 */
const addingAfterward = (kept: { readonly scope?: Scope.Scope }, seen: Array<string>) =>
  Effect.gen(function*() {
    const scope = kept.scope
    if (scope === undefined) return
    const ran = yield* Deferred.make<void>()
    yield* Scope.addFinalizerExit(scope, (exit) =>
      Effect.andThen(
        Effect.sync(() => seen.push(`afterward, ${Exit.hasInterrupts(exit) ? "interrupted" : "not interrupted"}`)),
        Deferred.succeed(ran, undefined)
      ))
    yield* Deferred.await(ran)
  })

/** The two events the tests that read a follow in two pulls give it. */
const twoEventsOfAFollow = () => [pageEnded(1), batchEnded(2)]

/** `shape` applied to a follow's body read in two parts, each the follow's own pull, each one of `twoEventsOfAFollow`. */
const inTwoEvents = (shape: Shape): BodyShape => (body) => {
  const firstEvent = new TextEncoder().encode(sseOf(twoEventsOfAFollow().slice(0, 1))).length
  return shape(body.pipe(
    Stream.flatMap((part) => Stream.make(part.subarray(0, firstEvent), part.subarray(firstEvent))),
    Stream.rechunk(1)
  ))
}

/**
 * A caller that reads a follow's first event, lets what it started run,
 * and reads the second from a finalizer of its scope, as that scope closes.
 */
const secondAfterAWhile: Consume = (events) =>
  Effect.scoped(
    Effect.gen(function*() {
      const pull = yield* Stream.toPull(events)
      yield* pull
      for (let at = 0; at < 10; at++) yield* Effect.yieldNow
      yield* Effect.addFinalizer(() => Effect.orDie(Effect.asVoid(pull)))
    })
  )

/**
 * A follow's body whose code adds two cleanups as a part is read: one that
 * frees `freed`, and one, added last, that waits for it, which a scope that
 * closes its finalizers one after another, the last added first, would wait
 * for in vain.
 */
const twoCleanupsFreedBy = (freed: Deferred.Deferred<void>): Shape => (body) =>
  body.pipe(Stream.tap(() =>
    Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
      Option.isNone(scope)
        ? Effect.die(new Error("The code ran with no scope"))
        : Scope.addFinalizer(scope.value, Deferred.succeed(freed, undefined)).pipe(
          Effect.andThen(Scope.addFinalizer(
            scope.value,
            Effect.flatMap(
              Effect.timeoutOption(Deferred.await(freed), "2 seconds"),
              (waited) => Option.isSome(waited) ? Effect.void : Effect.die(new Error("The cleanup waited in vain"))
            )
          ))
        ))
  ))

/**
 * A follow's body of two events whose first event's code keeps the scope it
 * runs in, and whose second's adds to it a cleanup that dies saying which
 * exit it saw, made anew for each run, so that each keeps its own scope.
 */
const keepThenAdd = (): Shape => {
  const kept: { scope?: Scope.Scope; added?: boolean } = {}
  return (body) =>
    body.pipe(
      Stream.tap(() =>
        Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) => {
          if (kept.scope === undefined) {
            if (Option.isSome(scope)) kept.scope = scope.value
            return Effect.void
          }
          if (kept.added === true) return Effect.void
          kept.added = true
          return Scope.addFinalizerExit(
            kept.scope,
            (exit) =>
              Effect.die(
                new Error(Exit.isFailure(exit) ? "The cleanup saw a failure" : "The cleanup saw a success")
              )
          )
        })
      )
    )
}

/** A caller that reads a follow's first event with a scope of its own that is closed already. */
const withAClosedScope: Consume = (events) =>
  Effect.gen(function*() {
    const closed = yield* Scope.make()
    yield* Scope.close(closed, Exit.void)
    return yield* Stream.runHead(events).pipe(Scope.provide(closed))
  })

/** A caller interrupted after a follow's first event, in a scope of its own. */
const interrupted: Consume = (events) => Effect.scoped(Effect.andThen(Stream.runHead(events), Effect.interrupt))

/** A caller that reads a follow's first event in a scope of its own, and gives the keys that scope then holds. */
const keysAfter: Consume = (events) =>
  Effect.scoped(Effect.andThen(Stream.runHead(events), Effect.map(Effect.scope, finalizerKeysOn)))

/** The keys a caller's run gave (`keysAfter`). */
const keysIn = (exit: Exit.Exit<unknown, unknown>): ReadonlyArray<unknown> =>
  Exit.isSuccess(exit) && Array.isArray(exit.value) ? exit.value : []

/** How many finalizers `scope` holds. */
const finalizersOn = (scope: Scope.Scope) =>
  scope.state._tag === "Open" ? (scope.state.finalizers?.size ?? (scope.state.finalizer === undefined ? 0 : 1)) : 0

/** The failures of `exit` a test's cleanup, or its code that found no scope, gave, as text, sorted. */
const cleanupFailuresOf = (exit: Exit.Exit<unknown, unknown>) =>
  failuresOf(exit).filter((failure) => failure.startsWith("The cleanup") || failure.startsWith("The code"))

/** Each failure of `exit`, a failure's error or a defect, as text, sorted. */
const failuresOf = (exit: Exit.Exit<unknown, unknown>) =>
  (Exit.isFailure(exit) ? exit.cause.reasons : []).flatMap((reason) => {
    if (reason._tag === "Interrupt") return []
    const failure: unknown = reason._tag === "Fail" ? reason.error : reason.defect
    return [failure instanceof Error ? failure.message : String(failure)]
  }).toSorted()

/** The first of `events`, read in a scope of its own. */
const firstInItsOwnScope = (events: Stream.Stream<unknown, unknown>) => Effect.scoped(Stream.runHead(events))

/**
 * What a stream of one event gives `consume` under Effect alone, its
 * finalizer `cleanup`, as a follow's body runs it.
 */
const withoutTheSdk = (cleanup: Effect.Effect<void, never, Scope.Scope>, consume: Consume) =>
  aloneShaped((body) => body.pipe(Stream.ensuring(withItsScope(cleanup))), consume)

/** What a stream of `events`, each its own pull, shaped by `shape`, gives `consume` under Effect alone. */
const aloneShaped = (
  shape: Shape,
  consume: Consume,
  events: ReadonlyArray<{ readonly type: string; readonly sequence: number }> = [batchEnded(1)]
) => Effect.exit(consume(Stream.fromIterable(events).pipe(Stream.rechunk(1), shape)))

/**
 * Code that adds to the scope it runs in a cleanup that fails, saying which
 * exit it saw, or fails itself where it runs with no scope.
 */
const addingExitCleanup = Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
  Option.isSome(scope)
    ? Scope.addFinalizerExit(scope.value, (exit) =>
      Effect.die(new Error(Exit.isFailure(exit) ? "The cleanup saw a failure" : "The cleanup saw a success")))
    : Effect.die(new Error("The code ran with no scope")))

/** A follow's body as it is, its code adding nothing to its scope. */
const addingNothing: BodyShape = (body) => body

/** A follow's body whose code adds a cleanup that does nothing to its scope as each part is read. */
const addingOne: Shape = (body) =>
  body.pipe(Stream.tap(() =>
    Effect.flatMap(
      Effect.serviceOption(Scope.Scope),
      (scope) => Option.isSome(scope) ? Scope.addFinalizer(scope.value, Effect.void) : Effect.void
    )
  ))

/** A follow's body whose code forks a scope from its own as each part is read, and closes it. */
const forkingAndClosing: Shape = (body) =>
  body.pipe(Stream.tap(() =>
    Effect.flatMap(
      Effect.serviceOption(Scope.Scope),
      (scope) =>
        Option.isSome(scope)
          ? Effect.flatMap(Scope.fork(scope.value), (forked) => Scope.close(forked, Exit.void))
          : Effect.void
    )
  ))

/** A follow's body whose code adds `addingExitCleanup` as each part is read, and dies where adding it fails. */
const addingAndFailingWithIt: Shape = (body) =>
  body.pipe(
    Stream.tap(() => Effect.catchCause(addingExitCleanup, () => Effect.die(new Error("The code saw its cleanup fail"))))
  )

/** A caller that reads the first of `events`, and the second from a finalizer of its scope, as that scope closes. */
const secondInAFinalizer: Consume = (events) =>
  Effect.scoped(
    Effect.gen(function*() {
      const pull = yield* Stream.toPull(events)
      yield* pull
      yield* Effect.addFinalizer(() => Effect.orDie(Effect.asVoid(pull)))
    })
  )

/** How many finalizers a scope holds after `events` are read to their end `times` times within it. */
const afterFollowingIn = (events: Stream.Stream<unknown, unknown>, times: number) =>
  Effect.scoped(
    Effect.gen(function*() {
      for (let at = 0; at < times; at++) yield* Stream.runDrain(events)
      return finalizersOn(yield* Effect.scope)
    })
  )

/** A caller that reads a follow's first event in a scope that closes its finalizers side by side. */
const inParallel: Consume = (events) =>
  Effect.flatMap(
    Scope.make("parallel"),
    (scope) =>
      Effect.flatMap(Effect.exit(Scope.provide(Stream.runHead(events), scope)), (exit) =>
        Effect.andThen(Scope.close(scope, exit), exit))
  )

/**
 * Ways a caller reads a follow's one event: failing in a scope of its own;
 * stopping at it, the caller failing after it in the same scope; failing
 * inside a scope that then closes with a success; and reading to the end,
 * the caller failing after it.
 */
const consumers: ReadonlyArray<Consume> = [
  (events) => Effect.scoped(Stream.runForEach(events, () => Effect.fail("The consumer failed"))),
  (events) => Effect.scoped(Effect.andThen(Stream.runHead(events), Effect.fail("The caller failed"))),
  (events) =>
    Effect.scoped(
      Effect.andThen(Effect.exit(Stream.runForEach(events, () => Effect.fail("The consumer failed"))), Effect.void)
    ),
  (events) => Effect.scoped(Effect.andThen(Stream.runCollect(events), Effect.fail("The caller failed")))
]

/**
 * `cleanup` run with the scope of the context it runs in, as a finalizer
 * has it, which no type says.
 */
const withItsScope = (cleanup: Effect.Effect<void, never, Scope.Scope>): Effect.Effect<void> =>
  Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
    Option.isSome(scope)
      ? Effect.provideService(cleanup, Scope.Scope, scope.value)
      : Effect.die(new Error("The cleanup ran with no scope")))

/** The spans of the SDK's health read whose answer's status is `status` at every read. */
const withStatus = (status: unknown) => withStatusRead(() => status)

/**
 * A status that is `first` at the first `reads` reads and `then` at every
 * read after.
 */
const changingStatus = (first: unknown, reads: number, then: unknown) => {
  let read = 0
  return () => (read++ < reads ? first : then)
}

/** Whether any of `spans` holds `value` as text: in its name, an attribute, or an error as it is exported. */
const holdsWhenExported = (spans: ReadonlyArray<RecordedSpan>, value: string) =>
  spans.some((span) =>
    span.name.includes(value)
    || [...span.attributes.values()].some((each) => String(each).includes(value))
    || exportedErrors(span).some((error) => `${error.name} ${error.message} ${error.stack}`.includes(value))
  )

/** What a test does to a follow's body, as a transport's code can. */
type Shape = <A, E>(body: Stream.Stream<A, E>) => Stream.Stream<A, E>

/** `events` as the REST API carries a follow's events, as text. */
const sseOf = (events: ReadonlyArray<{ readonly type: string; readonly sequence: number }>) =>
  events.map((event) =>
    `id: ${event.sequence}\nevent: ${event.type}\ndata: ${
      JSON.stringify({ data: event, meta: { requestId: "r2" } })
    }\n\n`
  ).join("")

/** What a test does to a follow's body of bytes alone. */
type BodyShape = <E>(body: Stream.Stream<Uint8Array, E>) => Stream.Stream<Uint8Array, E>

/** How a test reads a follow's events, as a caller's code can. */
type Consume = (events: Stream.Stream<unknown, unknown>) => Effect.Effect<unknown, unknown>

/**
 * A follow of a Batch's events through the SDK's Effect client, under
 * `tracer`, its one event read by `consume`, whose body runs `cleanup` as it
 * ends.
 */
const followEnding = (cleanup: Effect.Effect<void, never, Scope.Scope>, tracer: Tracer.Tracer, consume: Consume) =>
  followShaped((body) => body.pipe(Stream.ensuring(withItsScope(cleanup))), tracer, consume)

/**
 * A follow of a Batch's events through the SDK's Effect client, under
 * `tracer`, its one event read by `consume`, its body shaped by `shape`.
 */
const followShaped = (
  shape: BodyShape,
  tracer: Tracer.Tracer,
  consume: Consume,
  events: ReadonlyArray<{ readonly type: string; readonly sequence: number }> = [batchEnded(1)]
) => {
  const text = sseOf(events)
  const answering = HttpClient.make((request) =>
    Effect.sync(() => {
      const answer = HttpClientResponse.fromWeb(
        request,
        new Response(text, { headers: { "content-type": "text/event-stream" } })
      )
      return new Proxy(answer, {
        get: (target, name) => {
          if (name === "~effect/http/HttpClientResponse/WebSource") return () => undefined
          if (name === "stream") {
            const body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError> = Reflect.get(target, name, target)
            return body.pipe(shape)
          }
          return Reflect.get(target, name, target)
        }
      })
    })
  )
  return Effect.exit(
    Effect.flatMap(
      XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
      ),
      (client) => consume(client.jobs.events("j1"))
    ).pipe(Effect.withTracer(tracer))
  )
}

/** `followEnding`, its consumer stopping at the first event. */
const followStoppedEarly = (cleanup: Effect.Effect<void, never, Scope.Scope>, tracer: Tracer.Tracer) =>
  followEnding(cleanup, tracer, Stream.runHead)

/**
 * A cleanup that adds `then` to the scope it runs in, as it runs: a
 * finalizer has the scope of the context it is run in, which no type says.
 */
const addingToItsScope = (then: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
    Option.isSome(scope)
      ? Scope.addFinalizer(scope.value, then)
      : Effect.die(new Error("The cleanup ran with no scope")))

/** How many of `exit`'s errors are `refusingOnce`'s own throw, "The tracer failed". */
const tracerRefusals = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.prettyErrors(exit.cause).filter((error) => error.message.includes("The tracer failed")).length
    : 0

/** A failed span's errors as Effect's OTLP tracer exports them, each with its name, message and stack. */
const exportedErrors = (span: RecordedSpan | undefined) =>
  span?.status._tag === "Ended" && Exit.isFailure(span.status.exit)
    ? Cause.prettyErrors(span.status.exit.cause, { includeCauseInStack: true })
    : []

/** A transport that refuses every request as an Engine does a missing thing, its request id `id`. */
const refusingWith = (id: string) =>
  Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({ error: { type: "not_found", message: "No such thing", retryable: false, requestId: id } }),
            { status: 404, headers: { "content-type": "application/json" } }
          )
        )
      )
    )
  )

/**
 * The request id a refusal gave, as the caller's error keeps it; how many
 * spans record one once the call's span `spanName` ended, under
 * `xrio.request_id` or as any attribute's value, -1 where it did not end;
 * and the message the call's span ended with.
 */
const idsOf = <E>(
  read: (client: XrioClient.XrioClient["Service"]) => Effect.Effect<unknown, E>,
  spanName: string,
  id: string
) =>
  Effect.gen(function*() {
    const { spans, tracer } = recordingTracer()
    const refused = yield* Effect.flatMap(
      XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(refusingWith(id))),
      (client) => Effect.flip(read(client))
    ).pipe(Effect.withTracer(tracer))
    const callSpan = spans.find((span) => span.name === spanName)
    const ended = callSpan?.status._tag === "Ended" ? callSpan.status.exit : undefined
    const failure = ended !== undefined && Exit.isFailure(ended)
      ? Option.getOrUndefined(Cause.findErrorOption(ended.cause))
      : undefined
    return [
      typeof refused === "object" && refused !== null && "requestId" in refused ? refused.requestId : undefined,
      ended === undefined ? -1 : spans.filter((span) =>
        span.attributes.has("xrio.request_id")
        || [...span.attributes.values()].some((value) => String(value).includes(id))
      ).length,
      typeof failure === "object" && failure !== null && "message" in failure ? failure.message : undefined
    ]
  })

/** Whether `value` is an `Error` of any realm, as the runtime's own `Error.isError` says. */
const isAnyError = (value: unknown): boolean => {
  const isError: unknown = Reflect.get(Error, "isError")
  return typeof isError === "function" && isError(value) === true
}

/** The reasons a failed span ended with, as its tracer was given them. */
const endedReasons = (span: RecordedSpan | undefined) =>
  span?.status._tag === "Ended" && Exit.isFailure(span.status.exit) ? span.status.exit.cause.reasons : []

/** Whether `request` carries JSON, as a Fetch's and a Batch submission's do. */
const carriesJson = (request: HttpClientRequest.HttpClientRequest) =>
  request.headers["content-type"] === "application/json"

/** An answer of `data` to `request`, as an Engine's of 200, which a transport of a test's own gives in memory. */
const answerWith = (request: HttpClientRequest.HttpClientRequest, data: unknown) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify({ data, meta: { requestId: "r" } }), {
      headers: { "content-type": "application/json" }
    })
  )

/** The Effect client of the Engine at `url`, through the runtime's `fetch`. */
const effectClient = (options: XrioClient.Options) =>
  XrioClient.make(options).pipe(Effect.provide(FetchHttpClient.layer))

/** What a Promise rejected with, or a failure of the test when it resolved. */
const rejection = (promise: () => Promise<unknown>) =>
  Effect.promise(async () => {
    try {
      await promise()
    } catch (error) {
      return error
    }
    throw new Error("Expected a rejection")
  })

/** Every item of `items`, read until they end. */
const collected = async <A>(items: AsyncIterable<A>): Promise<ReadonlyArray<A>> => {
  const all: Array<A> = []
  for await (const item of items) all.push(item)
  return all
}

/**
 * A state directory of the test's own whose key file holds `text`, made
 * private as the Engine makes its own: opened as the Engine opens one, so
 * that on Windows the key file takes the private folder's access list.
 */
const stateDirectoryWith = (text: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* openedStateDirectory
    yield* fileSystem.writeFileString(join(directory, "engine.key"), text, { mode: 0o600 })
    return directory
  })

/** A key of the Engine's form that the Engine this test runs does not take. */
const wrongKey = otherKey(key)

/** A Batch's page that failed, as a stand-in of an Engine's events gives it. */
const failedPage = {
  url: "https://example.com/",
  status: "failed",
  error: { type: "internal", message: "m", retryable: false }
}

/** The event of a Batch's page that ended, numbered `sequence`, as the REST API carries it. */
const pageEnded = (sequence: number) => ({ type: "pageEnded", sequence, position: 0, page: failedPage })

/** The event of a Batch's end, numbered `sequence`, as the REST API carries it. */
const batchEnded = (sequence: number) => ({ type: "batchEnded", sequence, status: "completed" })

withoutShellProxies()

/** A request the stand-in Engine refuses before anything is loaded: its address is not one a Fetch may reach. */
const forbidden = { url: "http://10.0.0.1/" }

/** The pattern xrio serve holds a state directory's path to, as its settings' JSON Schema gives it. */
const statePathPattern = new RegExp(
  Schema.decodeUnknownSync(
    Schema.Struct({ properties: Schema.Struct({ stateDirectory: Schema.Struct({ pattern: Schema.String }) }) })
  )(Settings.fileJsonSchema()).properties.stateDirectory.pattern,
  "u"
)

/** Whether xrio serve takes `path` as its state directory: one that is not empty and fits its pattern. */
const takenAsPath = (path: string) => path.length > 0 && statePathPattern.test(path)

/** Whether a read of a key file took it, whatever either reader says when it does not. */
const takenBy = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  read.pipe(Effect.match({ onFailure: () => false, onSuccess: () => true }))

describe("A key the Engine makes", () => {
  // Each key served by an Engine of its own, on loopback, as `xrio serve` serves its key file's.
  it.effect("is one both of the SDK's clients send, given or read from a key file, and the Engine takes", () =>
    Effect.gen(function*() {
      for (const made of Array.from({ length: 8 }, () => Redacted.value(makeEngineKey()))) {
        yield* Effect.gen(function*() {
          const url = yield* listenerUrl
          const stateDirectory = yield* stateDirectoryWith(`${made}\n`)
          for (const options of [{ url, key: made }, { url, stateDirectory }]) {
            const health = yield* (yield* effectClient(options)).health
            assert.strictEqual(health.data.status, "ok", made)
            const promised = yield* Effect.promise(async () => (await createClient(options)).health())
            assert.strictEqual(promised.data.status, "ok", made)
          }
        }).pipe(
          Effect.provide(
            EngineServer.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(made) }).pipe(
              Layer.provide(idleEngine),
              Layer.provideMerge(NodeServices.layer)
            )
          ),
          Effect.scoped
        )
      }
    }))
})

/**
 * How both TypeScript clients read a Batch's answers before jobs had kinds,
 * at d12fb464, written out field for field, so that a later change to the
 * clients' reading or to the contract leaves these as they were: a Batch,
 * its status any text, as the clients read it openly; a part of its pages,
 * each page as `ReadBatchPage` reads it, which this change leaves as it was;
 * and an event, of a Batch's kinds, a `pageEnded`'s page read so too. Each
 * reads what the test's answers hold, a Batch, its pages, a `pageEnded` with
 * a page's result and its `batchEnded`, at least as strictly as those
 * clients did, which is enough to show that a Batch's answers still read;
 * and each leaves out a field it does not know, as theirs did.
 */
const batchBefore = Schema.Struct({
  data: Schema.Struct({
    id: JobId,
    status: Schema.String,
    submittedAt: Schema.DateTimeUtcFromString,
    endedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
    expiresAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
    pages: Schema.Struct({
      total: Schema.Natural,
      queued: Schema.Natural,
      running: Schema.Natural,
      succeeded: Schema.Natural,
      failed: Schema.Natural,
      cancelled: Schema.Natural
    })
  }),
  meta: RequestMeta
})
const partBefore = Schema.Struct({
  data: Schema.Struct({ pages: Schema.NonEmptyArray(ReadBatchPage), next: Schema.optionalKey(Schema.NonEmptyString) }),
  meta: RequestMeta
})
const eventBefore = Schema.Struct({
  data: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("pageEnded"),
      sequence: Schema.Natural,
      position: Schema.Natural,
      page: ReadBatchPage
    }),
    Schema.Struct({
      type: Schema.Literal("batchEnded"),
      sequence: Schema.Natural,
      status: Schema.Literals(["completed", "cancelled"])
    }),
    Schema.Struct({ type: Schema.Literal("batchWaiting"), sequence: Schema.Natural, reason: Schema.String }),
    Schema.Struct({ type: Schema.Literal("batchResumed"), sequence: Schema.Natural })
  ]),
  meta: RequestMeta
})

/**
 * An answer of the Engine at `url` to `method` on `path`, with `body` sent
 * as JSON: its content type and its text, each read by the case as the
 * clients before jobs had kinds read that route's answer.
 */
const answerOf = (url: string, method: string, path: string, body?: unknown) =>
  Effect.promise(async () => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    return { contentType: response.headers.get("content-type") ?? "", text: await response.text() }
  })

/** `answer`'s JSON, read by `schema`. */
const readAs = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  answer: { readonly text: string }
) => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(answer.text)

/**
 * The events of a job's stream, as the clients before jobs had kinds read
 * them, by the SDK's own read path, which this change leaves as it was:
 * its content type `text/event-stream`, with parameters or none, as the
 * SDK's follow checks it, and none that only begins so; its text read by
 * the SDK's reader of the format, `Sse.decode`; each event's data then read
 * by `eventBefore`, its id its sequence and its name its type, which they
 * refused otherwise, as a follower that sends the id back would miss events
 * or see them twice.
 */
const eventsBefore = ({ contentType, text }: { readonly contentType: string; readonly text: string }) =>
  Effect.sync(() => assert.match(contentType, /^text\/event-stream\s*(;|$)/i, "not server-sent events")).pipe(
    Effect.andThen(
      Stream.make(text).pipe(
        Stream.pipeThroughChannel(Sse.decode({ maxEventSize: Number.POSITIVE_INFINITY })),
        Stream.mapEffect((event) =>
          Effect.sync(() => {
            const { data } = Schema.decodeUnknownSync(Schema.fromJsonString(eventBefore))(event.data)
            assert.deepStrictEqual([event.id, event.event], [String(data.sequence), data.type])
            return data
          })
        ),
        Stream.runCollect
      )
    )
  )

/** `text` as an answer of the event stream's content type. */
const eventStream = (text: string) => ({ contentType: "text/event-stream", text })

describe("A job's stream as the clients before jobs had kinds read it", () => {
  const data = JSON.stringify({
    data: { type: "batchEnded", sequence: 1, status: "cancelled" },
    meta: { requestId: "r" }
  })
  const frame = `id: 1\nevent: batchEnded\ndata: ${data}\n`

  it.effect("reads a frame that a blank line ends, and none that no blank line ends", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* eventsBefore(eventStream(`: open\n\n${frame}\n`)), [
        { type: "batchEnded", sequence: 1, status: "cancelled" }
      ])
      assert.deepStrictEqual(yield* eventsBefore(eventStream(`: open\n\n${frame}`)), [])
    }))

  it.effect("reads a stream whose content type has parameters, and refuses one that only begins as an event stream's", () =>
    Effect.gen(function*() {
      const ended = [{ type: "batchEnded" as const, sequence: 1, status: "cancelled" as const }]
      for (const contentType of ["text/event-stream; charset=utf-8", "Text/Event-Stream"]) {
        assert.deepStrictEqual(yield* eventsBefore({ contentType, text: `${frame}\n` }), ended, contentType)
      }
      for (const contentType of ["text/event-stream-invalid", "text/event-streams", "application/json", ""]) {
        const refused = yield* Effect.exit(eventsBefore({ contentType, text: `${frame}\n` }))
        assert.isTrue(Exit.isFailure(refused), contentType)
      }
    }))

  it.effect("refuses a frame with its data line twice, whose lines the reader joins into one text", () =>
    Effect.gen(function*() {
      const twice = yield* Effect.exit(eventsBefore(eventStream(`: open\n\n${frame}data: ${data}\n\n`)))
      assert.isTrue(Exit.isFailure(twice))
    }))

  it.effect("refuses a pageEnded with no page, which those clients required", () =>
    Effect.gen(function*() {
      const pageless = JSON.stringify({
        data: { type: "pageEnded", sequence: 1, position: 0 },
        meta: { requestId: "r" }
      })
      const refused = yield* Effect.exit(eventsBefore(eventStream(`id: 1\nevent: pageEnded\ndata: ${pageless}\n\n`)))
      assert.isTrue(Exit.isFailure(refused))
    }))

  it.effect("refuses an event whose sequence and id are below 0, as the SDK's models do", () =>
    Effect.gen(function*() {
      const below = JSON.stringify({
        data: { type: "batchEnded", sequence: -1, status: "cancelled" },
        meta: { requestId: "r" }
      })
      const refused = yield* Effect.exit(eventsBefore(eventStream(`id: -1\nevent: batchEnded\ndata: ${below}\n\n`)))
      assert.isTrue(Exit.isFailure(refused))
    }))
})

/** A page's result, as a Fetch that loaded `url` returns it, with a short page's Markdown that names its path. */
const loadedAs = (url: string): FetchResponse => ({
  data: { url, markdown: `# ${new URL(url).pathname}` },
  meta: {
    requestId: `request of ${url}`,
    status: 200,
    verdict: "ok",
    mode: "http",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: 10, browserMs: 0 }
  }
})

/**
 * The job routes' reader, its Batcher and Crawler, on a queue of their own
 * in memory, whose Batches' pages each end as a Fetch that loaded them with
 * a short page's Markdown: so that a Batch's stream gives each page's result
 * before its end, which the idle Engine's queue, running no page, never does.
 */
const pagesLoaded = Jobs.layer.pipe(
  Layer.provideMerge(Layer.merge(Batcher.layer, Crawler.layer)),
  Layer.provide(crawlWebhooks),
  Layer.provide(JobQueue.layer({
    handlers: [
      JobQueue.handle(Batcher.kind, (request) => Effect.sync(() => loadedAs(request.url)))
    ],
    concurrency: 1
  })),
  Layer.provide(Storage.layerMemory),
  Layer.fresh
)

// Through the Engine's own listener on loopback, on an Engine whose Batches' pages end with a result.
layer(listening.pipe(Layer.provideMerge(Layer.merge(idleEngine, pagesLoaded))), { excludeTestServices: true })(
  "The clients before jobs had kinds, of an Engine that ends a Batch's pages",
  (it) => {
    it.effect("read a Batch's pages that ended with their results, in its part and in its stream", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const urls = ["https://example.com/a", "https://example.com/b"]
        const { id } = readAs(batchBefore, yield* answerOf(url, "POST", "/v1/batch", { urls })).data
        // Followed to its end, which a stream of a Batch that ends gives last: each page's result comes before it.
        const events = yield* eventsBefore(yield* answerOf(url, "GET", `/v1/jobs/${id}/events`))
        assert.deepStrictEqual(events.map((event) => event.type), ["pageEnded", "pageEnded", "batchEnded"])
        const ended = events.flatMap((event) => event.type === "pageEnded" ? [event.page] : [])
        assert.sameMembers(ended.map((page) => page.url), urls)
        for (const page of ended) {
          assert.include(page.status === "succeeded" && "data" in page ? page.data.markdown ?? "" : "", "# /")
        }
        const part = readAs(partBefore, yield* answerOf(url, "GET", `/v1/jobs/${id}/pages`)).data
        assert.deepStrictEqual(
          part.pages.map((page) => [page.url, page.status]),
          urls.map((sent) => [sent, "succeeded"])
        )
      }))
  }
)

const headedForSdk = headedToLaunch()

layer(listening.pipe(Layer.provideMerge(headedForSdk.engine)), {
  excludeTestServices: true
})("The SDK's clients of an Engine with a headed browser to launch", (it) => {
  it.effect.skipIf(process.platform !== "linux")(
    "carry why the Engine refuses a Fetch of macOS on Linux, which makes no Session and launches no browser for it",
    () =>
      headedForSdk.launchesNothing(Effect.gen(function*() {
        const url = yield* listenerUrl
        const message = `Cannot present macos: ${macosOnLinux}`
        for (const mode of ["headed", "auto"] as const) {
          const asked = { url: "https://example.com/", mode, persona: { os: "macos" } } as const
          const refused = yield* Effect.flip((yield* effectClient({ url, key })).fetch(asked))
          assert.deepStrictEqual([refused._tag, refused.message], ["InvalidRequest", message])
          const rejected = yield* rejection(async () => (await createClient({ url, key })).fetch(asked))
          assert.deepStrictEqual(
            rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.message] : [],
            ["invalid_request", 400, message]
          )
        }
      }))
  )
})

describe("The SDK's clients", () => {
  // Through the Engine's own listener on loopback, as a program reaches it, on an Engine that loads no page.
  layer(listening.pipe(Layer.provideMerge(idleEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("answer its health with the key given, or with the key its key file holds", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const stateDirectory = yield* stateDirectoryWith(`${key}\n`)
        for (const options of [{ url, key }, { url, key: Redacted.make(key) }, { url, stateDirectory }]) {
          const client = yield* effectClient(options)
          const health = yield* client.health
          assert.deepStrictEqual(health.data, Health.make({ status: "ok" }))
          assert.isNotEmpty(health.meta.requestId)
          const promised = yield* Effect.promise(async () => (await createClient(options)).health())
          assert.deepStrictEqual(promised.data, { status: "ok" })
        }
      }))

    it.effect("read a Site's Playbook and reset it, and fail as the Engine does for a host inside a Site", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const playbooks = yield* Playbook.Playbooks
        yield* playbooks.record({ site: Site.Site.make("rivers.example"), mode: "headless", verdict: "ok" })

        const shown = yield* client.playbooks.show("rivers.example")
        assert.deepStrictEqual(shown.data, {
          site: "rivers.example",
          modes: { headless: { attempts: 1, succeeded: 1, successRate: 1 } }
        })
        const promisedShown = yield* Effect.promise(() => promised.playbooks.show("rivers.example"))
        assert.deepStrictEqual(promisedShown.data, shown.data)
        const reset = yield* client.playbooks.reset("rivers.example")
        assert.deepStrictEqual(reset.data, { site: "rivers.example", forgotten: 1 })
        const promisedReset = yield* Effect.promise(() => promised.playbooks.reset("rivers.example"))
        assert.deepStrictEqual(promisedReset.data, { site: "rivers.example", forgotten: 0 })

        // A Site as long as a host name may be, past the router's own limit on a path's parameter.
        const long = `${"a".repeat(63)}.s3-website.ap-southeast-2.amazonaws.com`
        assert.deepStrictEqual((yield* client.playbooks.show(long)).data, { site: long, modes: {} })
        const promisedLong = yield* Effect.promise(() => promised.playbooks.reset(long))
        assert.deepStrictEqual(promisedLong.data, { site: long, forgotten: 0 })

        const inside = yield* Effect.flip(client.playbooks.show("shop.rivers.example"))
        assert.strictEqual(inside._tag, "InvalidRequest")
        assert.include(inside.message, "its Site is rivers.example")
        const rejected = yield* rejection(() => promised.playbooks.reset("shop.rivers.example"))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status] : [],
          ["invalid_request", 400]
        )
      }))

    it.effect("refuse a Site no path can name, or longer than a host name, before sending anything", () =>
      Effect.gen(function*() {
        // A client of no Engine at all: the refusal comes before anything is sent.
        const client = yield* effectClient({ url: `http://127.0.0.1:${unusedPort}`, key })
        for (const name of ["", ".", "..", "half \uD800", "a".repeat(254)]) {
          const refused = yield* Effect.flip(client.playbooks.show(name))
          assert.strictEqual(refused._tag, "InvalidRequest", name)
        }
        // Its length is checked before it is encoded, which a long enough text would fail: a text both too long and
        // holding half of a character is refused for its length.
        const both = yield* Effect.flip(client.playbooks.show(`\uD800${"a".repeat(253)}`))
        assert.include(both.message, "of at most 253 bytes")
      }))

    it.effect("fail with the contract's error the Engine answered with, and reject with its type, status and details", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const refused = yield* Effect.flip(client.fetch(forbidden))
        assert.strictEqual(refused._tag, "ForbiddenTarget")
        assert.strictEqual(refused._tag === "ForbiddenTarget" ? refused.url : "", "http://10.0.0.1/")

        const rejected = yield* rejection(async () => (await createClient({ url, key })).fetch(forbidden))
        assert.instanceOf(rejected, XrioApiError)
        if (!(rejected instanceof XrioApiError)) return
        assert.deepStrictEqual(
          [rejected.type, rejected.status, rejected.retryable, rejected.details],
          ["forbidden_target", 403, false, { url: "http://10.0.0.1/" }]
        )
        assert.strictEqual(rejected.message, refused.message)
        assert.isNotEmpty(rejected.requestId)

        // Without the Engine's key, every request is refused for that first.
        const unauthorized = yield* Effect.flip((yield* effectClient({ url, key: wrongKey })).health)
        assert.strictEqual(unauthorized._tag, "Unauthorized")
        const rejectedKey = yield* rejection(async () => (await createClient({ url, key: wrongKey })).fetch(forbidden))
        assert.deepStrictEqual(
          rejectedKey instanceof XrioApiError ? [rejectedKey.type, rejectedKey.status] : [],
          ["unauthorized", 401]
        )
      }))

    it.effect("refuse a request with a field its operation does not take, as the Engine refuses it, before sending it", () =>
      Effect.gen(function*() {
        // A client of no Engine at all: the refusal comes before anything is sent.
        const url = `http://127.0.0.1:${unusedPort}`
        const client = yield* effectClient({ url, key })
        // As a program without types would send it.
        const misspelled = { url: "https://example.com/", visibel: true }
        const retryRulesMisspelled = {
          urls: ["https://example.com/"] as const,
          retryRules: { maxAttempts: 2, tries: 2 }
        }
        const refused = yield* Effect.flip(client.fetch(misspelled))
        assert.strictEqual(refused._tag, "InvalidRequest")
        assert.include(refused.message, "visibel")
        const batch = yield* Effect.flip(
          client.batch.submit(retryRulesMisspelled)
        )
        assert.strictEqual(batch._tag, "InvalidRequest")

        const rejected = yield* rejection(async () => (await createClient({ url, key })).fetch(misspelled))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.requestId] : [],
          ["invalid_request", 400, undefined]
        )

        // What no request can carry: an id a URL reads as a step up its path or that no URL can encode, as one
        // that holds half of a character, or an event no sequence numbers.
        for (const id of [".", "..", "\uD800"]) {
          for (
            const refusedId of [client.jobs.get(id), Effect.asVoid(client.jobs.pages(id)), client.jobs.cancel(id)]
          ) {
            assert.strictEqual((yield* Effect.flip(refusedId))._tag, "InvalidRequest", id)
          }
          const events = yield* Effect.flip(Stream.runCollect(client.jobs.events(id)))
          assert.strictEqual(events._tag, "InvalidRequest", id)
        }
        for (const after of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          const events = yield* Effect.flip(Stream.runCollect(client.jobs.events("j1", { after })))
          assert.strictEqual(events._tag, "InvalidRequest", String(after))
          assert.include(events.message, "no event's sequence")
        }
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        // The same ids through the Promise client's read of a Batch's pages, each refused before sending.
        for (const id of [".", "..", "\uD800"]) {
          const rejectedId = yield* rejection(() => promised.jobs.pages(id))
          assert.deepStrictEqual(
            rejectedId instanceof XrioApiError ? [rejectedId.type, rejectedId.requestId] : [],
            ["invalid_request", undefined],
            id
          )
        }
        const rejectedAfter = yield* rejection(() => collected(promised.jobs.events("j1", { after: -1 })))
        assert.deepStrictEqual(
          rejectedAfter instanceof XrioApiError ? [rejectedAfter.type, rejectedAfter.status] : [],
          ["invalid_request", 400]
        )
      }))

    it.effect("fail with the id the Engine gave each request, in both clients, one of its own for each", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const first = yield* Effect.flip(client.jobs.get("none"))
        const second = yield* Effect.flip(client.jobs.get("none"))
        const rejected = yield* rejection(() => promised.jobs.get("none"))
        assert.deepStrictEqual([first._tag, second._tag], ["NotFound", "NotFound"])
        assert.instanceOf(rejected, XrioApiError)
        const ids = [
          first._tag === "NotFound" ? first.requestId : undefined,
          second._tag === "NotFound" ? second.requestId : undefined,
          rejected instanceof XrioApiError ? rejected.requestId : undefined
        ]
        for (const id of ids) {
          assert.isString(id)
          assert.isNotEmpty(id)
        }
        assert.strictEqual(new Set(ids).size, 3, JSON.stringify(ids))
      }))

    it.effect("read a Batch's pages a part at a time, through its cursors, and every page in order", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        // Twelve URLs, more than a part holds: the stand-in Engine runs no page, so each stays queued until cancelled.
        const urls = Arr.makeBy(12, (position) => `https://example.com/${position}`)
        const submitted = yield* client.batch.submit({ urls })
        const { id } = submitted.data
        const part = yield* client.jobs.pages(id)
        assert.deepStrictEqual(
          part.data.pages.map((page) => [page.url, page.status]),
          urls.slice(0, 10).map((sent) => [sent, "queued"])
        )
        assert.isString(part.data.next)
        const after = yield* client.jobs.pages(id, { cursor: part.data.next ?? "" })
        assert.deepStrictEqual(after.data.pages.map((page) => page.url), urls.slice(10))
        assert.isUndefined(after.data.next)
        yield* client.jobs.cancel(id)
        const every = yield* Stream.runCollect(client.jobs.everyPage(id))
        assert.deepStrictEqual(every.map((page) => [page.url, page.status]), urls.map((sent) => [sent, "cancelled"]))

        const promised = yield* Effect.promise(() => createClient({ url, key }))
        // A cursor is the Engine's to judge: one that is not one a part gives is sent, and the Engine refuses it,
        // with the id of the request it refused, through both clients.
        const cursor = yield* Effect.flip(client.jobs.pages(id, { cursor: "not a cursor" }))
        assert.strictEqual(cursor._tag, "InvalidRequest")
        assert.isString(cursor._tag === "InvalidRequest" ? cursor.requestId : undefined)
        const rejectedCursor = yield* rejection(() => promised.jobs.pages(id, { cursor: "not a cursor" }))
        assert.deepStrictEqual(
          rejectedCursor instanceof XrioApiError ? [rejectedCursor.type, rejectedCursor.status] : [],
          ["invalid_request", 400]
        )
        assert.isString(rejectedCursor instanceof XrioApiError ? rejectedCursor.requestId : undefined)
        const promisedPart = yield* Effect.promise(() => promised.jobs.pages(id))
        assert.deepStrictEqual(promisedPart.data.pages.map((page) => page.url), urls.slice(0, 10))
        assert.strictEqual(promisedPart.data.next, part.data.next)
        const promisedEvery = yield* Effect.promise(() => collected(promised.jobs.everyPage(id)))
        assert.deepStrictEqual(
          promisedEvery.map((page) => [page.url, page.status]),
          urls.map((sent) => [sent, "cancelled"])
        )
      }))

    it.effect("give a Batch's answers, its submission's and every job route's, as the clients before jobs had kinds read them", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        // The stand-in Engine runs no page, so the Batch is running until it is cancelled.
        const submitted = yield* answerOf(url, "POST", "/v1/batch", {
          urls: ["https://example.com/a", "https://example.com/b"]
        })
        const id = readAs(batchBefore, submitted).data.id
        const read = yield* answerOf(url, "GET", `/v1/jobs/${id}`)
        const cancelled = yield* answerOf(url, "DELETE", `/v1/jobs/${id}`)
        const statuses = [submitted, read, cancelled].map((each) => {
          const job = readAs(batchBefore, each).data
          assert.strictEqual(job.id, id)
          assert.notProperty(job, "kind")
          // The answer itself names the kind, which only a client that knows kinds reads.
          assert.strictEqual(readAs(ReadBatchResponse, each).data.kind, "batch")
          return job.status
        })
        assert.deepStrictEqual(statuses, ["running", "running", "cancelled"])

        const part = readAs(partBefore, yield* answerOf(url, "GET", `/v1/jobs/${id}/pages`)).data
        assert.notProperty(part, "kind")
        assert.deepStrictEqual(part.pages.map((page) => page.status), ["cancelled", "cancelled"])

        assert.deepStrictEqual(yield* eventsBefore(yield* answerOf(url, "GET", `/v1/jobs/${id}/events`)), [{
          type: "batchEnded",
          sequence: 1,
          status: "cancelled"
        }])
      }))

    it.effect("submit a Batch, read it, follow its events and cancel it, and find none that is not there", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        // The stand-in Engine runs no page, so a Batch stays queued until it is cancelled.
        const submitted = yield* client.batch.submit({ urls: ["https://example.com/a", "https://example.com/b"] })
        assert.deepStrictEqual([submitted.data.status, submitted.data.pages.queued], ["running", 2])
        const read = yield* client.jobs.get(submitted.data.id)
        assert.deepStrictEqual(read.data, submitted.data)
        const cancelled = yield* client.jobs.cancel(submitted.data.id)
        assert(isBatch(cancelled.data))
        assert.deepStrictEqual([cancelled.data.status, cancelled.data.pages.cancelled], ["cancelled", 2])
        const events = yield* Stream.runCollect(client.jobs.events(submitted.data.id))
        assert.deepStrictEqual(events.map((event) => event.data), [{
          type: "batchEnded",
          sequence: 1,
          status: "cancelled"
        }])

        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const other = yield* Effect.promise(() => promised.batch.submit({ urls: ["https://example.com/c"] }))
        // Dates as JSON carries them, as the contract's types encode them.
        assert.strictEqual(typeof other.data.submittedAt, "string")
        assert.deepStrictEqual(Schema.decodeUnknownSync(BatchResponse)(other).data.id, other.data.id)
        const promisedRead = yield* Effect.promise(() => promised.jobs.get(other.data.id))
        assert.deepStrictEqual(promisedRead.data, other.data)
        const otherCancelled = yield* Effect.promise(() => promised.jobs.cancel(other.data.id))
        assert.strictEqual(otherCancelled.data.status, "cancelled")
        const followed = yield* Effect.promise(() => collected(promised.jobs.events(other.data.id)))
        assert.deepStrictEqual(followed.map((event) => event.data.type), ["batchEnded"])
        assert.isNotEmpty(followed[0]?.meta.requestId)

        // A follow at the Batch's last event, and one past it, is given its end again, under its own id, and ends
        // there, through both clients.
        const end = { type: "batchEnded", sequence: 1, status: "cancelled" } as const
        for (const after of [1, 2]) {
          const again = yield* Stream.runCollect(client.jobs.events(submitted.data.id, { after }))
          assert.deepStrictEqual(again.map((event) => event.data), [end], `Effect, after ${after}`)
          const promisedAgain = yield* Effect.promise(() => collected(promised.jobs.events(other.data.id, { after })))
          assert.deepStrictEqual(promisedAgain.map((event) => event.data), [end], `Promise, after ${after}`)
        }

        for (
          const missing of [
            Effect.asVoid(client.jobs.get("none")),
            Effect.asVoid(client.jobs.pages("none")),
            Effect.asVoid(client.jobs.cancel("none"))
          ]
        ) {
          assert.strictEqual((yield* Effect.flip(missing))._tag, "NotFound")
        }
        const missingPages = yield* Effect.flip(Stream.runCollect(client.jobs.everyPage("none")))
        assert.strictEqual(missingPages._tag, "NotFound")
        for (
          const call of [() => promised.jobs.pages("none"), () => collected(promised.jobs.everyPage("none"))]
        ) {
          const rejectedMissing = yield* rejection(call)
          assert.deepStrictEqual(
            rejectedMissing instanceof XrioApiError ? [rejectedMissing.type, rejectedMissing.status] : [],
            ["not_found", 404]
          )
        }
        const missingEvents = yield* Effect.flip(Stream.runCollect(client.jobs.events("none")))
        assert.strictEqual(missingEvents._tag, "NotFound")
        const rejected = yield* rejection(() => collected(promised.jobs.events("none")))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status] : [],
          ["not_found", 404]
        )
      }))

    it.effect("submit a Crawl, read it and its pages, follow its events and cancel it, through both clients", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        // The stand-in Engine runs no page, so a Crawl stays queued, as its start URL's page alone, until cancelled.
        const submitted = yield* client.crawl.submit({ url: "https://example.com/start", maxDepth: 1 })
        assert.deepStrictEqual(
          [submitted.data.kind, submitted.data.status, submitted.data.limit, submitted.data.pages.queued],
          ["crawl", "running", 100, 1]
        )
        const read = yield* client.jobs.get(submitted.data.id)
        assert(isCrawl(read.data))
        assert.deepStrictEqual(read.data, submitted.data)
        const part = yield* client.jobs.pages(submitted.data.id)
        assert.deepStrictEqual(part.data, {
          kind: "crawl",
          pages: [{ url: HttpUrl.make("https://example.com/start"), status: "queued", depth: 0 }]
        })
        const cancelled = yield* client.jobs.cancel(submitted.data.id)
        assert(isCrawl(cancelled.data))
        assert.deepStrictEqual([cancelled.data.status, cancelled.data.pages.cancelled], ["cancelled", 1])
        const events = yield* Stream.runCollect(client.jobs.events(submitted.data.id))
        assert.deepStrictEqual(events.map((event) => event.data), [
          { type: "jobEnded", kind: "crawl", sequence: 1, status: "cancelled" }
        ])
        const pages = yield* Stream.runCollect(client.jobs.everyPage(submitted.data.id))
        assert.deepStrictEqual(pages.map((page) => [page.url, page.status]), [[
          "https://example.com/start",
          "cancelled"
        ]])

        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const other = yield* Effect.promise(() => promised.crawl.submit({ url: "https://example.org/", limit: 3 }))
        // Dates as JSON carries them, as the contract's types encode them.
        assert.strictEqual(typeof other.data.submittedAt, "string")
        assert.deepStrictEqual(Schema.decodeUnknownSync(CrawlResponse)(other).data.limit, 3)
        const promisedRead = yield* Effect.promise(() => promised.jobs.get(other.data.id))
        assert.deepStrictEqual(promisedRead.data, other.data)
        const promisedPart = yield* Effect.promise(() => promised.jobs.pages(other.data.id))
        assert.deepStrictEqual(promisedPart.data, {
          kind: "crawl",
          pages: [{ url: "https://example.org/", status: "queued", depth: 0 }]
        })
        const otherCancelled = yield* Effect.promise(() => promised.jobs.cancel(other.data.id))
        assert.strictEqual(otherCancelled.data.status, "cancelled")
        const followed = yield* Effect.promise(() => collected(promised.jobs.events(other.data.id)))
        assert.deepStrictEqual(followed.map((event) => event.data.type), ["jobEnded"])
        const promisedPages = yield* Effect.promise(() => collected(promised.jobs.everyPage(other.data.id)))
        // A Crawl's page as JSON carries it, its depth with it.
        assert.deepStrictEqual(promisedPages, [{ url: "https://example.org/", status: "cancelled", depth: 0 }])

        // A request the Engine would refuse is refused before it is sent, by both clients, as a program without types
        // would send it.
        const misspelled = { url: "https://example.com/", limt: 3 }
        const refused = yield* Effect.flip(client.crawl.submit(misspelled))
        assert.strictEqual(refused._tag, "InvalidRequest")
        const rejected = yield* rejection(() => promised.crawl.submit(misspelled))
        assert.deepStrictEqual(rejected instanceof XrioApiError ? [rejected.type] : [], ["invalid_request"])
      }))

    it.effect("send each request in a span of its route, and each call in a span of its own, which name none of the request's parameters", () =>
      Effect.gen(function*() {
        const collector = yield* makeCollector()
        const url = yield* listenerUrl
        // A Batch's id and a Site with a password a caller pasted into them, which the Engine refuses or finds none of.
        const failures = yield* Effect.scoped(
          Effect.gen(function*() {
            const client = yield* effectClient({ url, key })
            yield* client.health
            // Refused by the client before it is sent: no path can name it.
            yield* Effect.flip(client.playbooks.show(".."))
            yield* Effect.flip(client.fetch({ url: "http://10.0.0.1/" }))
            yield* client.fetchUrls({ urls: ["http://10.0.0.1/", "http://10.0.0.2/"] })
            const submitted = yield* client.batch.submit({ urls: ["https://example.com/"] })
            yield* client.jobs.cancel(submitted.data.id)
            const crawl = yield* client.crawl.submit({ url: "https://example.com/" })
            yield* client.jobs.cancel(crawl.data.id)
            yield* client.jobs.pages(submitted.data.id)
            yield* Stream.runCollect(client.jobs.everyPage(submitted.data.id))
            // A follow whose consumer fails at its event: the follow's own span records the follow, which ended well.
            yield* Effect.flip(
              Stream.runForEach(client.jobs.events(submitted.data.id), () => Effect.fail("the consumer's own")).pipe(
                Effect.withSpan("the consumer's follow")
              )
            )
            return [
              yield* Effect.flip(client.jobs.get(secretJob)),
              yield* Effect.flip(client.jobs.cancel(secretJob)),
              yield* Effect.flip(Stream.runCollect(client.jobs.events(secretJob))),
              yield* Effect.flip(client.jobs.pages(secretJob)),
              yield* Effect.flip(Stream.runCollect(client.jobs.everyPage(secretJob))),
              yield* Effect.flip(client.playbooks.show(secretSite)),
              yield* Effect.flip(client.playbooks.reset(secretSite))
            ]
          }).pipe(Effect.provide(telemetryTo(collector)))
        )
        assert.deepStrictEqual(failures.map((failure) => failure._tag), [
          "NotFound",
          "NotFound",
          "NotFound",
          "NotFound",
          "NotFound",
          "InvalidRequest",
          "InvalidRequest"
        ])
        const spans = spansIn(collector)
        const names = spans.map((span) => span.name)
        for (
          const name of [
            "GET /v1/health",
            "POST /v1/fetch",
            "POST /v1/batch",
            "POST /v1/crawl",
            "GET /v1/jobs/{id}",
            "DELETE /v1/jobs/{id}",
            "GET /v1/jobs/{id}/events",
            "GET /v1/jobs/{id}/pages",
            "GET /v1/playbooks/{site}",
            "DELETE /v1/playbooks/{site}",
            "Calls.health",
            "Calls.fetch",
            "Calls.fetchUrls",
            "Calls.submitBatch",
            "Calls.submitCrawl",
            "Calls.getJob",
            "Calls.cancelJob",
            "Calls.jobEvents",
            "Calls.jobPart",
            "Calls.everyJobPage",
            "Calls.showPlaybook",
            "Calls.resetPlaybook"
          ]
        ) {
          assert.include(names, name)
        }
        // Each request's span names a route of the contract's document, by its method and its path.
        const paths = OpenApi.fromApi(RestApi).paths as Record<string, Record<string, unknown>>
        for (const span of spans.filter((exported) => exported.kind === clientSpan)) {
          const [method = "", template = ""] = span.name.split(" ")
          assert.property(paths[template] ?? {}, method.toLowerCase(), span.name)
          assert.strictEqual(attributeOf(span, "url.template"), template, span.name)
        }
        // Effect's own client span, which records the URL, is left out: no span is named by a method alone.
        assert.notInclude(names, "GET")
        assert.notInclude(names, "DELETE")
        const notFound = spans.find((span) => span.name === "GET /v1/jobs/{id}")
        assert.strictEqual(attributeOf(notFound, "http.response.status_code"), 404)
        assert.strictEqual(attributeOf(notFound, "error.type"), "404")
        // An answer of 400 or more fails the request's span, with a message of its status alone.
        assert.deepStrictEqual([notFound?.status?.code, notFound?.status?.message], [2, "The Engine answered 404"])
        assert.deepStrictEqual(
          ["http.request.method", "url.path", "url.scheme", "server.address", "server.port"].map((name) =>
            attributeOf(notFound, name)
          ),
          ["GET", "/v1/jobs/{id}", "http", "127.0.0.1", Number(new URL(url).port)]
        )
        // A failed call's span names its error's kind, and holds no request id: no span of the SDK's does.
        const getJob = spans.find((span) => span.name === "Calls.getJob")
        assert.strictEqual(getJob?.status?.message, "The Engine refused the call with NotFound")
        assert.isTrue(spans.every((span) => attributeOf(span, "xrio.request_id") === undefined))
        // The follow that the Engine refused: its own refusal.
        const follows = spans.filter((span) => span.name === "Calls.jobEvents")
        const refusedFollow = follows.find((span) =>
          span.status?.message === "The Engine refused the call with NotFound"
        )
        assert.isDefined(refusedFollow)
        // Every page's read, a stream as the follow is: its own refusal, and none for the read that ended well.
        const everyPage = spans.filter((span) => span.name === "Calls.everyJobPage")
        const refusedPages = everyPage.find((span) =>
          span.status?.message === "The Engine refused the call with NotFound"
        )
        assert.isDefined(refusedPages)
        assert.isTrue(everyPage.some((span) => span.status?.code !== 2 && span.status?.message === undefined))
        // Each part every page's read asks for, in a span of its own under that read's.
        const parts = spans.filter((span) => span.name === "Calls.jobPart")
        assert.isTrue(parts.some((part) => everyPage.some((read) => part.parentSpanId === read.spanId)))
        // The follow whose consumer failed: no failure of its own.
        const consumer = spans.find((span) => span.name === "the consumer's follow")
        const consumed = follows.find((span) => span.parentSpanId === consumer?.spanId)
        assert.isDefined(consumed)
        assert.deepStrictEqual([consumed?.status?.code === 2, consumed?.status?.message], [false, undefined])
        // A refusal the client made before sending is told apart from the Engine's.
        assert.includeMembers(
          spans.filter((span) => span.name === "Calls.showPlaybook").map((span) => span.status?.message),
          ["The call was refused with InvalidRequest", "The Engine refused the call with InvalidRequest"]
        )
        assertNoneOf(collector, [jobSecret, siteSecret, "/v1/jobs/job-", key])
      }).pipe(Effect.scoped, isolated))

    it.effect("stop following a Batch's events, and a call, when the signal aborts", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* Effect.promise(() => createClient({ url, key }))
        // Queued and never run, so its events never end by themselves.
        const batch = yield* Effect.promise(() => client.batch.submit({ urls: ["https://example.com/"] }))
        const controller = new AbortController()
        const reason = new Error("No longer needed")
        const following = collected(client.jobs.events(batch.data.id, { signal: controller.signal }))
        controller.abort(reason)
        assert.strictEqual(yield* rejection(() => following), reason)

        const health = yield* Effect.promise(() => client.health({ signal: AbortSignal.abort(reason) }).catch(String))
        assert.strictEqual(health, String(reason))
        yield* Effect.promise(() => client.jobs.cancel(batch.data.id))
      }))
  })

  it.effect("refuse options they cannot use: a URL that is not an Engine's, and a key not in the form of an Engine's key", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const secret = "a-key-that-the-test-gave"
      const outsideTheForm = "the key is not in the form of an Engine's key, which is"
      for (
        const [options, reason] of [
          [{ url: "not a URL", key }, "the URL is not one"],
          [{ url: `ftp://127.0.0.1:${unusedPort}`, key }, "scheme is ftp:"],
          [{ url: `http://user-of-the-test:pw-of-the-test@127.0.0.1:${unusedPort}`, key }, "a user name, a password"],
          [{ url: `http://user-of-the-test@127.0.0.1:${unusedPort}`, key }, "a user name, a password"],
          [{ url: `http://:pw-of-the-test@127.0.0.1:${unusedPort}`, key }, "a user name, a password"],
          [{ url: `${url}/?token=1`, key }, "a query"],
          [{ url: `${url}/?`, key }, "a query"],
          [{ url: `${url}/#`, key }, "a fragment"],
          [{ url, key: `${secret}\nX-Injected: 1` }, outsideTheForm],
          [{ url, key: `${secret} other` }, outsideTheForm],
          [{ url, key: "" }, outsideTheForm],
          // 43 characters, whose last no 32 bytes' encoding ends in, which a header carries and the Engine refuses.
          [{ url, key: "a".repeat(43) }, outsideTheForm]
        ] as const
      ) {
        const refused = yield* Effect.flip(effectClient(options))
        assert.instanceOf(refused, InvalidOptions, reason)
        assert.include(refused.message, reason)
        const rejected = yield* rejection(() => createClient(options))
        assert.instanceOf(rejected, InvalidOptions, reason)
        for (
          const shown of [
            refused.message,
            inspect(refused),
            String(refused),
            rejected.message,
            inspect(rejected),
            String(rejected)
          ]
        ) {
          assert.notInclude(shown, secret)
          assert.notInclude(shown, "user-of-the-test")
          assert.notInclude(shown, "pw-of-the-test")
        }
      }
    }))

  it.effect("send a key file's key to this machine's loopback alone, past no proxy, and a key given anywhere", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* stateDirectoryWith(key)
      for (const url of ["http://192.0.2.1:8080", "https://engine.example.com", "http://[2001:db8::1]:8080"]) {
        const refused = yield* Effect.flip(effectClient({ url, stateDirectory }))
        assert.instanceOf(refused, KeyUnavailable, url)
        assert.include(refused.message, "sent only to this machine's loopback")
        assert.instanceOf(yield* rejection(() => createClient({ url, stateDirectory })), KeyUnavailable, url)
        // A key given is the program's to send where it chooses, as a server's API key.
        yield* effectClient({ url, key })
      }
      for (const url of ["http://localhost:1", "http://127.0.0.2:1", "http://[::1]:1"]) {
        yield* effectClient({ url, stateDirectory })
      }

      // Nor where a proxy a runtime may use could carry it, unless every NO_PROXY that is set keeps the host from it.
      const url = "http://127.0.0.1:1"
      const proxied = (env: Record<string, string>, clientUrl = url) =>
        Effect.scoped(
          Effect.flatMap(withProxyEnv(env), () => Effect.exit(effectClient({ url: clientUrl, stateDirectory })))
        )
      for (const proxy of ["HTTP_PROXY", "https_proxy", "ALL_PROXY"]) {
        const exit = yield* proxied({ [proxy]: "http://proxy.example:3128" })
        assert.isTrue(exit._tag === "Failure", proxy)
        const refused = exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined
        assert.instanceOf(refused, KeyUnavailable, proxy)
        // Windows reads a variable's name in either case, and the client looks for the upper-case one first.
        const named = process.platform === "win32" ? proxy.toUpperCase() : proxy
        assert.include(refused instanceof Error ? refused.message : "", `${named} names a proxy`)
      }
      for (
        const env of [
          { NO_PROXY: "127.0.0.1" },
          { NO_PROXY: "*" },
          { no_proxy: "localhost,127.0.0.1" },
          { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }
        ]
      ) {
        const exit = yield* proxied({ HTTP_PROXY: "http://proxy.example:3128", ...env })
        assert.isTrue(exit._tag === "Success", JSON.stringify(env))
      }
      // One exemption list that does not name the host is enough to refuse, as a runtime may read that one.
      const either = yield* proxied({
        HTTP_PROXY: "http://proxy.example:3128",
        NO_PROXY: "127.0.0.1",
        no_proxy: "other"
      })
      assert.isTrue(either._tag === "Failure")
      assert.isTrue(
        (yield* proxied({ HTTP_PROXY: "http://proxy.example:3128", no_proxy: "::1" }, "http://[::1]:1"))._tag ===
          "Success"
      )
      // A key given is the program's to send where it chooses.
      yield* Effect.scoped(
        Effect.flatMap(withProxyEnv({ HTTP_PROXY: "http://proxy.example:3128" }), () => effectClient({ url, key }))
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("send the trace context of the route's span, so that the Engine's server span joins the caller's trace", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const { carried, url } = yield* traceRecorder
      yield* Effect.scoped(
        Effect.flatMap(effectClient({ url, key }), (client) => client.health).pipe(
          Effect.provide(telemetryTo(collector))
        )
      )
      const [traceparent] = carried
      assert.isString(traceparent)
      const [, traceId, spanId] = (traceparent ?? "").split("-")
      const span = spansIn(collector).find((exported) => exported.name === "GET /v1/health")
      assert.deepStrictEqual([span?.traceId, span?.spanId], [traceId, spanId])
    }).pipe(Effect.scoped, isolated))

  it.effect("honor the switches of tracing of the call's context, as Effect's own client does, and no transport's span", () =>
    Effect.gen(function*() {
      const { carried, url } = yield* traceRecorder
      const healthUnder = (provide: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) =>
        Effect.gen(function*() {
          const collector = yield* makeCollector()
          carried.length = 0
          yield* Effect.scoped(
            Effect.flatMap(effectClient({ url, key }), (client) => provide(client.health)).pipe(
              Effect.provide(telemetryTo(collector))
            )
          )
          return { spans: spansIn(collector).map((span) => span.name), traceparent: carried[0] }
        })
      // Propagation turned off: neither the span nor the headers.
      const disabled = yield* healthUnder((effect) => Effect.provideService(effect, Tracer.DisablePropagation, true))
      assert.notInclude(disabled.spans, "GET /v1/health")
      assert.isUndefined(disabled.traceparent)
      // A predicate that matches the request, by its key's header as by its URL: neither.
      const matched = yield* healthUnder((effect) =>
        Effect.provideService(
          effect,
          HttpClient.TracerDisabledWhen,
          (request) => request.url.endsWith("/v1/health") && request.headers["authorization"] === `Bearer ${key}`
        )
      )
      assert.notInclude(matched.spans, "GET /v1/health")
      assert.isUndefined(matched.traceparent)
      // The headers turned off: the span, and no headers.
      const quiet = yield* healthUnder((effect) =>
        Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false)
      )
      assert.include(quiet.spans, "GET /v1/health")
      assert.isUndefined(quiet.traceparent)

      // A resumed follow, whose request carries `Last-Event-ID`, matched by it: neither the span nor the headers.
      const followCollector = yield* makeCollector()
      carried.length = 0
      yield* Effect.scoped(
        Effect.flatMap(
          effectClient({ url, key }),
          (client) =>
            Effect.flip(Stream.runDrain(client.jobs.events("j1", { after: 5 }))).pipe(
              Effect.provideService(
                HttpClient.TracerDisabledWhen,
                (request) => request.headers["last-event-id"] === "5"
              )
            )
        ).pipe(Effect.provide(telemetryTo(followCollector)))
      )
      assert.notInclude(spansIn(followCollector).map((span) => span.name), "GET /v1/jobs/{id}/events")
      assert.isUndefined(carried[0])

      /**
       * `run`'s request, sent once, under a predicate of tracing that
       * matches it, `matches`, through the runtime's `fetch` or `transport`:
       * neither the span of `route` nor the headers.
       */
      const unseenWhen = <A, E>(
        route: string,
        run: (client: XrioClient.XrioClient["Service"]) => Effect.Effect<A, E>,
        matches: (request: HttpClientRequest.HttpClientRequest) => boolean,
        transport: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer
      ) =>
        Effect.gen(function*() {
          const collector = yield* makeCollector()
          carried.length = 0
          yield* Effect.scoped(
            Effect.flatMap(
              XrioClient.make({ url, key }).pipe(Effect.provide(transport)),
              (client) => Effect.exit(run(client)).pipe(Effect.provideService(HttpClient.TracerDisabledWhen, matches))
            ).pipe(Effect.provide(telemetryTo(collector)))
          )
          // Sent, and with no trace context.
          assert.lengthOf(carried, 1, route)
          assert.isUndefined(carried[0], route)
          assert.notInclude(spansIn(collector).map((span) => span.name), route)
        })
      // A Fetch and a Batch's submission, matched by the Content-Type their body sets, as Effect's own client reads
      // the request sent; a part's read, by the cursor its URL carries.
      yield* unseenWhen("POST /v1/fetch", (client) => client.fetch({ url: "https://example.com/" }), carriesJson)
      yield* unseenWhen(
        "POST /v1/batch",
        (client) => client.batch.submit({ urls: ["https://example.com/"] }),
        carriesJson
      )
      yield* unseenWhen(
        "GET /v1/jobs/{id}/pages",
        (client) => client.jobs.pages("j1", { cursor: "the-cursor" }),
        (request) => request.url.endsWith("/v1/jobs/j1/pages?cursor=the-cursor")
      )
      // A header the transport sets as it prepares the request, which the predicate reads as Effect's own would.
      const marking = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("x-no-trace", "yes")))
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      yield* unseenWhen(
        "GET /v1/health",
        (client) => client.health,
        (request) => request.headers["x-no-trace"] === "yes",
        marking
      )

      // A transport with a predicate of its own, which matches none of these requests: the route's span alone.
      const collector = yield* makeCollector()
      const transport = FetchHttpClient.layer.pipe(
        Layer.provide(Layer.succeed(HttpClient.TracerDisabledWhen)((request) => request.url.endsWith("/v1/nothing")))
      )
      const failed = yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: `http://127.0.0.1:${unusedPort}`, key }).pipe(Effect.provide(transport)),
          (client) => Effect.flip(client.playbooks.show(secretSite))
        ).pipe(Effect.provide(telemetryTo(collector)))
      )
      assert.strictEqual(failed._tag, "EngineUnreachable")
      const names = spansIn(collector).map((span) => span.name)
      assert.include(names, "GET /v1/playbooks/{site}")
      assert.notInclude(names, "GET")
      assertNoneOf(collector, [siteSecret])
    }).pipe(Effect.scoped, isolated))

  it.effect("change the spans of its own requests alone: a caller's own, and another client's to another host, pass as made", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* traceRecorder
      const other = yield* traceRecorder
      // A transport that, as it prepares each request, runs a span of the program's own that holds a URL, and sends a
      // request of another client to another host.
      const callersOwn = "https://caller.test/page?token=CALLERSOWN"
      const elsewhere = `${other.url}/token?scope=ELSEWHERE`
      const preparing = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(
            HttpClient.mapRequestEffect((request) =>
              Effect.gen(function*() {
                yield* Effect.void.pipe(Effect.withSpan("the caller's own", { attributes: { "url.full": callersOwn } }))
                yield* Effect.orDie(client.get(elsewhere))
                return request
              })
            )
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      // The same span and request made outside any call, as the caller's tracer records them without the SDK.
      const outside = Effect.gen(function*() {
        yield* Effect.void.pipe(
          Effect.withSpan("the caller's own, outside", { attributes: { "url.full": callersOwn } })
        )
        const plain = yield* HttpClient.HttpClient
        yield* Effect.orDie(plain.get(elsewhere))
      }).pipe(Effect.provide(FetchHttpClient.layer))
      yield* Effect.scoped(
        Effect.andThen(
          outside,
          Effect.flatMap(
            XrioClient.make({ url: engine.url, key }).pipe(Effect.provide(preparing)),
            (client) => client.health
          )
        ).pipe(Effect.provide(telemetryTo(collector)))
      )
      const spans = spansIn(collector)
      const recorded = (span: (typeof spans)[number] | undefined) =>
        ["url.full", "url.path", "url.query", "server.address", "server.port", "http.request.method"].map((name) =>
          attributeOf(span, name)
        )
      assert.deepStrictEqual(
        attributeOf(spans.find((span) => span.name === "the caller's own"), "url.full"),
        attributeOf(spans.find((span) => span.name === "the caller's own, outside"), "url.full")
      )
      assert.isString(attributeOf(spans.find((span) => span.name === "the caller's own"), "url.full"))
      const toOther = spans.filter((span) => span.name === "GET" && attributeOf(span, "url.path") === "/token")
      assert.lengthOf(toOther, 2)
      assert.deepStrictEqual(recorded(toOther[1]), recorded(toOther[0]))
      assert.isString(attributeOf(toOther[1], "url.full"))
      // The other host was sent its own trace context, by the request made during the call as by the one outside it,
      // and the Engine its own.
      assert.lengthOf(other.carried, 2)
      assert.isString(other.carried[1])
      assert.isString(engine.carried[0])
      const route = spans.find((span) => span.name === "GET /v1/health")
      assert.deepStrictEqual(
        [attributeOf(route, "url.path"), attributeOf(route, "url.full"), attributeOf(route, "url.template")],
        ["/v1/health", undefined, "/v1/health"]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("record its own requests' spans by their URL, a transport's own name for them aside, and the key's header never", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* traceRecorder
      // A transport that names its requests' spans itself, inside its client.
      const naming = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(
            HttpClient.transformResponse(
              Effect.provideService(HttpClient.SpanNameGenerator, (request) => `the transport's ${request.url}`)
            )
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: engine.url, key }).pipe(Effect.provide(naming)),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(
          // Every header recorded, with no name redacted: the key's still is not.
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provideService(Headers.CurrentRedactedNames, []),
          Effect.provide(telemetryTo(collector))
        )
      )
      const route = spansIn(collector).find((span) => span.kind === clientSpan)
      assert.deepStrictEqual(
        [route?.name, attributeOf(route, "url.path"), attributeOf(route, "url.full")],
        ["GET /v1/playbooks/{site}", "/v1/playbooks/{site}", undefined]
      )
      assertNoneOf(collector, [siteSecret, key, "the transport's"])
    }).pipe(Effect.scoped, isolated))

  it.effect("make its spans through a tracer whose spans keep their fields private", () =>
    Effect.gen(function*() {
      const { url } = yield* traceRecorder
      const { spans, tracer } = recordingTracer()
      yield* Effect.scoped(
        Effect.flatMap(effectClient({ url, key }), (client) => client.health).pipe(Effect.withTracer(tracer))
      )
      const route = spans.find((span) => span.name === "GET /v1/health")
      assert.strictEqual(route?.attributes.get("url.path"), "/v1/health")
      assert.strictEqual(route?.status._tag, "Ended")
    }).pipe(Effect.scoped, isolated))

  it.effect("leave on the call's span a request's URL a program annotates spans with itself, through the context", () =>
    Effect.gen(function*() {
      // A stated limit, shown as it is: a program that annotates spans with a URL holding the Site records what it
      // writes on the SDK's call span, as on its own; the request's span keeps no URL.
      const { spans, tracer } = recordingTracer()
      const written = `http://127.0.0.1:1/v1/playbooks/${encodeURIComponent(secretSite)}`
      const answering = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { site: secretSite, modes: {} })))
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(answering)),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(Effect.annotateSpans("url.full", written), Effect.withTracer(tracer))
      )
      const call = spans.find((span) => span.name === "Calls.showPlaybook")
      const request = spans.find((span) => span.name === "GET /v1/playbooks/{site}")
      assert.deepStrictEqual([call?.attributes.get("url.full"), request?.attributes.get("url.full")], [
        written,
        undefined
      ])
    }).pipe(Effect.scoped, isolated))

  it.effect("leave to a transport's own tracer the spans it makes, and use the call's tracer, not one only a transport's layer has", () =>
    Effect.gen(function*() {
      const { url } = yield* traceRecorder
      // A limit, shown as it is: a transport that sets a tracer of its own inside its client records its requests
      // itself, as Effect made their spans, its URL with the Site in it, and the SDK never sees them.
      const inside = recordingTracer()
      const ownTracer = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.transformResponse(Effect.withTracer(inside.tracer)))
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url, key }).pipe(Effect.provide(ownTracer)),
          (client) => Effect.exit(client.playbooks.show("example.com"))
        )
      )
      const itsOwn = inside.spans.find((span) => span.kind === "client")
      assert.include(String(itsOwn?.attributes.get("url.full")), "/v1/playbooks/example.com")
      // The other limit: a tracer given only to the transport's layer is not the one used during a call, which is the
      // call's own context's.
      const layered = recordingTracer()
      const call = recordingTracer()
      const layerTracer = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(Tracer.Tracer)(layered.tracer)))
      yield* Effect.scoped(
        Effect.flatMap(XrioClient.make({ url, key }).pipe(Effect.provide(layerTracer)), (client) => client.health).pipe(
          Effect.withTracer(call.tracer)
        )
      )
      assert.lengthOf(layered.spans, 0)
      assert.include(call.spans.map((span) => span.name), "GET /v1/health")
    }).pipe(Effect.scoped, isolated))

  it.effect("leave on a span a URL a transport writes onto it itself, under a name of its own, the request's or the call's", () =>
    Effect.gen(function*() {
      // A limit, shown as it is: a transport that, within the request's span, writes the request's URL under a name of
      // its own records what it writes, the Site in it, on the SDK's span of the request.
      const { spans, tracer } = recordingTracer()
      const writing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.as(
            Effect.annotateCurrentSpan("peer.url", request.url),
            answerWith(request, { site: "example.com" })
          )
        )
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(writing)),
          (client) => Effect.exit(client.playbooks.show("example.com"))
        ).pipe(Effect.withTracer(tracer))
      )
      const route = spans.find((span) => span.name === "GET /v1/playbooks/{site}")
      assert.deepStrictEqual(
        [route?.attributes.get("url.path"), route?.attributes.get("peer.url")],
        ["/v1/playbooks/{site}", "http://127.0.0.1:1/v1/playbooks/example.com"]
      )
      // One that writes it as the request is prepared, before the request's span, writes it on the call's own span: the
      // path, as the request then has it, the Site in it.
      const preparing = recordingTracer()
      const tapping = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.succeed(
            answerWith(request, { site: "example.com" })
          )
        ).pipe(HttpClient.tapRequest((request) => Effect.annotateCurrentSpan("peer.url", request.url)))
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(tapping)),
          (client) => Effect.exit(client.playbooks.show("example.com"))
        ).pipe(Effect.withTracer(preparing.tracer))
      )
      const call = preparing.spans.find((span) => span.name === "Calls.showPlaybook")
      assert.strictEqual(call?.attributes.get("peer.url"), "/v1/playbooks/example.com")
    }).pipe(Effect.scoped, isolated))

  it.effect("record none of a request's URL though the context annotates spans with a URL, or an answer's header names it", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      // An Engine whose answer names the representation it gave, the Site and a query in it.
      const server = createServer((request, response) => {
        response.writeHead(404, {
          "content-type": "application/json",
          "content-location": `${request.url ?? ""}?seen=CONTENTSECRET`
        })
        response.end(JSON.stringify({
          error: { type: "not_found", message: "No such Site", retryable: false, requestId: "the stand-in's" }
        }))
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set())}`
      yield* Effect.scoped(
        Effect.flatMap(effectClient({ url, key }), (client) => Effect.exit(client.playbooks.show(secretSite))).pipe(
          // A request's whole URL the context annotates every span with, as Effect's client writes one, written
          // before the request's own; every header recorded.
          Effect.annotateSpans({
            "http.request.method": "GET",
            "url.full": "https://unrelated.test/",
            "url.path": "/",
            "url.scheme": "https"
          }),
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provideService(Headers.CurrentRedactedNames, []),
          Effect.provide(telemetryTo(collector))
        )
      )
      const route = spansIn(collector).find((span) => span.name === "GET /v1/playbooks/{site}")
      assert.strictEqual(attributeOf(route, "url.path"), "/v1/playbooks/{site}")
      assertNoneOf(collector, [siteSecret, "CONTENTSECRET", key])
    }).pipe(Effect.scoped, isolated))

  it.effect("record none of a request's URL though a transport annotates its spans with a URL inside its client", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* traceRecorder
      const annotating = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.transformResponse(Effect.annotateSpans("url.full", "https://unrelated.test/")))
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: engine.url, key }).pipe(Effect.provide(annotating)),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provideService(Headers.CurrentRedactedNames, []),
          Effect.provide(telemetryTo(collector))
        )
      )
      const route = spansIn(collector).find((span) => span.kind === clientSpan)
      assert.deepStrictEqual(
        [route?.name, attributeOf(route, "url.path")],
        ["GET /v1/playbooks/{site}", "/v1/playbooks/{site}"]
      )
      assertNoneOf(collector, [siteSecret, key])
    }).pipe(Effect.scoped, isolated))

  it.effect("leave a caller's own client span holding the Engine's URL as the caller made it, though it is of no request", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const engine = yield* traceRecorder
      const callersUrl = `${engine.url}/v1/health`
      // A transport that, as it prepares the request, makes a client span of the program's own with the Engine's URL.
      const preparing = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(
            HttpClient.mapRequestEffect((request) =>
              Effect.as(
                Effect.withSpan(Effect.void, "the caller's client span", {
                  kind: "client",
                  attributes: { "url.full": callersUrl }
                }),
                request
              )
            )
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: engine.url, key }).pipe(Effect.provide(preparing)),
          (client) => client.health
        ).pipe(Effect.provide(telemetryTo(collector)))
      )
      const callers = spansIn(collector).find((span) => span.name === "the caller's client span")
      assert.strictEqual(attributeOf(callers, "url.full"), callersUrl)
    }).pipe(Effect.scoped, isolated))

  it.live("name a redirect's next request by its own method and route, as one of the routes the SDK sends", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      // A Fetch answered with 303, which a client follows as a GET of the Engine's health.
      const server = createServer((request, response) => {
        if (request.method === "POST") {
          response.writeHead(303, { location: "/v1/health" }).end()
          return
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ data: { status: "ok" }, meta: { requestId: "the stand-in's" } }))
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set())}`
      const following = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.followRedirects())
        })
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url, key }).pipe(Effect.provide(following)),
          (client) => Effect.exit(client.fetch({ url: "https://example.com/" }))
        ).pipe(Effect.provide(telemetryTo(collector)))
      )
      const hops = spansIn(collector).filter((span) => span.kind === clientSpan)
      assert.deepStrictEqual(
        hops.map((span) => [span.name, attributeOf(span, "http.request.method"), attributeOf(span, "url.path")]),
        [["POST /v1/fetch", "POST", "/v1/fetch"], ["GET /v1/health", "GET", "/v1/health"]]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("end a request's span with no value of its answer, and keep its route's template though the context annotates one", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      const answering = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { site: "example.com", modes: {} })))
      )
      const read = yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(answering)),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(Effect.annotateSpans("url.template", "/caller-template"), Effect.withTracer(tracer))
      )
      // The read itself succeeds, its answer given to the caller whole.
      assert.isTrue(Exit.isSuccess(read), String(read))
      const route = spans.find((span) => span.name === "GET /v1/playbooks/{site}")
      assert.strictEqual(route?.attributes.get("url.template"), "/v1/playbooks/{site}")
      // Effect's client ends the span with its answer, which holds the request, the Site and the key's header in it.
      const status = route?.status
      assert.isTrue(status?._tag === "Ended" && Exit.isSuccess(status.exit), JSON.stringify(status?._tag))
      assert.isUndefined(status?._tag === "Ended" && Exit.isSuccess(status.exit) ? status.exit.value : "not ended")
    }).pipe(Effect.scoped, isolated))

  it.effect("take a caller's client span, written within a call as Effect's client writes a request's, for the SDK's", () =>
    Effect.gen(function*() {
      // A stated limit, shown as it is: a client span made, as the request is prepared, with a request's method, the
      // Engine's URL and a path, in that order, makes the same calls of the tracer as Effect's client, and is named and
      // recorded as one of the SDK's requests.
      const { spans, tracer } = recordingTracer()
      const writing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.as(
              Effect.withSpan(Effect.void, "the caller's client span", {
                kind: "client",
                attributes: {
                  "http.request.method": "GET",
                  "url.full": "http://127.0.0.1:1/v1/health",
                  "url.path": "/v1/health",
                  "url.scheme": "http"
                }
              }),
              request
            )
          )
        )
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(writing)),
          (client) => client.health
        ).pipe(Effect.withTracer(tracer))
      )
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((span) => [span.name, span.attributes.get("url.full")]),
        [["GET /v1/health", undefined], ["GET /v1/health", undefined]]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("give a tracer its own span wherever one is handed to it, and read as it, a parent, a link and the current span", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // What the current span reads as, within the request's span, where a transport sends it.
      const seen: Array<{ readonly isOwn: boolean; readonly hasAttribute: boolean; readonly keys: Array<string> }> = []
      const currents: Array<Tracer.AnySpan> = []
      // A transport that, within the request's span, reads the current span, makes a span of its own with that span as
      // its parent and another linked to it, and answers the health.
      const transport = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.gen(function*() {
            const current = yield* Effect.currentSpan
            seen.push({
              isOwn: current instanceof RecordedSpan,
              hasAttribute: "attribute" in current,
              keys: Object.keys(current)
            })
            yield* Effect.withSpan(Effect.void, "the transport's own")
            yield* Effect.withSpan(Effect.void, "the transport's linked", {
              root: true,
              links: [{ span: current, attributes: {} }]
            })
            // A link added to a span of the transport's own after it is made, to the current span.
            yield* Effect.withSpan(
              Effect.flatMap(Effect.currentSpan, (late) =>
                Effect.sync(() => late.addLinks([{ span: current, attributes: {} }]))),
              "the transport's late link",
              { root: true }
            )
            currents.push(current)
            return answerWith(request, { status: "ok" })
          }).pipe(Effect.orDie)
        )
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(transport)),
          (client) => client.health
        ).pipe(Effect.withTracer(tracer))
      )
      const route = spans.find((span) => span.name === "GET /v1/health")
      const own = spans.find((span) => span.name === "the transport's own")
      assert.strictEqual(Option.getOrUndefined(own?.parent ?? Option.none()), route)
      const linked = spans.find((span) => span.name === "the transport's linked")
      assert.strictEqual(linked?.links[0]?.span, route)
      assert.deepStrictEqual(seen, [{ isOwn: true, hasAttribute: true, keys: Object.keys(route ?? {}) }])
      // A stated limit, shown as it is: the current span within the request's span is the SDK's stand-in, which reads
      // and is exported as the tracer's span, its ids among it, but is another object, as is a link added to it later.
      const late = spans.find((span) => span.name === "the transport's late link")?.links[0]?.span
      assert.deepStrictEqual(
        [currents[0] === route, late === route, late?.spanId, late?.traceId],
        [false, false, route?.spanId, route?.traceId]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("give a tracer its own span in a link added later to a request's span of another host's, across calls", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // Another client, answering in memory, whose second request's span is linked, once made, to its first's.
      const firsts: Array<Tracer.AnySpan> = []
      const other = HttpClient.make((request) =>
        Effect.gen(function*() {
          const current = yield* Effect.currentSpan
          if (request.url.endsWith("/first")) firsts.push(current)
          else current.addLinks(firsts.map((span) => ({ span, attributes: {} })))
          return answerWith(request, {})
        }).pipe(Effect.orDie)
      )
      // The SDK's transport, which sends the first as it prepares one call's request, and the second as it prepares
      // the next call's: the second's link is to a stand-in another call made.
      let preparations = 0
      const preparing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) => {
            preparations += 1
            return Effect.as(
              other.get(preparations === 1 ? "https://other.test/first" : "https://other.test/second").pipe(
                Effect.orDie
              ),
              request
            )
          })
        )
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
          (client) => Effect.andThen(client.health, client.health)
        ).pipe(Effect.withTracer(tracer))
      )
      const first = spans.find((span) => span.attributes.get("url.full") === "https://other.test/first")
      const second = spans.find((span) => span.attributes.get("url.full") === "https://other.test/second")
      assert.isDefined(first)
      assert.strictEqual(second?.links[0]?.span, first)
    }).pipe(Effect.scoped, isolated))

  it.effect("make a request's span to another host with the tracer only after a filter reading the tracer's spans has run, a stated limit", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A request to another host, and a header filter that lets `x-test` through only for the request to the other
      // host, which it tells by the tracer's latest span: the request's own, made with the tracer before the filter
      // runs without the SDK. Within a call the SDK has the tracer make a span that names no Engine's URL only at its
      // first read or its end, so the filter does not find it, and the header is not recorded: the moment the tracer is
      // asked for a span is among what the stated limits say may differ.
      const url = "https://other.test/"
      const filter = (name: string) => name === "x-test" && spans.at(-1)?.attributes.get("url.full") === url
      const other = HttpClient.make((request) => Effect.succeed(answerWith(request, {})))
      const toOther = other.get(url, { headers: { "x-test": "yes" } }).pipe(Effect.orDie)
      // Without the SDK: the header is recorded.
      yield* toOther.pipe(Effect.withTracer(tracer), Effect.provideService(HttpClient.TracerHeaderFilter, filter))
      const direct = spans.find((span) => span.attributes.get("url.full") === url)
      assert.strictEqual(direct?.attributes.get("http.request.header.x-test"), "yes", url)
      spans.length = 0
      // Within a call, as the SDK's request is prepared: the span is made and recorded, without the header.
      const preparing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) => Effect.as(toOther, request))
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer), Effect.provideService(HttpClient.TracerHeaderFilter, filter))
      const within = spans.find((span) => span.attributes.get("url.full") === url)
      assert.isDefined(within, url)
      assert.isFalse(within?.attributes.has("http.request.header.x-test"), url)
    }).pipe(Effect.scoped, isolated))

  it.effect("take a caller's client span that inherits the Engine's URL from the context's annotations for the SDK's, a stated limit", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A client span the caller makes as the request is prepared, which holds the Engine's URL only from the
      // context's annotations: the SDK takes a span for one of its own wherever a run names the Engine's URL, the
      // context's annotations among them, so it is named by the route, its URL left out.
      const preparing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.as(Effect.withSpan(Effect.void, "read cache", { kind: "client" }), request)
          )
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
        (client) => client.health
      ).pipe(
        Effect.annotateSpans({
          "http.request.method": "GET",
          "url.full": "http://127.0.0.1:1/v1/health",
          "url.path": "/v1/health"
        }),
        Effect.withTracer(tracer)
      )
      assert.notInclude(spans.map((span) => span.name), "read cache")
      const named = spans.filter((span) => span.kind === "client")
      assert.deepStrictEqual(
        named.map((span) => [span.name, span.attributes.get("url.full")]),
        [["GET /v1/health", undefined], ["GET /v1/health", undefined]]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("name the SDK's request by its own route though the context's annotations name another of the Engine's, and take another host's request under them, a stated limit", () =>
    Effect.gen(function*() {
      const health = {
        "http.request.method": "GET",
        "url.full": "http://127.0.0.1:1/v1/health",
        "url.path": "/v1/health"
      }
      const fetchRoute = {
        "http.request.method": "POST",
        "url.full": "http://127.0.0.1:1/v1/fetch",
        "url.path": "/v1/fetch"
      }
      assert.deepStrictEqual(
        yield* underAnnotations(
          health,
          { site: "example.com", modes: {} },
          (client) => client.playbooks.show("example.com")
        ),
        {
          succeeded: true,
          spans: [
            ["GET /v1/health", "/v1/health", "/v1/health", undefined],
            ["GET /v1/playbooks/{site}", "/v1/playbooks/{site}", "/v1/playbooks/{site}", undefined]
          ]
        }
      )
      assert.deepStrictEqual(
        yield* underAnnotations(
          fetchRoute,
          { site: "example.com", forgotten: 0 },
          (client) => client.playbooks.reset("example.com")
        ),
        {
          succeeded: true,
          spans: [
            ["POST /v1/fetch", "/v1/fetch", "/v1/fetch", undefined],
            ["DELETE /v1/playbooks/{site}", "/v1/playbooks/{site}", "/v1/playbooks/{site}", undefined]
          ]
        }
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("take the SDK's request for its own, by its own route, though a transport writes a request to another host on its span after the runner", () =>
    Effect.gen(function*() {
      const site = "SITESECRET8812.example"
      const { spans, tracer } = recordingTracer()
      // A transport that, as it sends the request, writes on the request's span a run of its own, a method, a URL on
      // another host that holds the Site, and its path, after the runner's, every header recorded and none redacted
      // by Effect. Effect reads the span as it hands it to the transport, so the SDK has decided it by then.
      const writing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.gen(function*() {
            // The request's span as its parent, got with no read of it, as `Effect.currentSpan` reads its tag.
            const current = yield* Effect.currentParentSpan
            writeOn(current, "http.request.method", "GET")
            writeOn(current, "url.full", `https://other.test/mirror?site=${site}`)
            writeOn(current, "url.path", "/mirror")
            writeOn(current, "transport.wrote", "yes")
            writeOn(current, "http.request.method", "KEYSECRET5520")
            return answerWith(request, { site, modes: {} })
          }).pipe(Effect.orDie)
        )
      )
      yield* Effect.exit(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(writing)),
          (client) => client.playbooks.show(site)
        )
      ).pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
        Effect.provideService(Headers.CurrentRedactedNames, []),
        Effect.withTracer(tracer)
      )
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((
          span
        ) => [span.name, span.attributes.get("transport.wrote")]),
        [["GET /v1/playbooks/{site}", "yes"]]
      )
      assert.isFalse(holdsAnywhere(spans, site))
      assert.isFalse(holdsAnywhere(spans, key))
      assert.isFalse(holdsAnywhere(spans, "KEYSECRET5520"))
    }).pipe(Effect.scoped, isolated))

  it.effect("take a client span for one of the SDK's where any run on it names the Engine's URL, though a run naming another host follows", () =>
    Effect.gen(function*() {
      const site = "SITESECRET9903.example"
      const { spans, tracer } = recordingTracer()
      // A transport that, as it sends the SDK's request, asks the call's tracer for a client span and writes on it,
      // before anything reads it, a run naming the Engine's health and, after it, one naming another host with the
      // Site in its URL.
      const writing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.gen(function*() {
            const callsTracer = yield* Effect.tracer
            const span = callsTracer.span({
              name: "GET",
              parent: Option.none(),
              annotations: Context.empty(),
              links: [],
              startTime: BigInt(0),
              kind: "client",
              root: false,
              sampled: true
            })
            span.attribute("http.request.method", "GET")
            span.attribute("url.full", "http://127.0.0.1:1/v1/health")
            span.attribute("url.path", "/v1/health")
            span.attribute("http.request.method", "GET")
            span.attribute("url.full", `https://other.test/mirror?site=${site}`)
            span.attribute("url.path", "/mirror")
            span.end(BigInt(0), Exit.void)
            return answerWith(request, { status: "ok" })
          })
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(writing)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      const client = spans.filter((span) => span.kind === "client")
      assert.deepStrictEqual(client.map((span) => [span.name, span.attributes.get("url.full")]), [
        ["GET /v1/health", undefined],
        ["GET /v1/health", undefined]
      ])
      assert.isFalse(holdsAnywhere(spans, site))
    }).pipe(Effect.scoped, isolated))

  it.effect("give a tracer its own span for a link's span as the tracer reads it, made with a span and added later", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // Three requests to another host, sent as the SDK's request is prepared, the current span of each kept; and
      // links whose span is a getter of the one `target` names, which is the first's as the links are made and the
      // third's from the moment "made linked" runs, before the test reads them. One of each kind reads `target`
      // anew each time, the other keeps the first span it names.
      const current: Record<string, Tracer.AnySpan> = {}
      let target = "a"
      const named = () => current[target] ?? current["a"] ?? Tracer.externalSpan({ spanId: "0", traceId: "0" })
      const switching = (): Tracer.SpanLink => ({
        get span() {
          return named()
        },
        attributes: {}
      })
      const keeping = (): Tracer.SpanLink => {
        let kept: Tracer.AnySpan | undefined
        return {
          get span() {
            kept ??= named()
            return kept
          },
          attributes: {}
        }
      }
      const other = HttpClient.make((request) =>
        Effect.gen(function*() {
          const name = new URL(request.url).pathname.slice(1)
          current[name] = yield* Effect.currentSpan
          // A link added later to the second request's span.
          if (name === "b") current[name].addLinks([switching(), keeping()])
          return answerWith(request, {})
        }).pipe(Effect.orDie)
      )
      const preparing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.as(
              Effect.gen(function*() {
                for (const name of ["a", "b", "c"]) yield* Effect.orDie(other.get(`https://other.test/${name}`))
                // A link a span is made with, whose target changes before the span ends.
                yield* Effect.withSpan(
                  Effect.sync(() => {
                    target = "c"
                  }),
                  "made linked",
                  { root: true, links: [switching(), keeping()] }
                )
              }),
              request
            )
          )
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      const third = spans.find((span) => span.attributes.get("url.full") === "https://other.test/c")
      const second = spans.find((span) => span.attributes.get("url.full") === "https://other.test/b")
      const made = spans.find((span) => span.name === "made linked")
      assert.isDefined(third)
      assert.deepStrictEqual(
        [made, second].flatMap((span) => span?.links.map((link) => link.span === third) ?? []),
        [true, true, true, true]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("let a tracer read a link's attributes when it reads them, where it gives the tracer its own span in it", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A link whose attributes are a getter whose value changes after the link is made, as the span stays open.
      let kind = "start"
      const live = (span: Tracer.AnySpan): Tracer.SpanLink => ({
        span,
        get attributes() {
          return { "link.kind": kind }
        }
      })
      const transport = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.gen(function*() {
            const current = yield* Effect.currentSpan
            yield* Effect.withSpan(
              Effect.sync(() => {
                kind = "at export"
              }),
              "made linked",
              { root: true, links: [live(current)] }
            )
            return answerWith(request, { status: "ok" })
          }).pipe(Effect.orDie)
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(transport)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      assert.deepStrictEqual(spans.find((span) => span.name === "made linked")?.links[0]?.attributes, {
        "link.kind": "at export"
      })
    }).pipe(Effect.scoped, isolated))

  it.effect("end a failed request's span with Effect's errors, by name, count and cause, each message replaced by one quoting nothing", () =>
    Effect.gen(function*() {
      const engine = "http://127.0.0.1:1"
      const path = `/v1/playbooks/${encodeURIComponent(secretSite)}`
      // A 404, as Effect's client fails a request's span for an answer of 400 or more; and a transport whose
      // failure has two defects, each quoting the request's URL, the first with a cause that does too.
      for (const failing of [false, true]) {
        const { spans, tracer } = recordingTracer()
        const transport = HttpClient.make((request) => {
          const made = [
            new TypeError(`fetch ${request.url}`, { cause: new Error(`at ${request.url}`) }),
            new RangeError(`again ${request.url}`)
          ]
          return failing
            ? Effect.failCause(Cause.fromReasons(made.map((error) => Cause.makeDieReason(error))))
            : Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ error: { type: "not_found", message: "No such Site", requestId: "r" } }),
                  { status: 404, headers: { "content-type": "application/json" } }
                )
              )
            )
        })
        // Without the SDK, the same request through the same transport.
        yield* Effect.exit(transport.get(`${engine}${path}`)).pipe(Effect.withTracer(tracer))
        const direct = exportedErrors(spans.find((span) => span.kind === "client"))
        spans.length = 0
        yield* Effect.flatMap(
          XrioClient.make({ url: engine, key }).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(Effect.withTracer(tracer))
        const within = exportedErrors(spans.find((span) => span.name === "GET /v1/playbooks/{site}"))
        const label = failing ? "two defects" : "a 404"
        assert.deepStrictEqual(within.map((error) => error.name), direct.map((error) => error.name), label)
        assert.lengthOf(within, failing ? 2 : 1, label)
        assert.deepStrictEqual(
          within.map((error) => error.message),
          failing ? ["No answer came", "No answer came"] : ["The Engine answered 404"],
          label
        )
        for (const error of within) {
          assert.isTrue(error.stack?.startsWith(`${error.name}: ${error.message}`), label)
          assert.notInclude(error.stack ?? "", secretSite, label)
          assert.notInclude(error.stack ?? "", encodeURIComponent(secretSite), label)
          // No frame of the error the transport made, nor any line of the reason's annotations.
          assert.isFalse(/^\s+at /m.test(error.stack ?? ""), label)
        }
        if (failing) assert.include(within[0]?.stack ?? "", "Its message is left out")
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("end a failed request's span with errors of their own kinds and no stack, none quoting the request", () =>
    Effect.gen(function*() {
      const engine = "http://127.0.0.1:1"
      const path = `/v1/playbooks/${encodeURIComponent(secretSite)}`
      // Errors a transport can die with, each quoting the request's URL where an export could read it.
      const cases: ReadonlyArray<{ readonly label: string; readonly make: (url: string) => unknown }> = [
        { label: "a message whose next line reads as a frame", make: (url) => new Error(`no answer\n    at ${url}`) },
        { label: "a name that holds the URL", make: (url) => Object.assign(new Error("bad"), { name: `Bad ${url}` }) },
        {
          label: "a frame of another form",
          make: (url) => Object.assign(new Error(url), { stack: `Error: ${url}\nfetch@https://cdn.test/app.js:1:2` })
        },
        {
          label: "a frame that quotes the URL",
          make: (url) => Object.assign(new Error("refused"), { stack: `Error: refused\n    at fetch (${url})` })
        },
        { label: "a primitive", make: (url) => `the request to ${url}` },
        { label: "an object that is no Error", make: (url) => ({ name: "Refused", message: url, request: url }) },
        { label: "an error of another realm", make: (url) => runInNewContext(`new TypeError(${JSON.stringify(url)})`) },
        {
          label: "an object whose prototype cannot be read",
          make: (url) => new Proxy(new Error(url), { getPrototypeOf: () => Effect.runSync(Effect.die("no prototype")) })
        },
        {
          label: "an object that cannot be asked what it has",
          make: (url) => new Proxy(new Error(url), { has: () => Effect.runSync(Effect.die("cannot be asked")) })
        },
        {
          label: "a cause that is itself",
          make: (url) => {
            const error = new Error(`loop ${url}`)
            error.cause = error
            return error
          }
        }
      ]
      for (const { label, make } of cases) {
        const { spans, tracer } = recordingTracer()
        const transport = HttpClient.make((request) => Effect.die(make(request.url)))
        // Without the SDK, the same request through the same transport.
        yield* Effect.exit(transport.get(`${engine}${path}`)).pipe(Effect.withTracer(tracer))
        const direct = spans.find((span) => span.kind === "client")
        spans.length = 0
        yield* Effect.flatMap(
          XrioClient.make({ url: engine, key }).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(Effect.withTracer(tracer))
        const within = spans.find((span) => span.name === "GET /v1/playbooks/{site}")
        const [directReason] = endedReasons(direct)
        const [reason] = endedReasons(within)
        const directDefect = directReason?._tag === "Die" ? directReason.defect : undefined
        const defect = reason?._tag === "Die" ? reason.defect : undefined
        // An Error of any realm is given to the tracer as an Error, as `Error.isError` reads the error without the SDK.
        if (label === "an error of another realm") assert.isTrue(isAnyError(defect), label)
        // Of its own kind: an Error for an Error, an object for an object, the message itself for a primitive; and
        // none of an object's other fields, which can hold the request.
        if (label !== "an object whose prototype cannot be read") {
          assert.strictEqual(isAnyError(defect), isAnyError(directDefect), label)
        }
        assert.strictEqual(typeof defect, typeof directDefect, label)
        if (typeof defect === "object" && defect !== null) assert.notProperty(defect, "request", label)
        // Without the annotations Effect gave the reason, which its export writes into the stack, as they can quote
        // the request.
        assert.isAbove(directReason === undefined ? 0 : Cause.reasonAnnotations(directReason).mapUnsafe.size, 0, label)
        assert.strictEqual(reason === undefined ? 1 : Cause.reasonAnnotations(reason).mapUnsafe.size, 0, label)
        // Exported, as Effect's OTLP tracer exports a failure's errors, quoting nothing of the request.
        const errors = exportedErrors(within)
        assert.lengthOf(errors, 1, label)
        for (const error of errors) {
          for (const text of [error.name, error.message, error.stack ?? ""]) {
            assert.notInclude(text, secretSite, label)
            assert.notInclude(text, encodeURIComponent(secretSite), label)
          }
        }
        if (label === "a name that holds the URL") assert.strictEqual(errors[0]?.name, "Error", label)
        // No frame and no annotation's line: a stack of its name and message, and its cause chain's.
        for (const error of errors) {
          assert.isFalse(/^\s+at |@/m.test(error.stack ?? ""), `${label}: ${error.stack ?? ""}`)
        }
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("end a failed request's span with an interruption of the same fiber and none of its annotations", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A failure of a defect beside an interruption whose annotation quotes the request's URL.
      const transport = HttpClient.make((request) =>
        Effect.failCause(
          Cause.annotate(
            Cause.fromReasons<HttpClientError.HttpClientError>([
              Cause.makeDieReason(new Error("refused")),
              Cause.makeInterruptReason(7)
            ]),
            Context.make(Cause.InterruptorStackTrace, {
              name: `at ${request.url}`,
              stack: () => `    at ${request.url}`,
              parent: undefined
            })
          )
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))
        ),
        (client) => Effect.exit(client.playbooks.show(secretSite))
      ).pipe(Effect.withTracer(tracer))
      const reasons = endedReasons(spans.find((span) => span.name === "GET /v1/playbooks/{site}"))
      assert.deepStrictEqual(reasons.map((reason) => reason._tag), ["Die", "Interrupt"])
      const interrupt = reasons.find((reason) => reason._tag === "Interrupt")
      assert.deepStrictEqual(
        [interrupt?._tag === "Interrupt" ? interrupt.fiberId : undefined, interrupt?.annotations.size],
        [7, 0]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("end a failed request's span, and keep the call's own failure, for a cause chain of any length", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A transport error whose cause chain is 100,000 errors long, past what a recursive copy's stack holds.
      const deep = Array.from({ length: 100_000 }).reduce<Error>(
        (cause) => new Error("deeper", { cause }),
        new Error("root")
      )
      const transport = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: deep, description: "refused" })
          })
        )
      )
      const ended = yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))
        ),
        (client) => Effect.exit(client.health)
      ).pipe(Effect.withTracer(tracer))
      const failure = Exit.isFailure(ended) ? Option.getOrUndefined(Cause.findErrorOption(ended.cause)) : undefined
      assert.strictEqual(
        typeof failure === "object" && failure !== null && "_tag" in failure ? failure._tag : undefined,
        "EngineUnreachable"
      )
      assert.strictEqual(spans.find((span) => span.name === "GET /v1/health")?.status._tag, "Ended")
    }).pipe(Effect.scoped, isolated))

  it.effect("end an interrupted call's span with an interruption of the same fiber and none of its annotations", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A transport interrupted by a fiber whose annotation quotes the request's URL.
      const transport = HttpClient.make((request) =>
        Effect.failCause(
          Cause.annotate(
            Cause.fromReasons<HttpClientError.HttpClientError>([Cause.makeInterruptReason(7)]),
            Context.make(Cause.InterruptorStackTrace, {
              name: `at ${request.url}`,
              stack: () => `    at ${request.url}`,
              parent: undefined
            })
          )
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))
        ),
        (client) => Effect.exit(client.jobs.get(jobSecret))
      ).pipe(Effect.withTracer(tracer))
      for (const name of ["Calls.getJob", "GET /v1/jobs/{id}"]) {
        const reasons = endedReasons(spans.find((span) => span.name === name))
        assert.deepStrictEqual(
          reasons.map((reason) => [
            reason._tag,
            reason._tag === "Interrupt" ? reason.fiberId : undefined,
            reason.annotations.size
          ]),
          [["Interrupt", 7, 0]],
          name
        )
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("name a redirect's next request within the Engine by the route the Engine's router reads its path as", () =>
    Effect.gen(function*() {
      // Where the health's request is sent on to, and how its next request's span is named: by the route the
      // router finds, a segment percent-encoded, a parameter empty or holding an encoded `;`, and by its method alone
      // where the Engine refuses the path before it routes it, one that does not decode or holds a `;` as written.
      const destinations: ReadonlyArray<readonly [string, string, string | undefined]> = [
        ["/v1/%68ealth", "GET /v1/health", "/v1/health"],
        ["/v1/jobs//events", "GET /v1/jobs/{id}/events", "/v1/jobs/{id}/events"],
        ["/v1/jobs/%ZZ", "GET", undefined],
        ["/v1/%ZZ", "GET", undefined],
        ["/v1/jobs/a;b/events", "GET", undefined],
        ["/v1/playbooks/example.com;version=1", "GET", undefined],
        ["/v1/playbooks/example.com%3Bversion=1", "GET /v1/playbooks/{site}", "/v1/playbooks/{site}"]
      ]
      for (const [destination, name, path] of destinations) {
        const { spans, tracer } = recordingTracer()
        const transport = HttpClient.make((request) =>
          Effect.succeed(
            new URL(request.url).pathname === "/v1/health"
              ? HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: 307, headers: { location: `http://127.0.0.1:1${destination}` } })
              )
              : answerWith(request, { status: "ok" })
          )
        ).pipe(HttpClient.followRedirects())
        yield* Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))
          ),
          (client) => Effect.exit(client.health)
        ).pipe(Effect.withTracer(tracer))
        const next = spans.filter((span) => span.kind === "client")[1]
        assert.deepStrictEqual(
          [next?.name, next?.attributes.get("url.path"), next?.status._tag],
          [name, path, "Ended"],
          destination
        )
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("name a HEAD to the Engine by its GET route and its own method, as the Engine serves it, and by no other", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // Another client's HEAD of the Engine's health, and of its Fetch, which has no GET route, each sent as the SDK's
      // request is prepared: within the call, a span of the SDK's. The Engine serves the first by the GET route, and
      // answers the second as a path it does not serve.
      const other = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
      const preparing = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.as(
              Effect.andThen(
                Effect.orDie(other.head("http://127.0.0.1:1/v1/health")),
                Effect.orDie(other.head("http://127.0.0.1:1/v1/fetch"))
              ),
              request
            )
          )
        )
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      assert.deepStrictEqual(
        spans.filter((span) => span.attributes.get("http.request.method") === "HEAD").map((span) => [
          span.name,
          span.attributes.get("url.path"),
          span.attributes.get("url.template")
        ]),
        [["HEAD /v1/health", "/v1/health", "/v1/health"], ["HEAD", undefined, undefined]]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("pass a caller's client span whose URL is no string as made, and take one with the Engine's URL for the SDK's whatever its method", () =>
    Effect.gen(function*() {
      // A value with no conversion to a string.
      const structured: object = Object.freeze(Object.assign(Object.create(null), { verb: "GET" }))
      const health = "http://127.0.0.1/v1/health"
      // A URL that is no string, which Effect's client never writes, since it writes `url.full` as the redacted
      // `href` of the URL it sends to (effect 4.1.4 `src/http/internal/tracing.ts:23`): the span is the program's,
      // with exactly its attributes, and ended.
      const asMade: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
        ["a structured URL", {
          "http.request.method": "GET",
          "url.full": structured,
          "url.path": "/v1/health",
          "url.scheme": "http"
        }]
      ]
      for (const [written, attributes] of asMade) {
        const spans = yield* withCallersSpan(written, attributes)
        const own = spans.find((span) => span.name === "the caller's own")
        assert.deepStrictEqual(own === undefined ? undefined : [...own.attributes], Object.entries(attributes), written)
        assert.strictEqual(own?.status._tag, "Ended", written)
        assert.lengthOf(spans.filter((span) => span.name === "GET /v1/health"), 1, written)
      }
      // A stated limit, shown as it is: a structured method with the Engine's URL is taken for one of the SDK's
      // requests, named `HTTP`, its method neither read nor exported, and its URL left out.
      {
        const spans = yield* withCallersSpan("a structured method", {
          "http.request.method": structured,
          "url.full": health,
          "url.path": "/v1/health",
          "url.scheme": "http"
        })
        assert.deepStrictEqual(
          spans.filter((span) => span.kind === "client").map((span) => [
            span.name,
            span.attributes.get("http.request.method"),
            span.attributes.get("url.full")
          ]),
          [["HTTP", "_OTHER", undefined], ["GET /v1/health", "GET", undefined]]
        )
      }
      // A stated limit, shown as it is: a string method, the Engine's URL in any spelling of it, and a path, whatever
      // the path, query or scheme say, is taken for one of the SDK's requests, its URL left out.
      const taken: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
        ["another path than its URL's", {
          "http.request.method": "GET",
          "url.full": health,
          "url.path": "/v1/other",
          "url.scheme": "http"
        }],
        ["a structured path", {
          "http.request.method": "GET",
          "url.full": health,
          "url.path": structured,
          "url.scheme": "http"
        }],
        ["another scheme than its URL's", {
          "http.request.method": "GET",
          "url.full": health,
          "url.path": "/v1/health",
          "url.scheme": "https"
        }],
        ["no scheme", { "http.request.method": "GET", "url.full": health, "url.path": "/v1/health" }],
        ["a query its URL has not", {
          "http.request.method": "GET",
          "url.full": health,
          "url.path": "/v1/health",
          "url.query": "a=1",
          "url.scheme": "http"
        }],
        ["no query where its URL has one", {
          "http.request.method": "GET",
          "url.full": `${health}?a=1`,
          "url.path": "/v1/health",
          "url.scheme": "http"
        }],
        ["the default port written", {
          "http.request.method": "GET",
          "url.full": "http://127.0.0.1:80/v1/health",
          "url.path": "/v1/health",
          "url.scheme": "http"
        }]
      ]
      for (const [written, attributes] of taken) {
        const spans = yield* withCallersSpan(written, attributes)
        assert.notInclude(spans.map((span) => span.name), "the caller's own", written)
        const named = spans.filter((span) => span.name === "GET /v1/health")
        assert.lengthOf(named, 2, written)
        assert.deepStrictEqual(named.map((span) => span.attributes.get("url.full")), [undefined, undefined], written)
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("name each request of the SDK's by its route in each of four spellings of the Engine's URL, and with a redaction that keeps state", () =>
    Effect.gen(function*() {
      const cursor = "CURSORSECRET5521"
      // Each span of the SDK's requests, by its name, `url.path` and `url.full`, and whether any span holds the key or
      // the cursor under any attribute, with every header recorded and none of them redacted by Effect.
      const traced = <A, E>(url: string, call: (client: SdkClient) => Effect.Effect<A, E>) =>
        Effect.gen(function*() {
          const { spans, tracer } = recordingTracer()
          const answering = Layer.succeed(HttpClient.HttpClient)(
            HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
          )
          yield* Effect.exit(
            Effect.flatMap(XrioClient.make({ url, key }).pipe(Effect.provide(answering)), call)
          ).pipe(
            Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
            Effect.provideService(Headers.CurrentRedactedNames, []),
            // A pattern that keeps state, so that Effect's redaction of the query and of `url.full` give different
            // answers.
            Effect.provideService(UrlParams.CurrentRedactedNames, [new EveryOtherMatch("^cursor$")]),
            Effect.withTracer(tracer)
          )
          const client = spans.filter((span) => span.kind === "client")
          const holds = (value: string) => holdsAnywhere(spans, value)
          return {
            named: client.map((span) => [span.name, span.attributes.get("url.path"), span.attributes.get("url.full")]),
            holdsKey: holds(key),
            holdsCursor: holds(cursor)
          }
        })
      // The Engine's URL in the spellings the SDK takes and sends to: a host in capitals with the default port and a
      // slash after it, an IPv6 host, a host with a trailing dot, and a path of the Engine's own.
      const spellings: ReadonlyArray<string> = [
        "HTTP://LOCALHOST:80/",
        "http://[::1]:1",
        "http://localhost.:1",
        "http://127.0.0.1:1/engine/"
      ]
      for (const url of spellings) {
        assert.deepStrictEqual(
          yield* traced(url, (client) => client.health),
          { named: [["GET /v1/health", "/v1/health", undefined]], holdsKey: false, holdsCursor: false },
          url
        )
      }
      // A part's read with a cursor, its query redacted in one attribute and not in the other.
      assert.deepStrictEqual(
        yield* traced("http://127.0.0.1:1", (client) => client.jobs.pages("j1", { cursor })),
        {
          named: [["GET /v1/jobs/{id}/pages", "/v1/jobs/{id}/pages", undefined]],
          holdsKey: false,
          holdsCursor: false
        }
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("name the SDK's request by its route, with neither its Site nor the key, whatever the context's annotations do as Effect reads them", () =>
    Effect.gen(function*() {
      const site = "SITESECRET7731.example"
      // The spans a Playbook's read makes, every header recorded and none redacted by Effect, with the context's
      // annotations `annotations`, which `prepare` readies as the transport prepares the request.
      const traced = (annotations: Readonly<Record<string, unknown>>, prepare: () => void) =>
        Effect.gen(function*() {
          const { spans, tracer } = recordingTracer()
          const preparing = Layer.succeed(HttpClient.HttpClient)(
            HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} }))).pipe(
              HttpClient.mapRequestEffect((request) => Effect.as(Effect.sync(prepare), request))
            )
          )
          yield* Effect.exit(
            Effect.flatMap(
              XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
              (client) => client.playbooks.show(site)
            )
          ).pipe(
            Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
            Effect.provideService(Headers.CurrentRedactedNames, []),
            Effect.provideService(References.TracerSpanAnnotations, annotations),
            Effect.withTracer(tracer)
          )
          const holds = (value: string) => holdsAnywhere(spans, value)
          return {
            names: spans.filter((span) => span.kind === "client").map((span) => span.name),
            holdsSite: holds(site),
            holdsKey: holds(key)
          }
        })
      const expected = { names: ["GET /v1/playbooks/{site}"], holdsSite: false, holdsKey: false }
      // An annotation whose getter removes the one after it as Effect reads it, the transport giving that one back
      // as it prepares each request: so more annotations are listed before Effect writes them than it writes.
      const removing: Record<string, unknown> = {}
      Object.defineProperty(removing, "first", {
        enumerable: true,
        get: () => {
          Reflect.deleteProperty(removing, "second")
          return "one"
        }
      })
      assert.deepStrictEqual(
        yield* traced(removing, () => {
          removing["second"] = "two"
        }),
        expected,
        "a getter that removes an annotation"
      )
      // Annotations that list a request's method, a URL on another host, its path and its scheme at their first
      // listing after the transport prepares the request, and no keys at the rest. A wrapper that counted them at a
      // listing of its own before Effect's would count four, and Effect would write none; with no count, Effect's own
      // listing is the first and writes a request to another host, which a wrapper that decided a span as another's
      // at such a run would take for the SDK's own request.
      const elsewhere: Readonly<Record<string, string>> = {
        "http.request.method": "GET",
        "url.full": "https://other.test/page",
        "url.path": "/page",
        "url.scheme": "https"
      }
      let listings = 0
      const changing = new Proxy<Record<string, unknown>>({}, {
        ownKeys: () => {
          listings += 1
          return listings === 1 ? Object.keys(elsewhere) : []
        },
        getOwnPropertyDescriptor: (_target, name) =>
          typeof name === "string" && name in elsewhere
            ? { value: elsewhere[name], enumerable: true, configurable: true, writable: true }
            : undefined,
        get: (_target, name) => typeof name === "string" ? elsewhere[name] : undefined
      })
      assert.deepStrictEqual(
        yield* traced(changing, () => {
          listings = 0
        }),
        expected,
        "annotations that list other keys at each listing"
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("take a request's span the runner began and did not finish for one of the SDK's, named by its method alone", () =>
    Effect.gen(function*() {
      const batchId = "BATCHSECRET4410"
      const cursor = "CURSORSECRET4411"
      const structured: unknown = Object.freeze(Object.assign(Object.create(null), { verb: "GET" }))
      // A part's read whose transport gives the request `method`, with a redaction pattern that throws at its second
      // search, which falls after the runner has written the method and computed the redacted query, and before it
      // writes `url.full`; and a name generator that names a request's span by its URL, which holds the Batch's id
      // and the cursor, every header recorded and none redacted by Effect.
      const cutShort = (method: unknown, annotations: Readonly<Record<string, string>> = {}) =>
        Effect.gen(function*() {
          const { spans, tracer } = recordingTracer()
          const answering = Layer.succeed(HttpClient.HttpClient)(
            HttpClient.make((request) => Effect.succeed(answerWith(request, {}))).pipe(
              HttpClient.mapRequest((request) => method === undefined ? request : withMethod(request, method))
            )
          )
          const exit = yield* Effect.exit(
            Effect.flatMap(
              XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(answering)),
              (client) => client.jobs.pages(batchId, { cursor })
            )
          ).pipe(
            Effect.annotateSpans(annotations),
            Effect.provideService(UrlParams.CurrentRedactedNames, [new ThrowsAtSecondSearch("^cursor$")]),
            Effect.provideService(HttpClient.SpanNameGenerator, (request) => request.url),
            Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
            Effect.provideService(Headers.CurrentRedactedNames, []),
            Effect.withTracer(tracer)
          )
          return {
            succeeded: Exit.isSuccess(exit),
            client: spans.filter((span) => span.kind === "client").map((span) => [
              span.name,
              span.attributes.get("http.request.method"),
              span.status._tag
            ]),
            holds: [batchId, cursor, key, "The pattern failed"].some((value) => holdsAnywhere(spans, value))
          }
        })
      assert.deepStrictEqual(
        yield* cutShort(undefined),
        { succeeded: false, client: [["GET", "GET", "Ended"]], holds: false },
        "a string method"
      )
      // A method that is no string: the span is named `HTTP`, and its method is written as `_OTHER`.
      assert.deepStrictEqual(
        yield* cutShort(structured),
        { succeeded: false, client: [["HTTP", "_OTHER", "Ended"]], holds: false },
        "a method that is no string"
      )
      // A method of text that is no method of HTTP's own, under an annotation of `GET`: the span is named `HTTP`, and
      // its method is written as `_OTHER`, the annotation's left out.
      assert.deepStrictEqual(
        yield* cutShort("KEYSECRET4412", { "http.request.method": "GET" }),
        { succeeded: false, client: [["HTTP", "_OTHER", "Ended"]], holds: false },
        "a method of text off the list"
      )
      // The context's annotations naming the Engine's health, as a run before the method the runner wrote: the span is
      // still cut short, and named by that method, not by the annotations' route.
      assert.deepStrictEqual(
        yield* cutShort(undefined, {
          "http.request.method": "GET",
          "url.full": "http://127.0.0.1:1/v1/health",
          "url.path": "/v1/health"
        }),
        { succeeded: false, client: [["GET", "GET", "Ended"]], holds: false },
        "annotations naming another route"
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("take the SDK's request whose method a transport makes one not HTTP's own for one of its own, named HTTP, its method written as _OTHER", () =>
    Effect.gen(function*() {
      const site = "SITESECRET5530.example"
      // A transport whose preparation gives the request a method that is a frozen object with no prototype, which
      // Effect's client writes on the request's span as the request holds it (effect 4.1.4
      // `src/http/HttpClient.ts:884`), every header recorded and none redacted by Effect: with no annotation, and with
      // the context annotating spans with another method, which the runner's write would replace without the SDK.
      const structuredMethod: unknown = Object.freeze(Object.assign(Object.create(null), { verb: "GET" }))
      // And a method that is text, but no method of HTTP's own, which holds a secret, as a transport's mistake can.
      const secretMethod = "KEYSECRET9981"
      for (
        const [method, annotations] of [
          [structuredMethod, {}],
          [structuredMethod, { "http.request.method": "DELETE" }],
          [secretMethod, {}]
        ] as const
      ) {
        const preparing = Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} }))).pipe(
            HttpClient.mapRequest((request) => withMethod(request, method))
          )
        )
        const { spans, tracer } = recordingTracer()
        yield* Effect.exit(
          Effect.flatMap(
            XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(preparing)),
            (client) => client.playbooks.show(site)
          )
        ).pipe(
          Effect.annotateSpans(annotations),
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provideService(Headers.CurrentRedactedNames, []),
          Effect.withTracer(tracer)
        )
        assert.deepStrictEqual(
          spans.filter((span) => span.kind === "client").map((span) => [
            span.name,
            span.attributes.get("http.request.method"),
            span.attributes.get("url.full")
          ]),
          [["HTTP", "_OTHER", undefined]],
          `${typeof method === "string" ? "a method of text" : "a structured method"} ${JSON.stringify(annotations)}`
        )
        assert.isFalse(holdsAnywhere(spans, site))
        assert.isFalse(holdsAnywhere(spans, key))
        assert.isFalse(holdsAnywhere(spans, secretMethod))
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("make a request's span taken by its route, or none at all, wherever the program's own code throws or reads as Effect makes it", () =>
    Effect.gen(function*() {
      const site = "SITESECRET6620.example"
      const routed = [["GET /v1/playbooks/{site}", "Ended"]]
      // Before the span is made: a name generator and a predicate of the program's that throw. No span is made.
      assert.deepStrictEqual(
        yield* playbookReadUnder(site, (call) =>
          call.pipe(Effect.provideService(HttpClient.SpanNameGenerator, () => {
            throw new Error("The generator failed")
          }))),
        { succeeded: false, client: [], holds: false },
        "a name generator that throws"
      )
      assert.deepStrictEqual(
        yield* playbookReadUnder(site, (call) =>
          call.pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => {
            throw new Error("The predicate failed")
          }))),
        { succeeded: false, client: [], holds: false },
        "a predicate of tracing that throws"
      )
      // Before the span is made: a query value of a transport's request whose conversion throws as `Url.make` builds
      // the URL (effect 4.1.4 `src/http/HttpClient.ts:834`). No span is made.
      const unconvertible = {
        toString: () => {
          throw new Error("The value failed")
        }
      }
      assert.deepStrictEqual(
        yield* playbookReadUnder(site, (call) => call, {
          prepare: (request) => withQuery(request, [["extra", unconvertible]])
        }),
        { succeeded: false, client: [], holds: false },
        "a query value that throws as the URL is built"
      )
      // Between the method's write and `url.full`'s: a query entry whose value reads as text when `Url.make` reads it,
      // and throws when the runner reads it again for the kinds of its values (`src/http/internal/tracing.ts:48`), with
      // a name generator that names a span by its URL, which holds the Site. The span is cut short, and taken by its
      // method.
      let reads = 0
      const entry: [string, string] = ["extra", "x"]
      Object.defineProperty(entry, 1, {
        get: () => {
          reads += 1
          if (reads === 2) throw new Error("The entry failed")
          return "x"
        }
      })
      assert.deepStrictEqual(
        yield* playbookReadUnder(
          site,
          (call) => call.pipe(Effect.provideService(HttpClient.SpanNameGenerator, (request) => request.url)),
          {
            prepare: (request) => {
              reads = 0
              return withQuery(request, [entry])
            }
          }
        ),
        { succeeded: false, client: [["GET", "Ended"]], holds: false },
        "a query entry that throws when it is read again"
      )
      // After the runner's run: a header filter and a header redaction pattern that throw. The span is taken.
      assert.deepStrictEqual(
        yield* playbookReadUnder(site, (call) =>
          call.pipe(Effect.provideService(HttpClient.TracerHeaderFilter, () => {
            throw new Error("The filter failed")
          }))),
        { succeeded: false, client: routed, holds: false },
        "a header filter that throws"
      )
      assert.deepStrictEqual(
        yield* playbookReadUnder(
          site,
          (call) => call.pipe(Effect.provideService(Headers.CurrentRedactedNames, [new ThrowsAtEverySearch("x")]))
        ),
        { succeeded: false, client: routed, holds: false },
        "a header redaction pattern that throws"
      )
      // At the span's end: a clock of the program's that throws once the transport has been sent the request
      // (`src/internal/effect.ts:6250`). The tracer was asked for the span at its first read, before the transport ran
      // (`src/http/HttpClient.ts:894-896`), by its route; it is never ended.
      let armed = false
      const clock = yield* Clock.Clock
      const throwing: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
        currentTimeNanosUnsafe: () => {
          if (armed) {
            armed = false
            throw new Error("The clock failed")
          }
          return clock.currentTimeNanosUnsafe()
        }
      }
      assert.deepStrictEqual(
        yield* playbookReadUnder(site, (call) => call.pipe(Effect.provideService(Clock.Clock, throwing)), {
          onSend: () => {
            armed = true
          }
        }),
        { succeeded: false, client: [["GET /v1/playbooks/{site}", "Started"]], holds: false },
        "a clock that throws at the end"
      )
      // Throughout: a tracer of the program's whose context reads the current span, its name, its ids and its status,
      // at every step of every fiber. The span is taken, and the call succeeds.
      assert.deepStrictEqual(
        yield* playbookReadUnder(site, (call) => call, {
          tracerOf: (record) =>
            Tracer.make({
              span: (options) => record.span(options),
              context: <X>(primitive: Tracer.EffectPrimitive<X>, fiber: Fiber.Fiber<unknown, unknown>): X => {
                const current = Context.getOption(fiber.context, Tracer.ParentSpan)
                if (Option.isSome(current) && current.value._tag === "Span") {
                  void [current.value.name, current.value.spanId, current.value.status]
                }
                return primitive["~effect/Effect/evaluate"](fiber)
              }
            })
        }),
        { succeeded: true, client: routed, holds: false },
        "a tracer whose context reads the current span"
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("name the span of a request whose method throws as the runner reads it as the program's generator names it, with no attribute at all, a stated limit", () =>
    Effect.gen(function*() {
      const site = "SITESECRET7740.example"
      const { spans, tracer } = recordingTracer()
      // A transport that gives Effect's runner, as it sends the request, one whose method throws as the runner reads
      // it for its first write (effect 4.1.4 `src/http/HttpClient.ts:884`), after the span is made; and a name
      // generator of the program's that names a request's span by its URL, every header recorded and none redacted.
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      const throwing = HttpClient.makeWith(
        (request) => answering.postprocess(Effect.map(request, withThrowingMethod)),
        answering.preprocess
      )
      const exit = yield* Effect.exit(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(throwing))
          ),
          (client) => client.playbooks.show(site)
        )
      ).pipe(
        Effect.provideService(HttpClient.SpanNameGenerator, (request) => request.url),
        Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
        Effect.provideService(Headers.CurrentRedactedNames, []),
        Effect.withTracer(tracer)
      )
      assert.isTrue(Exit.isFailure(exit))
      // The runner wrote nothing on the span: no method, no URL, no header. Its name is the generator's.
      const client = spans.filter((span) => span.kind === "client")
      assert.deepStrictEqual(client.map((span) => [span.name, [...span.attributes], span.status._tag]), [
        [`http://127.0.0.1:1/v1/playbooks/${site}`, [], "Ended"]
      ])
      assert.isFalse(holdsAnywhere(spans, key))
      // Where the context's annotations, written as the span is made, already make it a span the SDK takes, one with a
      // run naming the Engine's origin or a method with no URL after it, it is named as the SDK names such a span, and
      // the generator's name does not stand: a run naming the Engine's URL names it by that run's route, and a method
      // with no URL after it by that method alone.
      const annotated = [
        [
          { "http.request.method": "GET", "url.full": "http://127.0.0.1:1/v1/health", "url.path": "/v1/health" },
          "GET /v1/health"
        ],
        [{ "http.request.method": "GET" }, "GET"]
      ] as const
      for (const [annotations, named] of annotated) {
        const recorded = recordingTracer()
        yield* Effect.exit(
          Effect.flatMap(
            XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
              Effect.provide(Layer.succeed(HttpClient.HttpClient)(throwing))
            ),
            (sdk) => sdk.playbooks.show(site)
          )
        ).pipe(
          Effect.annotateSpans(annotations),
          Effect.provideService(HttpClient.SpanNameGenerator, (request) => request.url),
          Effect.withTracer(recorded.tracer)
        )
        assert.deepStrictEqual(
          recorded.spans.filter((span) => span.kind === "client").map((span) => span.name),
          [named],
          named
        )
        assert.isFalse(holdsAnywhere(recorded.spans, site), named)
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("send the request and export its span when the program's tracer refuses the SDK's own template, as without the SDK", () =>
    Effect.gen(function*() {
      // The template is the SDK's own write on its spans, which Effect's client alone does not make.
      const { spans, tracer } = refusingAttribute("url.template")
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
      const health = yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
        ),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      assert.strictEqual(health.data.status, "ok")
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((span) => [
          span.name,
          span.attributes.has("url.template"),
          span.attributes.get("url.path"),
          span.status._tag
        ]),
        [["GET /v1/health", false, "/v1/health", "Ended"]]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("export no span holding the Site or the key, whatever a tracer of the program's refuses as a span is made or written, a stated limit", () =>
    Effect.gen(function*() {
      const site = "SITESECRET6694.example"
      const refusedKey = "program.refused"
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      // A transport that, as it prepares the SDK's request, runs `prepare`, and then answers it.
      const preparing = (prepare: Effect.Effect<unknown>) =>
        answering.pipe(HttpClient.mapRequestEffect((request) => Effect.as(prepare, request)))
      // Each case of a tracer that throws as it is asked for a span or as an attribute is written: its tracer, the
      // transport, and the context's annotations. Under the stated limit the throw can come later than under Effect
      // alone, so that a span is ended or left unended, and the call ends, otherwise; what is checked is that no
      // span, ended or not, holds the Site or the key, every header recorded and none redacted.
      const cases: ReadonlyArray<
        readonly [
          string,
          { readonly spans: ReadonlyArray<RecordedSpan>; readonly tracer: Tracer.Tracer },
          HttpClient.HttpClient,
          Readonly<Record<string, string>>
        ]
      > = [
        ["the request's span refused", refusingOnce(), answering, {}],
        ["the route's template refused", refusingAttribute("url.template"), answering, {}],
        [
          "the template refused as the path",
          refusingAttribute((name, value) => name === "url.path" && typeof value === "string" && value.includes("{")),
          answering,
          {}
        ],
        [
          "the path Effect wrote refused",
          refusingAttribute((name, value) => name === "url.path" && typeof value === "string" && value.includes(site)),
          answering,
          {}
        ],
        ["an annotation refused", refusingAttribute(refusedKey), answering, { [refusedKey]: "x" }],
        [
          "an attribute of a caller's span with another host's run refused",
          refusingAttribute(refusedKey),
          preparing(Effect.exit(Effect.withSpan(Effect.void, "the caller's own", {
            kind: "client",
            attributes: {
              "http.request.method": "GET",
              "url.full": "https://other.test/page",
              "url.path": "/page",
              "url.scheme": "https",
              [refusedKey]: "x"
            }
          }))),
          {}
        ],
        [
          "an annotation refused on another host's request, sent as the SDK's is prepared",
          refusingAttribute(refusedKey),
          preparing(Effect.exit(answering.get("https://other.test/page"))),
          { [refusedKey]: "x" }
        ],
        [
          "an attribute a caller writes on its client span after making it refused, the span first read at its end",
          refusingAttribute(refusedKey),
          preparing(Effect.exit(Effect.useSpan("cache read", { kind: "client" }, (span) =>
            Effect.sync(() => {
              span.attribute(refusedKey, "x")
            })))),
          {}
        ],
        [
          "an attribute a caller writes on its client span after making it refused, the span read before its end",
          refusingAttribute(refusedKey),
          preparing(Effect.exit(Effect.useSpan("cache read", { kind: "client" }, (span) => {
            span.attribute(refusedKey, "x")
            return Effect.withParentSpan(Effect.void, span)
          }))),
          {}
        ]
      ]
      for (const [refused, { spans, tracer }, transport, annotations] of cases) {
        yield* Effect.exit(
          Effect.flatMap(
            XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
              Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))
            ),
            (client) => client.playbooks.show(site)
          ).pipe(
            Effect.annotateSpans(annotations),
            Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
            Effect.provideService(Headers.CurrentRedactedNames, []),
            Effect.withTracer(tracer)
          )
        )
        assert.isFalse(holdsAnywhere(spans, site), `${refused}: the Site`)
        assert.isFalse(holdsAnywhere(spans, key), `${refused}: the key`)
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("decide a program's client span once, at the first use of it that is not a write of an attribute, so one decided none of the SDK's keeps what is written on it after, as Effect alone does", () =>
    Effect.gen(function*() {
      const engine = "http://127.0.0.1:1"
      // A program's own client span, made within a call as the SDK's request is prepared, that writes a run naming the
      // Engine's URL, after reading its own id, which decides it, or before.
      const cases = [["its id read first", true], ["its id read after", false]] as const
      const found: Array<readonly [string, unknown, unknown]> = []
      for (const [label, readFirst] of cases) {
        const { spans, tracer } = recordingTracer()
        const writing = (span: Tracer.Span) => {
          span.attribute("http.request.method", "GET")
          span.attribute("url.full", `${engine}/v1/health`)
          span.attribute("url.path", "/v1/health")
        }
        const preparing = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))).pipe(
          HttpClient.mapRequestEffect((request) =>
            Effect.as(
              Effect.useSpan("the program's own", { kind: "client" }, (span) =>
                Effect.sync(() => {
                  const id = readFirst ? span.spanId : undefined
                  writing(span)
                  return id ?? span.spanId
                })),
              request
            )
          )
        )
        yield* Effect.flatMap(
          XrioClient.make({ url: engine, key }).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient)(preparing))),
          (client) => client.health
        ).pipe(Effect.withTracer(tracer))
        const own = spans.find((span) => span.kind === "client" && span.name !== "GET /v1/health")
        const taken = spans.filter((span) => span.kind === "client" && span.name === "GET /v1/health")
        found.push([label, own?.attributes.get("url.full"), taken.length])
      }
      // Read first, it is the program's own, named and recorded as written; written first, it is taken for one of the
      // SDK's, as a program's client span with a run naming the Engine's origin is, beside the SDK's own request.
      assert.deepStrictEqual(found, [
        ["its id read first", `${engine}/v1/health`, 1],
        ["its id read after", undefined, 2]
      ])
    }).pipe(Effect.scoped, isolated))

  it.effect("send the request and export its span when the program's tracer refuses the route's template as its path, with no path", () =>
    Effect.gen(function*() {
      const site = "SITESECRET2290.example"
      // A tracer that takes a path as Effect's client writes one, and refuses a route's template there.
      const { spans, tracer } = refusingAttribute((name, value) =>
        name === "url.path" && typeof value === "string" && value.includes("{")
      )
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      const shown = yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
        ),
        (client) => client.playbooks.show(site)
      ).pipe(Effect.withTracer(tracer))
      assert.strictEqual(shown.data.site, site)
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((span) => [
          span.name,
          span.attributes.has("url.path"),
          span.status._tag
        ]),
        [["GET /v1/playbooks/{site}", false, "Ended"]]
      )
      assert.isFalse(holdsAnywhere(spans, site))
    }).pipe(Effect.scoped, isolated))

  it.effect("give the caller the tracer's own refusal of a span, as without the SDK, whatever its error does as Effect reads it", () =>
    Effect.gen(function*() {
      // A refusal whose hash, which Effect reads as it combines two failures, throws: through Effect's client alone
      // the caller gets the refusal itself, so through the SDK too, with no second failure to combine it with.
      const refusal = Object.assign(new Error("The tracer failed"), {
        [Hash.symbol]: () => {
          throw new Error("Its hash failed")
        }
      })
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
      const direct = refusingOnce(refusal)
      const plain = yield* Effect.exit(
        answering.get("http://127.0.0.1:1/v1/health").pipe(Effect.withTracer(direct.tracer))
      )
      assert.deepStrictEqual(defectsOf(plain), [refusal])
      const through = refusingOnce(refusal)
      const call = yield* Effect.exit(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
          ),
          (client) => client.health
        ).pipe(Effect.withTracer(through.tracer))
      )
      assert.deepStrictEqual(defectsOf(call), [refusal])
    }).pipe(Effect.scoped, isolated))

  it.effect("take a request to the Engine made as the SDK reads an answer's body for one of its own, within the call", () =>
    Effect.gen(function*() {
      const site = "SITESECRET3381.example"
      const { spans, tracer } = recordingTracer()
      // A transport whose answer's body, as the SDK reads it, first sends another request to the Engine's URL, for a
      // Playbook's read of a Site.
      const other = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      const answering = HttpClient.make((request) =>
        Effect.sync(() => {
          const answer = answerWith(request, { status: "ok" })
          return new Proxy(answer, {
            get: (target, name) =>
              name === "text"
                ? Effect.andThen(
                  Effect.orDie(other.get(`http://127.0.0.1:1/v1/playbooks/${site}`)),
                  Reflect.get(target, name, target)
                )
                : Reflect.get(target, name, target)
          })
        })
      )
      const health = yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
        ),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      assert.strictEqual(health.data.status, "ok")
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((span) => [span.name, span.attributes.get("url.full")]),
        [["GET /v1/health", undefined], ["GET /v1/playbooks/{site}", undefined]]
      )
      assert.isFalse(holdsAnywhere(spans, site))
    }).pipe(Effect.scoped, isolated))

  it.effect("take a request to the Engine made as the SDK reads a follow's events for one of its own, for as long as the follow runs", () =>
    Effect.gen(function*() {
      const site = "SITESECRET4492.example"
      const { spans, tracer } = recordingTracer()
      // A transport whose answer to a follow of a Batch's events is read as a stream of its own, which, as the SDK
      // pulls it, first sends another request to the Engine's URL, for a Playbook's read of a Site, and sends one
      // more as it ends, in a finalizer of its own.
      const other = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      const end = JSON.stringify({ data: batchEnded(1), meta: { requestId: "r2" } })
      const answering = HttpClient.make((request) =>
        Effect.sync(() => {
          const answer = HttpClientResponse.fromWeb(
            request,
            new Response(`id: 1\nevent: batchEnded\ndata: ${end}\n\n`, {
              headers: { "content-type": "text/event-stream" }
            })
          )
          return new Proxy(answer, {
            get: (target, name) => {
              // Read as a stream of the transport's own, not as the runtime's body.
              if (name === "~effect/http/HttpClientResponse/WebSource") return () => undefined
              if (name === "stream") {
                const read = Effect.orDie(other.get(`http://127.0.0.1:1/v1/playbooks/${site}`))
                return Stream.unwrap(Effect.as(read, Reflect.get(target, name, target))).pipe(
                  Stream.ensuring(Effect.ignore(read))
                )
              }
              return Reflect.get(target, name, target)
            }
          })
        })
      )
      const followed = yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
        ),
        (client) => Stream.runCollect(client.jobs.events("j1"))
      ).pipe(Effect.withTracer(tracer))
      assert.deepStrictEqual(followed.map((event) => event.data.type), ["batchEnded"])
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((span) => [span.name, span.attributes.get("url.full")]),
        [
          ["GET /v1/jobs/{id}/events", undefined],
          ["GET /v1/playbooks/{site}", undefined],
          ["GET /v1/playbooks/{site}", undefined]
        ]
      )
      assert.isFalse(holdsAnywhere(spans, site))
    }).pipe(Effect.scoped, isolated))

  it.effect("take a request to the Engine made by a finalizer of the follow's own scope or of a call's request scope for one of its own, take one sent by a cleanup that keeps its pull's context or by one a pull adds to a scope of the caller's already closed, and leave one sent by a cleanup that keeps no context, added to an open scope of the caller's, as Effect alone records it, each a stated limit", () =>
    Effect.gen(function*() {
      const site = "SITESECRET5583.example"
      const other = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      const read = Effect.ignore(other.get(`http://127.0.0.1:1/v1/playbooks/${site}`))
      const routedAndClean = (spans: ReadonlyArray<RecordedSpan>, label: string) => {
        const toSite = spans.filter((span) =>
          span.kind === "client" && span.name !== "GET /v1/jobs/{id}/events" && span.name !== "GET /v1/health"
        )
        assert.deepStrictEqual(
          toSite.map((span) => [span.name, span.attributes.get("url.full")]),
          [["GET /v1/playbooks/{site}", undefined]],
          label
        )
        assert.isFalse(holdsAnywhere(spans, site), label)
      }
      // A request recorded as Effect's client alone records it, named `GET` with its URL: one a cleanup sends that
      // keeps no context, added by the follow's code to an open scope of the caller's and run as that scope closes
      // outside the call (the stated limit), or the same body's under Effect alone.
      const asEffectAloneRecordsIt = (spans: ReadonlyArray<RecordedSpan>, label: string) => {
        const toSite = spans.filter((span) =>
          span.kind === "client" && span.name !== "GET /v1/jobs/{id}/events" && span.name !== "GET /v1/health"
        )
        assert.deepStrictEqual(
          toSite.map((span) => [span.name, span.attributes.get("url.full")]),
          [["GET", `http://127.0.0.1:1/v1/playbooks/${site}`]],
          label
        )
      }
      // A follow its consumer stops at its first event, of two, the transport's body sending a request as its
      // finalizer runs.
      {
        const { spans, tracer } = recordingTracer()
        const events = [pageEnded(1), batchEnded(2)].map((event) =>
          `id: ${event.sequence}\nevent: ${event.type}\ndata: ${
            JSON.stringify({ data: event, meta: { requestId: "r2" } })
          }\n\n`
        ).join("")
        const answering = HttpClient.make((request) =>
          Effect.sync(() => {
            const answer = HttpClientResponse.fromWeb(
              request,
              new Response(events, { headers: { "content-type": "text/event-stream" } })
            )
            return new Proxy(answer, {
              get: (target, name) => {
                if (name === "~effect/http/HttpClientResponse/WebSource") return () => undefined
                if (name === "stream") return Stream.ensuring(Reflect.get(target, name, target), read)
                return Reflect.get(target, name, target)
              }
            })
          })
        )
        const followed = yield* Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
          ),
          (client) => Stream.runCollect(client.jobs.events("j1").pipe(Stream.take(1)))
        ).pipe(Effect.withTracer(tracer))
        assert.deepStrictEqual(followed.map((event) => event.data.type), ["pageEnded"])
        routedAndClean(spans, "a follow stopped early")
      }
      // A follow whose body, as a pull reads it, adds a cleanup to the scope the pull runs in, which sends a request.
      {
        const { spans, tracer } = recordingTracer()
        const end = JSON.stringify({ data: batchEnded(1), meta: { requestId: "r2" } })
        const answering = HttpClient.make((request) =>
          Effect.sync(() => {
            const answer = HttpClientResponse.fromWeb(
              request,
              new Response(`id: 1\nevent: batchEnded\ndata: ${end}\n\n`, {
                headers: { "content-type": "text/event-stream" }
              })
            )
            return new Proxy(answer, {
              get: (target, name) => {
                if (name === "~effect/http/HttpClientResponse/WebSource") return () => undefined
                if (name === "stream") {
                  const body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError> = Reflect.get(
                    target,
                    name,
                    target
                  )
                  // Added with `Scope.addFinalizer`, which keeps no context of its own, so that it runs in the
                  // context the scope is closed in.
                  return body.pipe(
                    Stream.mapEffect((part) =>
                      Effect.as(Effect.flatMap(Effect.scope, (scope) => Scope.addFinalizer(scope, read)), part)
                    )
                  )
                }
                return Reflect.get(target, name, target)
              }
            })
          })
        )
        // Consumed in a scope of its own, which the cleanup is closed with, as under Effect alone.
        yield* Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
          ),
          (client) => Effect.scoped(Stream.runCollect(client.jobs.events("j1")))
        ).pipe(Effect.withTracer(tracer))
        asEffectAloneRecordsIt(spans, "a cleanup a pull adds to its scope")
      }
      // A follow whose body, as a pull reads it, adds to the scope it runs in a cleanup that keeps the context it was
      // added in, the pull's, under the SDK's wrapper, as `Effect.addFinalizer` and `Effect.acquireRelease` add one:
      // the request it sends as the caller's scope closes keeps that wrapper, and is taken as one of the SDK's.
      for (
        const [label, adding] of [
          ["a cleanup that keeps its context, by Effect.addFinalizer", Effect.addFinalizer(() => read)],
          ["a release that keeps its context, by Effect.acquireRelease", Effect.acquireRelease(Effect.void, () => read)]
        ] as const
      ) {
        const { spans, tracer } = recordingTracer()
        const keepingItsContext: Shape = (body) =>
          body.pipe(
            Stream.tap(() =>
              Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
                Option.isNone(scope)
                  ? Effect.void
                  : Effect.asVoid(Effect.provideService(adding, Scope.Scope, scope.value)))
            )
          )
        yield* followShaped(keepingItsContext, tracer, (events) => Effect.scoped(Stream.runCollect(events)))
        routedAndClean(spans, label)
      }
      // A follow read with a scope of the caller's that is closed already, whose body, as a pull reads it, adds a
      // cleanup that keeps no context to that scope: it runs at once, in the pull that adds it, under that pull's
      // wrapper, so its request is taken as one of the SDK's, where under Effect alone, run beside it, it is exported
      // with its URL.
      {
        const { spans, tracer } = recordingTracer()
        const addingTheRead: Shape = (body) =>
          body.pipe(Stream.tap(() =>
            Effect.flatMap(
              Effect.serviceOption(Scope.Scope),
              (scope) => Option.isNone(scope) ? Effect.void : Scope.addFinalizer(scope.value, read)
            )
          ))
        yield* followShaped(addingTheRead, tracer, withAClosedScope)
        routedAndClean(spans, "a cleanup added to a closed scope of the caller's within a pull")
        const alone = recordingTracer()
        yield* aloneShaped(addingTheRead, withAClosedScope).pipe(Effect.withTracer(alone.tracer))
        asEffectAloneRecordsIt(alone.spans, "a cleanup added to a closed scope of the caller's under Effect alone")
      }
      // The same, the cleanup added by a finalizer of the follow's own scope as the follow closes, in the context of
      // the caller's closed scope: it runs at once under the close's wrapper, where under Effect alone, run beside it,
      // its request is exported with its URL.
      {
        const { spans, tracer } = recordingTracer()
        yield* followEnding(addingToItsScope(read), tracer, withAClosedScope)
        routedAndClean(spans, "a cleanup added to a closed scope of the caller's as the follow closes")
        const alone = recordingTracer()
        yield* withoutTheSdk(addingToItsScope(read), withAClosedScope).pipe(Effect.withTracer(alone.tracer))
        asEffectAloneRecordsIt(
          alone.spans,
          "a cleanup a finalizer adds to a closed scope of the caller's under Effect alone"
        )
      }
      // A follow whose body's finalizer, as the follow closes, adds a cleanup to the scope it runs in, which sends a
      // request.
      {
        const { spans, tracer } = recordingTracer()
        const end = JSON.stringify({ data: batchEnded(1), meta: { requestId: "r2" } })
        const answering = HttpClient.make((request) =>
          Effect.sync(() => {
            const answer = HttpClientResponse.fromWeb(
              request,
              new Response(`id: 1\nevent: batchEnded\ndata: ${end}\n\n`, {
                headers: { "content-type": "text/event-stream" }
              })
            )
            return new Proxy(answer, {
              get: (target, name) => {
                if (name === "~effect/http/HttpClientResponse/WebSource") return () => undefined
                if (name === "stream") {
                  const body: Stream.Stream<Uint8Array, HttpClientError.HttpClientError> = Reflect.get(
                    target,
                    name,
                    target
                  )
                  return body.pipe(
                    Stream.ensuring(Effect.flatMap(Effect.scope, (scope) => Scope.addFinalizer(scope, read)))
                  )
                }
                return Reflect.get(target, name, target)
              }
            })
          })
        )
        yield* Effect.scoped(
          Effect.flatMap(
            XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
              Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
            ),
            (client) => Stream.runCollect(client.jobs.events("j1"))
          )
        ).pipe(Effect.withTracer(tracer))
        asEffectAloneRecordsIt(spans, "a cleanup a finalizer adds as the follow closes")
      }
      // The same, the cleanup adding another as it runs, which sends the request.
      {
        const { spans, tracer } = recordingTracer()
        yield* followEnding(
          addingToItsScope(addingToItsScope(read)),
          tracer,
          // The first cleanup runs as the consumer's scope closes, with the scope outside it, where it adds the second.
          (events) => Effect.scoped(Effect.scoped(Stream.runCollect(events)))
        )
        asEffectAloneRecordsIt(spans, "a cleanup a cleanup adds as the follow closes")
      }
      // A one-shot call whose transport adds to the scope it runs in, the call's request scope, a cleanup that sends a
      // request, which runs as that scope closes, within the SDK's wrapper.
      {
        const { spans, tracer } = recordingTracer()
        const adding = HttpClient.make((request) =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
            Effect.as(
              Option.isSome(scope) ? Scope.addFinalizer(scope.value, read) : Effect.void,
              answerWith(request, { status: "ok" })
            ))
        )
        const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(adding))
        )
        yield* client.health.pipe(Effect.withTracer(tracer))
        routedAndClean(spans, "a cleanup a transport adds to a call's request scope")
      }
      // A call cut off while its transport waits, the transport sending a request as it is interrupted.
      {
        const { spans, tracer } = recordingTracer()
        const sent = yield* Deferred.make<void>()
        const waiting = HttpClient.make(() =>
          Effect.andThen(Deferred.succeed(sent, undefined), Effect.never).pipe(Effect.ensuring(read))
        )
        const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient)(waiting))
        )
        const call = yield* Effect.forkChild(client.health.pipe(Effect.withTracer(tracer)))
        yield* Deferred.await(sent)
        yield* Fiber.interrupt(call)
        const cut = yield* Fiber.await(call)
        assert.isTrue(Exit.isFailure(cut))
        routedAndClean(spans, "a call cut off")
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("send no request when the program's tracer refuses its path where the template is that path, as without the SDK", () =>
    Effect.gen(function*() {
      // A tracer that refuses `/v1/health` as a path, which is both the path Effect's client writes and the route's
      // template: Effect's client alone fails before it sends the request, so the SDK swallows nothing.
      let sent = 0
      const answering = HttpClient.make((request) =>
        Effect.sync(() => {
          sent += 1
          return answerWith(request, { status: "ok" })
        })
      )
      const plain = yield* Effect.exit(
        answering.get("http://127.0.0.1:1/v1/health").pipe(Effect.withTracer(refusingHealthPath().tracer))
      )
      assert.isTrue(Exit.isFailure(plain))
      assert.strictEqual(sent, 0, "without the SDK")
      const call = yield* Effect.exit(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
          ),
          (client) => client.health
        ).pipe(Effect.withTracer(refusingHealthPath().tracer))
      )
      assert.isTrue(Exit.isFailure(call))
      assert.strictEqual(sent, 0, "through the SDK")
    }).pipe(Effect.scoped, isolated))

  it.effect("send each request a follow's body makes under the tracer and the switches of the pull, or the close, it is made in", () =>
    Effect.gen(function*() {
      const first = recordingTracer()
      const second = recordingTracer()
      const closing = recordingTracer()
      // Each request sent to another host, by whether it carried trace context.
      const carried: Array<boolean> = []
      const other = HttpClient.make((request) =>
        Effect.sync(() => {
          carried.push(request.headers["traceparent"] !== undefined)
          return answerWith(request, {})
        })
      )
      const toOther = Effect.orDie(other.get("https://other.test/page"))
      // A follow whose body comes as two parts, one event in each, the transport sending a request to another host
      // before it gives each part, and one more as its body's finalizer runs.
      const parts = [pageEnded(1), batchEnded(2)].map((event) =>
        new TextEncoder().encode(
          `id: ${event.sequence}\nevent: ${event.type}\ndata: ${
            JSON.stringify({ data: event, meta: { requestId: "r2" } })
          }\n\n`
        )
      )
      const answering = HttpClient.make((request) =>
        Effect.sync(() => {
          const answer = HttpClientResponse.fromWeb(
            request,
            new Response("", { headers: { "content-type": "text/event-stream" } })
          )
          return new Proxy(answer, {
            get: (target, name) => {
              if (name === "~effect/http/HttpClientResponse/WebSource") return () => undefined
              if (name === "stream") {
                return Stream.fromIterable(parts).pipe(
                  Stream.mapEffect((part) => Effect.as(toOther, part)),
                  Stream.ensuring(Effect.ignore(toOther))
                )
              }
              return Reflect.get(target, name, target)
            }
          })
        })
      )
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
      )
      // The follow's first event pulled under one tracer with trace context sent, its second under another with it
      // turned off, and the follow closed with it off. The consumer's pull is made where neither is set, since
      // `Stream.toPull` keeps the context it is made in for every pull, as it does without the SDK.
      const scope = yield* Scope.make()
      // Closed on any exit, so that a pull that fails leaves no finalizer unrun; a second close does nothing.
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const pull = yield* Stream.toPull(client.jobs.events("j1")).pipe(Scope.provide(scope))
      yield* pull.pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, true),
        Effect.withTracer(first.tracer)
      )
      yield* pull.pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.withTracer(second.tracer)
      )
      yield* Scope.close(scope, Exit.void).pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.withTracer(closing.tracer)
      )
      assert.deepStrictEqual(carried, [true, false, false])
      assert.strictEqual(toOtherIn(first.spans), 1, "the first pull's tracer")
      assert.strictEqual(toOtherIn(second.spans), 1, "the second pull's tracer")
      assert.strictEqual(toOtherIn(closing.spans), 1, "the close's tracer")
    }).pipe(Effect.scoped, isolated))

  it.effect("keep an answer's status on the SDK's span only where it is an HTTP status, and error.type only where it is that status", () =>
    Effect.gen(function*() {
      const notFound = (yield* withStatus(404)).filter((span) => span.kind === "client")
      assert.deepStrictEqual(
        notFound.map((span) => [span.attributes.get("http.response.status_code"), span.attributes.get("error.type")]),
        [[404, "404"]]
      )
      const secret = "STATUSSECRET7781"
      const texted = yield* withStatus(secret)
      assert.isFalse(holdsAnywhere(texted, secret))
      assert.deepStrictEqual(
        texted.filter((span) => span.kind === "client").map((span) => [
          span.name,
          span.attributes.has("http.response.status_code"),
          span.attributes.has("error.type")
        ]),
        [["GET /v1/health", false, false]]
      )
      // A status that compares as 500, as Effect's client reads it to write `error.type`, and reads as a secret when it
      // is written as text there.
      const disguised = { valueOf: () => 500, toString: () => secret }
      const compared = yield* withStatus(disguised)
      assert.isFalse(holdsAnywhere(compared, secret))
      assert.deepStrictEqual(
        compared.filter((span) => span.kind === "client").map((span) => [
          span.attributes.has("http.response.status_code"),
          span.attributes.has("error.type")
        ]),
        [[false, false]]
      )
      // A successful answer of 200 under the caller's annotations of 500, both as the status and as `error.type`, the
      // outer one, the status, written first: the span holds 200 and no `error.type`.
      const annotatedOk = yield* healthSpansThrough(
        HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" }))),
        (read) =>
          read.pipe(Effect.annotateSpans("error.type", "500"), Effect.annotateSpans("http.response.status_code", 500))
      )
      assert.deepStrictEqual(
        annotatedOk.filter((span) => span.kind === "client").map((span) => [
          span.attributes.get("http.response.status_code"),
          span.attributes.has("error.type")
        ]),
        [[200, false]]
      )
      // A status that is 500 at Effect's client's first three reads, the attribute and its two comparisons, and 404 at
      // its fourth, the text of `error.type`: that is kept only where it is the status the span keeps, as text.
      const changed = yield* withStatusRead(changingStatus(500, 3, 404))
      assert.deepStrictEqual(
        changed.filter((span) => span.kind === "client").map((span) => [
          span.attributes.get("http.response.status_code"),
          span.attributes.has("error.type")
        ]),
        [[500, false]]
      )
      // Its failure names neither status, as the span kept one and the answer read another.
      assert.include(exportedMessages(changed), "An answer came with a status other than the one its span holds")
      // An answer whose status is 600 at its first read and 404 after, under the caller's annotation of 500: the span
      // holds 500, and the failure names neither status, as the span holds another.
      const conflicting = (yield* healthSpansThrough(
        HttpClient.make((request) => Effect.sync(() => answerWithStatus(request, changingStatus(600, 1, 404)))),
        Effect.annotateSpans("http.response.status_code", 500)
      )).filter((span) => span.kind === "client")
      assert.deepStrictEqual(conflicting.map((span) => span.attributes.get("http.response.status_code")), [500])
      assert.include(exportedMessages(conflicting), "An answer came with a status other than the one its span holds")
      // A tracer that refuses `error.type`, which the SDK writes as the span ends: the span still ends.
      const refusing = refusingAttribute("error.type")
      const refused = (yield* healthSpansThrough(answeringWithHeader(404), undefined, refusing)).filter((span) =>
        span.kind === "client"
      )
      assert.deepStrictEqual(refused.map((span) => span.status._tag), ["Ended"])
      // A transport's failure that holds an answer with no status: an answer came.
      assert.include(
        exportedMessages(yield* healthSpansThrough(failingWithAnswer(undefined))),
        "An answer came with no HTTP status"
      )
      // One that holds an answer of 503, on a span on which Effect's client wrote no status, as it writes one only for
      // an exchange that succeeds: its status is named.
      assert.include(exportedMessages(yield* healthSpansThrough(failingWithAnswer(503))), "The Engine answered 503")
      // The same with 404 under the caller's annotation of another status, which the span holds: neither is named, and
      // nothing is said to have changed.
      assert.include(
        exportedMessages(
          yield* healthSpansThrough(failingWithAnswer(404), Effect.annotateSpans("http.response.status_code", 500))
        ),
        "An answer came with a status other than the one its span holds"
      )
      // An answer of 404 whose header the caller's header filter throws at, once Effect's client has written its
      // status: the request failed with no answer in its error, after its span recorded the status.
      assert.include(
        exportedMessages(yield* healthSpansThrough(answeringWithHeader(404), throwingAtTheHeader)),
        "The request failed after a status was recorded on its span"
      )
      // The same with a status of 600, which the span does not keep: no status is said to be recorded.
      assert.include(
        exportedMessages(yield* healthSpansThrough(answeringWithHeader(600), throwingAtTheHeader)),
        "The request failed after a status that is no HTTP status was written on its span"
      )
      // An answer of 404 under the caller's annotation of a status that is no HTTP status, which the span does not
      // keep: the answer's status is named.
      assert.include(
        exportedMessages(
          yield* healthSpansThrough(failingWithAnswer(404), Effect.annotateSpans("http.response.status_code", "busy"))
        ),
        "The Engine answered 404"
      )
      // A number that is no HTTP status, below 100, above 599, a fraction or a Batch's id, is not kept, and the failure's
      // message names no status.
      const id = 742903187
      for (const status of [99, 600, 404.5, id]) {
        const outside = (yield* withStatus(status)).filter((span) => span.kind === "client")
        assert.deepStrictEqual(
          outside.map((span) => [span.attributes.has("http.response.status_code"), span.attributes.has("error.type")]),
          [[false, false]],
          String(status)
        )
      }
      const answeredWithId = yield* withStatus(id)
      assert.isFalse(holdsWhenExported(answeredWithId, String(id)))
      // A status that is 500 at Effect's client's reads and the id when the SDK reads it to say why the request failed.
      const thenId = yield* withStatusRead(changingStatus(500, 4, id))
      assert.isFalse(holdsWhenExported(thenId, String(id)))
      assert.isTrue(
        thenId.some((span) =>
          exportedErrors(span).some((error) => error.message === "An answer came with no HTTP status")
        ),
        "the message names no status"
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("name a span of the SDK's by each of HTTP's own methods, and HTTP with _OTHER for any other", () =>
    Effect.gen(function*() {
      // A caller's client span with each method and the Engine's health URL, which the SDK takes for one of its own, as
      // it takes a program's client span within a call with a run naming the Engine's origin.
      const methods = ["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "QUERY", "TRACE", "BREW"]
      for (const method of methods) {
        const spans = yield* withCallersSpan(method, {
          "http.request.method": method,
          "url.full": "http://127.0.0.1/v1/health",
          "url.path": "/v1/health",
          "url.scheme": "http"
        })
        const named = spans.filter((span) => span.kind === "client").map((span) => [
          span.name,
          span.attributes.get("http.request.method")
        ])
        const expected = method === "BREW"
          ? ["HTTP", "_OTHER"]
          : [method === "GET" || method === "HEAD" ? `${method} /v1/health` : method, method]
        assert.deepInclude(named, expected, method)
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("give the caller a follow's cleanup failure when its consumer stops early, a stated limit of the follow's own span", () =>
    Effect.gen(function*() {
      const site = "SITESECRET8813.example"
      const { spans, tracer } = recordingTracer()
      // A follow whose body's finalizer fails, its consumer stopping at the first event.
      const followed = yield* followStoppedEarly(Effect.die(new Error(`The cleanup failed for ${site}`)), tracer)
      // The caller gets the cleanup's failure, as without the SDK. No span holds the Site, which only the failure's
      // message names.
      assert.isTrue(Exit.isFailure(followed))
      assert.isTrue(
        defectsOf(followed).some((defect) => defect instanceof Error && defect.message.includes("The cleanup failed"))
      )
      assert.isFalse(holdsAnywhere(spans, site))
      assert.isFalse(holdsAnywhere(spans, key))
      const own = spans.find((span) => span.name === "Calls.jobEvents")
      // What the limit of a follow's own scope lets differ, stated: the follow's own span ends as a success, though the
      // cleanup fails, since it ends with the run's exit and not its finalizers'.
      const status = own?.status
      assert.isTrue(status?._tag === "Ended" && Exit.isSuccess(status.exit), JSON.stringify(status?._tag))
    }).pipe(Effect.scoped, isolated))

  it.effect("run a cleanup a follow's finalizer adds to its scope after that finalizer, and give the caller both failures, as Effect alone does", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // The follow's body's finalizer adds a cleanup to the scope it runs in, which fails, and then fails itself; the
      // consumer stops at the first event, in a scope of its own.
      const order: Array<string> = []
      const finalizer = Effect.gen(function*() {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => order.push("the added cleanup")).pipe(
            Effect.andThen(Effect.die(new Error("The added cleanup failed")))
          )
        )
        order.push("the finalizer")
        return yield* Effect.die(new Error("The finalizer failed"))
      })
      const followed = yield* followEnding(finalizer, tracer, firstInItsOwnScope)
      const alone = yield* withoutTheSdk(finalizer, firstInItsOwnScope)
      // The added cleanup runs after the finalizer that added it, and both failures reach the caller, as under Effect
      // alone.
      assert.deepStrictEqual(order, ["the finalizer", "the added cleanup", "the finalizer", "the added cleanup"])
      assert.deepStrictEqual(failuresOf(followed), ["The added cleanup failed", "The finalizer failed"])
      assert.deepStrictEqual(failuresOf(followed), failuresOf(alone))
    }).pipe(Effect.scoped, isolated))

  it.effect("give a cleanup a follow's finalizer adds the exit Effect alone gives it, and the caller its failure", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // The follow's body's finalizer adds a cleanup that fails, saying which exit it saw.
      const cleanup = Effect.addFinalizer((exit) =>
        Effect.die(new Error(Exit.isFailure(exit) ? "The cleanup saw a failure" : "The cleanup saw a success"))
      )
      // Each consumer gives the caller the failures Effect alone gives, and the cases reach both exits.
      const seen = new Set<string>()
      for (const [at, consume] of consumers.entries()) {
        const followed = failuresOf(yield* followEnding(cleanup, tracer, consume))
        assert.deepStrictEqual(followed, failuresOf(yield* withoutTheSdk(cleanup, consume)), `consumer ${at}`)
        for (const failure of followed) seen.add(failure)
      }
      assert.includeMembers([...seen], ["The cleanup saw a failure", "The cleanup saw a success"])
    }).pipe(Effect.scoped, isolated))

  it.effect("give what a follow's body adds to its scope as it is read the scope and exit Effect alone gives it, and no scope where the caller has none", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // The body's code adds a cleanup as a part is read; and its finalizer, as the body ends, the Engine ending the
      // follow's events before the Batch's end, which the follow then fails for: within a pull where the caller reads
      // past the first event, and as the follow closes otherwise.
      const shapes: ReadonlyArray<
        readonly [string, Shape, ReadonlyArray<{ readonly type: string; readonly sequence: number }>]
      > = [
        ["as a part is read", (body) => body.pipe(Stream.tap(() => addingExitCleanup)), [batchEnded(1)]],
        ["as the body ends", (body) => body.pipe(Stream.ensuring(addingExitCleanup)), [pageEnded(1)]]
      ]
      const seen = new Set<string>()
      for (const [label, shape, events] of shapes) {
        for (const [at, consume] of consumers.entries()) {
          const followed = cleanupFailuresOf(yield* followShaped(shape, tracer, consume, events))
          assert.deepStrictEqual(
            followed,
            cleanupFailuresOf(yield* aloneShaped(shape, consume)),
            `${label}, consumer ${at}`
          )
          for (const failure of followed) seen.add(`${label}: ${failure}`)
        }
        // Run where the context has no scope, as `Effect.runPromise` runs a program: the body's code finds none.
        const unscoped = yield* Effect.promise(() =>
          Effect.runPromise(followShaped(shape, tracer, Stream.runHead, events))
        )
        const unscopedAlone = yield* Effect.promise(() => Effect.runPromise(aloneShaped(shape, Stream.runHead)))
        assert.deepStrictEqual(cleanupFailuresOf(unscoped), cleanupFailuresOf(unscopedAlone), `${label}, with no scope`)
        for (const failure of cleanupFailuresOf(unscoped)) seen.add(`${label}: ${failure}`)
      }
      // The cases reach each exit, the body's end within a pull among them, and the absence of a scope.
      assert.includeMembers([...seen], [
        "as a part is read: The cleanup saw a failure",
        "as a part is read: The cleanup saw a success",
        "as a part is read: The code ran with no scope",
        "as the body ends: The cleanup saw a failure",
        "as the body ends: The cleanup saw a success"
      ])
    }).pipe(Effect.scoped, isolated))

  it.effect("give what a follow's code adds across pulls, or from a fiber it forked once the pull ended, the exit Effect alone gives it, and leave as many finalizers as Effect alone on the caller's scope", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // A body of two events, each read by a pull of its own: the first's code keeps the scope it runs in, and the
      // second's adds to it a cleanup that dies saying which exit it saw. The caller reads both, then fails.
      const readThenFailed = consumers[3]!
      const acrossPulls = yield* followShaped(inTwoEvents(keepThenAdd()), tracer, readThenFailed, twoEventsOfAFollow())
      const acrossPullsAlone = yield* aloneShaped(keepThenAdd(), readThenFailed, twoEventsOfAFollow())
      assert.deepStrictEqual(cleanupFailuresOf(acrossPulls), ["The cleanup saw a failure"], "across pulls")
      assert.deepStrictEqual(cleanupFailuresOf(acrossPulls), cleanupFailuresOf(acrossPullsAlone), "across pulls")
      // A fiber the body's code forks adds its cleanup once the pull has ended, before the caller fails.
      const forkedLater = Effect.gen(function*() {
        const go = yield* Deferred.make<void>()
        const added = yield* Deferred.make<void>()
        const forking: Shape = (body) =>
          body.pipe(
            Stream.tap(() =>
              Effect.forkChild(
                Deferred.await(go).pipe(
                  Effect.andThen(addingExitCleanup),
                  Effect.ensuring(Deferred.succeed(added, undefined))
                )
              )
            )
          )
        const consume: Consume = (events) =>
          Effect.scoped(
            Effect.gen(function*() {
              yield* Stream.runHead(events)
              yield* Deferred.succeed(go, undefined)
              yield* Deferred.await(added)
              return yield* Effect.fail("The caller failed")
            })
          )
        return { forking, consume }
      })
      const throughTheSdk = yield* forkedLater
      const followed = yield* followShaped(throughTheSdk.forking, tracer, throughTheSdk.consume)
      const underEffect = yield* forkedLater
      const alone = yield* aloneShaped(underEffect.forking, underEffect.consume)
      assert.deepStrictEqual(failuresOf(followed), ["The caller failed", "The cleanup saw a failure"], "added later")
      assert.deepStrictEqual(failuresOf(followed), failuresOf(alone), "added later")
      // Follows run again and again in one scope of the caller's leave on it as many finalizers as Effect alone does:
      // none where the follow's code adds nothing, one each where it adds one, and none where it forks a scope from
      // its own and closes it, which takes that scope off its own again.
      const cases: ReadonlyArray<readonly [string, BodyShape, Shape, number, number]> = [
        ["adding nothing", addingNothing, (body) => body, 100, 0],
        ["adding one", addingOne, addingOne, 10, 10],
        ["forking one and closing it", forkingAndClosing, forkingAndClosing, 10, 0]
      ]
      for (const [label, shape, aloneShape, times, expected] of cases) {
        const counted = yield* followShaped(shape, tracer, (events) => afterFollowingIn(events, times))
        const countedAlone = yield* aloneShaped(aloneShape, (events) => afterFollowingIn(events, times))
        assert.deepStrictEqual(counted, Exit.succeed(expected), label)
        assert.deepStrictEqual(counted, countedAlone, label)
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("give what a follow's code adds before the caller's scope closes that scope's exit, an interruption's among them, and run what it adds after that scope closed at once with the same exit, as Effect alone does", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // The body's code adds a cleanup that records the exit it sees, and keeps its scope.
      const seen: Array<string> = []
      const kept: { scope?: Scope.Scope } = {}
      const recording: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) => {
            if (Option.isNone(scope)) return Effect.void
            kept.scope = scope.value
            return Scope.addFinalizerExit(scope.value, (exit) => Effect.sync(() => seen.push(exitSeen(exit))))
          })
        ))
      // The caller is interrupted after the first event, in a scope of its own; then, once that scope has closed, a
      // cleanup is added to the scope the body's code kept, the caller's own: it runs at once, as on any closed scope,
      // with the exit that scope closed with, through the SDK as under Effect alone.
      const followed = yield* followShaped(recording, tracer, interrupted)
      yield* addingAfterward(kept, seen)
      const throughTheSdk = seen.splice(0)
      const alone = yield* aloneShaped(recording, interrupted)
      yield* addingAfterward(kept, seen)
      assert.isTrue(Exit.hasInterrupts(followed) && Exit.hasInterrupts(alone))
      assert.deepStrictEqual(throughTheSdk, ["interrupted", "afterward, interrupted"])
      assert.deepStrictEqual(throughTheSdk, seen)
      // The same once the kept scope held something and was emptied again, its code forking a scope from it and
      // closing that scope, before the caller's scope closed.
      seen.splice(0)
      const keptAndEmptied: { scope?: Scope.Scope } = {}
      const forkingFromIt: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) => {
            if (Option.isNone(scope)) return Effect.void
            keptAndEmptied.scope = scope.value
            return Effect.flatMap(Scope.fork(scope.value), (forked) => Scope.close(forked, Exit.void))
          })
        ))
      yield* followShaped(forkingFromIt, tracer, interrupted)
      yield* addingAfterward(keptAndEmptied, seen)
      const emptiedThroughTheSdk = seen.splice(0)
      yield* aloneShaped(forkingFromIt, interrupted)
      yield* addingAfterward(keptAndEmptied, seen)
      assert.deepStrictEqual(emptiedThroughTheSdk, ["afterward, interrupted"])
      assert.deepStrictEqual(emptiedThroughTheSdk, seen)
    }).pipe(Effect.scoped, isolated))

  it.effect("give what a follow's code adds while the caller's scope closes, to the scope of a pull of its own, and a fiber it forks as that scope closes, what Effect alone gives them", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // A cleanup added as each event is read, failing where adding it fails: the second event read from a finalizer
      // of the caller's scope, as it closes; and the first read in a scope of its own, closed after it.
      for (
        const [label, consume] of [["from a finalizer", secondInAFinalizer], [
          "a pull in a scope of its own",
          firstPullScoped
        ]] as const
      ) {
        const followed = yield* followShaped(inTwoEvents(addingAndFailingWithIt), tracer, consume, twoEventsOfAFollow())
        const alone = yield* aloneShaped(addingAndFailingWithIt, consume, twoEventsOfAFollow())
        assert.deepStrictEqual(failuresOf(followed), failuresOf(alone), label)
      }
      // A fiber the follow's code forks into its scope as a pull is read from a finalizer of the caller's: it lands on
      // the closing scope and never starts, through the SDK as under Effect alone.
      const ran: Array<string> = []
      const forking: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
            Option.isNone(scope)
              ? Effect.void
              : Effect.asVoid(
                Effect.forkIn(Effect.sync(() => ran.push("ran")), scope.value, { startImmediately: true })
              ))
        ))
      yield* followShaped(inTwoEvents(forking), tracer, secondAfterAWhile, twoEventsOfAFollow())
      for (let at = 0; at < 20; at++) yield* Effect.yieldNow
      const ranThroughTheSdk = ran.splice(0)
      yield* aloneShaped(forking, secondAfterAWhile, twoEventsOfAFollow())
      for (let at = 0; at < 20; at++) yield* Effect.yieldNow
      assert.deepStrictEqual(ranThroughTheSdk, ran, "a fiber forked as the caller's scope closes")
    }).pipe(Effect.scoped, isolated))

  it.effect("run what code that kept a follow's scope does through it from outside the call in that code's own context, as Effect alone does", () =>
    Effect.gen(function*() {
      const site = "SITESECRET8842.example"
      const other = HttpClient.make((request) => Effect.succeed(answerWith(request, { site, modes: {} })))
      const read = Effect.ignore(other.get(`http://127.0.0.1:1/v1/playbooks/${site}`))
      // The body's code keeps the scope it is given, and, for the second way, a scope it forks from it with a cleanup
      // on it that reads.
      const kept: { scope?: Scope.Scope; forked?: Scope.Closeable } = {}
      const keeping = (forking: boolean): Shape => (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) => {
            if (Option.isNone(scope)) return Effect.void
            kept.scope = scope.value
            if (!forking) return Effect.void
            return Effect.flatMap(Scope.fork(scope.value), (forked) => {
              kept.forked = forked
              return Scope.addFinalizer(forked, read)
            })
          })
        ))
      // Each way the caller's own code, outside the call, works through what the follow's code kept: a finalizer
      // that keeps its context, added under the kept scope; the close of the scope forked from it; and a fiber forked
      // into it.
      const ways: ReadonlyArray<
        readonly [string, (events: Stream.Stream<unknown, unknown>) => Effect.Effect<unknown, unknown>]
      > = [
        ["a finalizer that keeps its context", (events) =>
          Effect.scoped(Effect.andThen(
            Stream.runHead(events),
            Effect.suspend(() =>
              kept.scope === undefined ? Effect.void : Effect.addFinalizer(() => read).pipe(Scope.provide(kept.scope))
            )
          ))],
        ["the close of a scope forked from it", (events) =>
          Effect.scoped(Effect.andThen(
            Stream.runHead(events),
            Effect.suspend(() => kept.forked === undefined ? Effect.void : Scope.close(kept.forked, Exit.void))
          ))],
        ["a fiber forked into it", (events) =>
          Effect.scoped(Effect.andThen(
            Stream.runHead(events),
            Effect.suspend(() =>
              kept.scope === undefined ? Effect.void : Effect.flatMap(Effect.forkIn(read, kept.scope), Fiber.join)
            )
          ))]
      ]
      for (const [label, consume] of ways) {
        // How the request to the Engine's URL that code sends is recorded, through the SDK and under Effect alone.
        const traced = recordingTracer()
        const forking = label === "the close of a scope forked from it"
        yield* followShaped(keeping(forking), traced.tracer, consume).pipe(Effect.withTracer(traced.tracer))
        const alone = recordingTracer()
        yield* aloneShaped(keeping(forking), consume).pipe(Effect.withTracer(alone.tracer))
        const reads = (spans: ReadonlyArray<RecordedSpan>) =>
          spans.filter((span) => span.kind === "client" && span.name !== "GET /v1/jobs/{id}/events").map((span) =>
            span.name
          )
        // In that code's own context, as under Effect alone: the program's tracer's own span, named as Effect's client
        // names it.
        assert.deepStrictEqual(reads(traced.spans), reads(alone.spans), label)
        assert.include(reads(alone.spans), "GET", label)
      }
      // The follow's code closes the scope it is given with a failure, and the caller's own code then adds to it a
      // cleanup that records its exit: that scope is the caller's, so it runs at once with that failure, through the
      // SDK as under Effect alone.
      const seen: Array<string> = []
      const closingWithAFailure: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) => {
            if (Option.isNone(scope) || !isCloseable(scope.value)) return Effect.void
            kept.scope = scope.value
            return Scope.close(scope.value, Exit.fail("closed by the follow's code"))
          })
        ))
      const addingAfter: Consume = (events) =>
        Effect.scoped(Effect.andThen(
          Stream.runHead(events),
          Effect.suspend(() =>
            kept.scope === undefined ?
              Effect.void :
              Scope.addFinalizerExit(kept.scope, (exit) => Effect.sync(() => seen.push(exitSeen(exit))))
          )
        ))
      const { tracer } = recordingTracer()
      yield* followShaped(closingWithAFailure, tracer, addingAfter)
      const throughTheSdk = seen.splice(0)
      yield* aloneShaped(closingWithAFailure, addingAfter)
      assert.deepStrictEqual(seen, ["failed"], "under Effect alone")
      assert.deepStrictEqual(throughTheSdk, seen, "through the SDK")
    }).pipe(Effect.scoped, isolated))

  it.effect("put a fiber the follow's code registers on its scope on the caller's scope, keyed by the fiber, as Effect alone does", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // A fiber, forked as the follow's body is read, that its code registers on the scope it is given, as
      // `Fiber.runIn` does: the caller's scope, keyed by the fiber, as under Effect alone, so that a close of it by that
      // fiber skips it.
      const registered: { fiber?: Fiber.Fiber<unknown, unknown> } = {}
      const registering: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
            Option.isNone(scope)
              ? Effect.void
              : Effect.map(Effect.forkDetach(Effect.never), (fiber) => {
                registered.fiber = Fiber.runIn(fiber, scope.value)
              }))
        ))
      const followed = yield* followShaped(registering, tracer, keysAfter)
      const throughTheSdk = registered.fiber
      const alone = yield* aloneShaped(registering, keysAfter)
      const underEffect = registered.fiber
      assert.isTrue(underEffect !== undefined && keysIn(alone).includes(underEffect), "under Effect alone")
      assert.isTrue(throughTheSdk !== undefined && keysIn(followed).includes(throughTheSdk), "through the SDK")
      // Either way, the fiber is interrupted as the caller's scope closes.
      for (const fiber of [throughTheSdk, underEffect]) {
        if (fiber !== undefined) assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)))
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("close the caller's scope where a follow's code closes the scope it is given, which is the caller's own, as Effect alone does", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // The body's code closes the scope it is given (`closingItsScope`). The caller then reads whether its own scope
      // is still open: closed by then, as under Effect alone, since that scope is the caller's own.
      const followed = yield* followShaped(closingItsScope, tracer, ownScopeAfter)
      const alone = yield* aloneShaped(closingItsScope, ownScopeAfter)
      assert.deepStrictEqual(alone, Exit.succeed("Closed"), "under Effect alone")
      assert.deepStrictEqual(followed, alone, "through the SDK")
      // The scope the follow's code is given is the caller's own object.
      const given: { scope?: Scope.Scope } = {}
      const keeping: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.map(Effect.serviceOption(Scope.Scope), (scope) => {
            if (Option.isSome(scope)) given.scope = scope.value
          })
        ))
      const same = yield* followShaped(
        keeping,
        tracer,
        (events) =>
          Effect.scoped(Effect.andThen(Stream.runHead(events), Effect.map(Effect.scope, (own) => own === given.scope)))
      )
      assert.deepStrictEqual(same, Exit.succeed(true), "the scope given")
    }).pipe(Effect.scoped, isolated))

  it.effect("close what a follow's code adds where it was added among the caller's own finalizers, as Effect alone does", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // A body of two events, each read by a pull of its own, whose code adds a cleanup as each is read. The caller
      // adds a finalizer of its own between the two pulls.
      const order: Array<string> = []
      const at = { pull: 0 }
      const addingEach: Shape = (body) =>
        body.pipe(Stream.tap(() =>
          Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) => {
            at.pull++
            const name = at.pull === 1 ? "the first cleanup" : "the second cleanup"
            return Option.isSome(scope)
              ? Scope.addFinalizer(scope.value, Effect.sync(() => order.push(name)))
              : Effect.void
          })
        ))
      const between: Consume = (events) =>
        Effect.scoped(
          Effect.gen(function*() {
            const pull = yield* Stream.toPull(events)
            yield* pull
            yield* Effect.addFinalizer(() => Effect.sync(() => order.push("the caller's")))
            yield* pull
          })
        )
      yield* followShaped(inTwoEvents(addingEach), tracer, between, twoEventsOfAFollow())
      const throughTheSdk = order.splice(0)
      at.pull = 0
      yield* aloneShaped(addingEach, between, twoEventsOfAFollow())
      // The caller's scope closes them as they were added, the last first, through the SDK as under Effect alone.
      assert.deepStrictEqual(order, ["the second cleanup", "the caller's", "the first cleanup"], "under Effect alone")
      assert.deepStrictEqual(throughTheSdk, order, "through the SDK")
    }).pipe(Effect.scoped, isolated))

  it.live("run side by side what a follow's code adds to a caller's scope that closes its finalizers side by side", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // The body's code adds two cleanups as a part is read: one that frees the other, and one, added last, that waits
      // for it, which a scope that closes its finalizers one after another, the last added first, would wait for in vain.
      const followed = yield* followShaped(twoCleanupsFreedBy(yield* Deferred.make<void>()), tracer, inParallel)
      const alone = yield* aloneShaped(twoCleanupsFreedBy(yield* Deferred.make<void>()), inParallel)
      assert.deepStrictEqual(failuresOf(followed), [])
      assert.deepStrictEqual(failuresOf(followed), failuresOf(alone))
    }).pipe(Effect.scoped, isolated))

  it.effect("record no request id on any span of the SDK's, whatever a refusal gives as its id, the caller's error keeping it", () =>
    Effect.gen(function*() {
      // An Engine's id, of the form `randomUUID` gives, a Batch's id and a cursor of the same form.
      const engineId = "3f0e4c1a-9b2d-4e8f-a1c3-5d7e9f0b2a4c"
      const batchId = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
      const cursor = "0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e"
      // For each: the id the caller's error keeps, how many spans record it, none being 0, and the message the call's
      // span ends with.
      const refusedByEngine = "The Engine refused the call with NotFound"
      assert.deepStrictEqual(
        yield* idsOf((client) => client.playbooks.show(secretSite), "Calls.showPlaybook", secretSite),
        // A Playbook's read declares no NotFound, so its refusal is an error this client does not know.
        [secretSite, 0, "The call failed with UnknownError"]
      )
      assert.deepStrictEqual(yield* idsOf((client) => client.jobs.get(batchId), "Calls.getJob", batchId), [
        batchId,
        0,
        refusedByEngine
      ])
      assert.deepStrictEqual(
        yield* idsOf((client) => client.jobs.pages(batchId, { cursor }), "Calls.jobPart", cursor),
        [cursor, 0, refusedByEngine]
      )
      assert.deepStrictEqual(yield* idsOf((client) => client.jobs.get(batchId), "Calls.getJob", key), [
        key,
        0,
        refusedByEngine
      ])
      assert.deepStrictEqual(
        yield* idsOf((client) => client.jobs.get(batchId), "Calls.getJob", engineId),
        [engineId, 0, refusedByEngine]
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("tell an Error by instanceof, guarded, where the runtime has no Error.isError", () =>
    Effect.gen(function*() {
      // The runtime's own check hidden for this test alone, and given back after it.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const own = Reflect.getOwnPropertyDescriptor(Error, "isError")
          Reflect.deleteProperty(Error, "isError")
          return own
        }),
        // Given back as it was, by its descriptor, or left absent where the runtime had none.
        (own) => Effect.sync(() => own === undefined || Reflect.defineProperty(Error, "isError", own))
      )
      for (
        const [label, make] of [
          ["an Error", (url: string) => new Error(url)],
          [
            "an object whose prototype cannot be read",
            (url: string) =>
              new Proxy(new Error(url), { getPrototypeOf: () => Effect.runSync(Effect.die("no prototype")) })
          ]
        ] as const
      ) {
        const { spans, tracer } = recordingTracer()
        const transport = HttpClient.make((request) => Effect.die(make(request.url)))
        yield* Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(transport))
          ),
          (client) => Effect.exit(client.playbooks.show(secretSite))
        ).pipe(Effect.withTracer(tracer))
        const [reason] = endedReasons(spans.find((span) => span.name === "GET /v1/playbooks/{site}"))
        const defect = reason?._tag === "Die" ? reason.defect : undefined
        // Ended, with an Error for an Error, and an object for one whose prototype cannot be read.
        assert.isDefined(reason, label)
        assert.strictEqual(
          defect instanceof Error,
          label === "an Error",
          label
        )
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("keep a call's own failure though a transport's error cannot be read for its span", () =>
    Effect.gen(function*() {
      const { tracer } = recordingTracer()
      // A getter that cannot be read, as one that throws.
      const unreadable = { get: () => Effect.runSync(Effect.die("cannot be read")), configurable: true }
      // A transport error whose cause's name cannot be read, one whose answer cannot, and one whose answer's status
      // cannot: the call fails as it would with tracing off.
      const errors: ReadonlyArray<(request: HttpClientRequest.HttpClientRequest) => HttpClientError.HttpClientError> = [
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: Object.defineProperty(new Error("refused"), "name", unreadable),
              description: "refused"
            })
          }),
        (request) =>
          Object.defineProperty(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "refused" })
            }),
            "response",
            unreadable
          ),
        (request) =>
          Object.defineProperty(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "refused" })
            }),
            "response",
            { value: Object.defineProperty({}, "status", unreadable), configurable: true }
          )
      ]
      // Each ends as it does with tracing off, and its request's span is ended, which the span's guarded reads of the
      // error keep.
      for (const [at, error] of errors.entries()) {
        const own = recordingTracer()
        const traced = yield* endedWith(error).pipe(Effect.withTracer(own.tracer))
        const untraced = yield* endedWith(error).pipe(Effect.withTracerEnabled(false))
        assert.strictEqual(traced, untraced, String(at))
        assert.deepStrictEqual(
          own.spans.filter((span) => span.kind === "client").map((span) => [span.name, span.status._tag]),
          [["GET /v1/health", "Ended"]],
          String(at)
        )
      }
      // The first, whose answer the call does not read, fails as an Engine that cannot be reached.
      assert.strictEqual(yield* endedWith(errors[0]!).pipe(Effect.withTracer(tracer)), "EngineUnreachable")
    }).pipe(Effect.scoped, isolated))

  it.effect("give a tracer its own span in a link to a request of a call made within another call's request", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // The inner client's transport keeps the current span within its request's span: the inner call's stand-in,
      // made over the outer call's.
      const inners: Array<Tracer.AnySpan> = []
      const innerTransport = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.map(Effect.currentSpan, (current) => {
            inners.push(current)
            return answerWith(request, { status: "ok" })
          }).pipe(Effect.orDie)
        )
      )
      // At a port of its own, so that its request's span is told from the outer one's.
      const inner = yield* XrioClient.make({ url: "http://127.0.0.1:2", key }).pipe(Effect.provide(innerTransport))
      // The outer client's transport calls the inner client as it prepares its request, and within its request's
      // span makes a span linked to the inner request's.
      const outerTransport = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.as(
            Effect.withSpan(Effect.void, "linked to the inner request", {
              root: true,
              links: inners.map((span) => ({ span, attributes: {} }))
            }),
            answerWith(request, { status: "ok" })
          )
        ).pipe(HttpClient.mapRequestEffect((request) => Effect.as(Effect.orDie(inner.health), request)))
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(outerTransport)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      const linked = spans.find((span) => span.name === "linked to the inner request")?.links[0]?.span
      assert.lengthOf(inners, 1)
      const own = spans.find((span) => span === linked)
      assert.deepStrictEqual(
        [own?.name, own?.attributes.get("server.port")],
        ["GET /v1/health", 2],
        "the inner request's"
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("name each request of calls made three deep, each within the next one's request, by its own route", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // Three clients, each at a port of its own: the outermost's transport calls the middle client as it prepares
      // its request, and the middle's calls the innermost, so that each request's span is asked of three, two and one
      // of the SDK's wrappers.
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
      const innermost = yield* XrioClient.make({ url: "http://127.0.0.1:3", key }).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
      )
      const callingFirst = (client: SdkClient) =>
        Layer.succeed(HttpClient.HttpClient)(
          answering.pipe(HttpClient.mapRequestEffect((request) => Effect.as(Effect.orDie(client.health), request)))
        )
      const middle = yield* XrioClient.make({ url: "http://127.0.0.1:2", key }).pipe(
        Effect.provide(callingFirst(innermost))
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(callingFirst(middle))),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      assert.deepStrictEqual(
        spans.filter((span) => span.kind === "client").map((span) => [
          span.name,
          span.attributes.get("url.path"),
          span.attributes.get("url.template"),
          span.attributes.get("server.port")
        ]).toSorted((a, b) => Number(a[3]) - Number(b[3])),
        [1, 2, 3].map((port) => ["GET /v1/health", "/v1/health", "/v1/health", port])
      )
    }).pipe(Effect.scoped, isolated))

  it.effect("give a tracer its own span in a link to another host's request made within a call made within another call's request", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // The inner call's transport sends a request to another host as it prepares its own, keeping the current span
      // within that request's span: the inner call's stand-in, which, being no span of the SDK's, it has the outer
      // call's tracer make, the outer call's stand-in over the tracer's own.
      const elsewhere: Array<Tracer.AnySpan> = []
      const other = HttpClient.make((request) =>
        Effect.map(Effect.currentSpan, (current) => {
          elsewhere.push(current)
          return answerWith(request, {})
        }).pipe(Effect.orDie)
      )
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
      const inner = yield* XrioClient.make({ url: "http://127.0.0.1:2", key }).pipe(
        Effect.provide(
          Layer.succeed(HttpClient.HttpClient)(
            answering.pipe(
              HttpClient.mapRequestEffect((request) =>
                Effect.as(Effect.orDie(other.get("https://other.test/page")), request)
              )
            )
          )
        )
      )
      // The outer call's transport calls the inner client as it prepares its request, and within its request's span
      // makes a span linked to the other host's request.
      const outerTransport = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.as(
            Effect.withSpan(Effect.void, "linked to the other host's request", {
              root: true,
              links: elsewhere.map((span) => ({ span, attributes: {} }))
            }),
            answerWith(request, { status: "ok" })
          )
        ).pipe(HttpClient.mapRequestEffect((request) => Effect.as(Effect.orDie(inner.health), request)))
      )
      yield* Effect.flatMap(
        XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(outerTransport)),
        (client) => client.health
      ).pipe(Effect.withTracer(tracer))
      assert.lengthOf(elsewhere, 1)
      const linked = spans.find((span) => span.name === "linked to the other host's request")?.links[0]?.span
      const own = spans.find((span) => span === linked)
      assert.deepStrictEqual([own?.name, own?.attributes.get("url.full")], ["GET", "https://other.test/page"])
    }).pipe(Effect.scoped, isolated))

  it.effect("make no request's span when the program's tracer refuses to make it, as Effect's client alone makes none", () =>
    Effect.gen(function*() {
      const answering = HttpClient.make((request) => Effect.succeed(answerWith(request, { status: "ok" })))
      // Without the SDK: the request fails, and no client span is made.
      const direct = refusingOnce()
      const plain = yield* Effect.exit(
        answering.get("http://127.0.0.1:1/v1/health").pipe(Effect.withTracer(direct.tracer))
      )
      assert.isTrue(Exit.isFailure(plain))
      assert.lengthOf(direct.spans.filter((span) => span.kind === "client"), 0)
      // Through the SDK: the same.
      const through = refusingOnce()
      const call = yield* Effect.exit(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
            Effect.provide(Layer.succeed(HttpClient.HttpClient)(answering))
          ),
          (client) => client.health
        ).pipe(Effect.withTracer(through.tracer))
      )
      assert.isTrue(Exit.isFailure(call))
      assert.lengthOf(through.spans.filter((span) => span.kind === "client"), 0)
      // The tracer's throw is in the call's failure once, as in Effect's client's alone: none comes of Effect's end of
      // the span, which the SDK does not let ask the tracer again.
      assert.strictEqual(tracerRefusals(call), tracerRefusals(plain))
      assert.strictEqual(tracerRefusals(plain), 1)
    }).pipe(Effect.scoped, isolated))

  it.effect("keep a link's attributes, an inherited getter's among them, where it gives a tracer its own span in it", () =>
    Effect.gen(function*() {
      const { spans, tracer } = recordingTracer()
      // A link whose attributes are a getter of its class's, as a tracer's own links can be.
      class Link implements Tracer.SpanLink {
        readonly span: Tracer.AnySpan
        constructor(span: Tracer.AnySpan) {
          this.span = span
        }
        get attributes() {
          return { "link.kind": "follows" }
        }
      }
      // A span the tracer made before the call, which the SDK did not make, and a link to it.
      const before = tracer.span({
        name: "made before the call",
        parent: Option.none(),
        annotations: Context.empty(),
        links: [],
        startTime: 0n,
        kind: "internal",
        root: true,
        sampled: true
      })
      const toBefore = new Link(before)
      // Within the request's span, a span made linked to the current one, one linked to it once made, and one linked
      // to the span made before the call.
      const transport = Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.gen(function*() {
            const current = yield* Effect.currentSpan
            yield* Effect.withSpan(Effect.void, "made linked", { root: true, links: [new Link(current)] })
            yield* Effect.withSpan(Effect.void, "linked before", { root: true, links: [toBefore] })
            yield* Effect.withSpan(
              Effect.flatMap(Effect.currentSpan, (late) => Effect.sync(() => late.addLinks([new Link(current)]))),
              "linked later",
              { root: true, kind: "client" }
            )
            return answerWith(request, { status: "ok" })
          }).pipe(Effect.orDie)
        )
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(transport)),
          (client) => client.health
        ).pipe(Effect.withTracer(tracer))
      )
      const route = spans.find((span) => span.name === "GET /v1/health")
      for (const name of ["made linked", "linked later"]) {
        const link = spans.find((span) => span.name === name)?.links[0]
        assert.deepStrictEqual([link?.span === route, link?.attributes], [true, { "link.kind": "follows" }], name)
      }
      // A link to a span the SDK did not make reaches the tracer with that span and the link's attributes.
      const linkedBefore = spans.find((span) => span.name === "linked before")?.links[0]
      assert.deepStrictEqual([linkedBefore?.span === before, linkedBefore?.attributes], [true, {
        "link.kind": "follows"
      }])
    }).pipe(Effect.scoped, isolated))

  it.live("take, within a call, a span of a request to the Engine's URL for its own, whoever sends it, and not a redirect away", () =>
    Effect.gen(function*() {
      // A limit, shown as it is: a request of another client to the Engine's own URL, made as the transport prepares
      // the SDK's, is the SDK's, and recorded without its URL.
      const engine = yield* traceRecorder
      const collector = yield* makeCollector()
      const callersOwn = `${engine.url}/elsewhere?token=CALLERSOWN`
      const preparing = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(
            HttpClient.mapRequestEffect((request) => Effect.as(Effect.orDie(client.get(callersOwn)), request))
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: engine.url, key }).pipe(Effect.provide(preparing)),
          (client) => client.health
        ).pipe(Effect.provide(telemetryTo(collector)))
      )
      const clientSpans = spansIn(collector).filter((span) => span.kind === clientSpan)
      assert.deepStrictEqual(clientSpans.map((span) => span.name).toSorted(), ["GET", "GET /v1/health"])
      assertNoneOf(collector, ["CALLERSOWN", "/elsewhere"])
      // The other half: a redirect that leaves the Engine's origin is not the SDK's, and is left as Effect made it.
      // Every header is recorded, none redacted: Effect's `followRedirects` takes the key off a hop to another origin.
      const away = yield* traceRecorder
      const awayCollector = yield* makeCollector()
      const server = createServer((_request, response) => {
        response.writeHead(307, { location: `${away.url}/moved/here?moved=AWAY` }).end()
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set())}`
      const following = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.followRedirects())
        })
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
      )
      yield* Effect.scoped(
        Effect.flatMap(XrioClient.make({ url, key }).pipe(Effect.provide(following)), (client) => client.health).pipe(
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provideService(Headers.CurrentRedactedNames, []),
          Effect.provide(telemetryTo(awayCollector))
        )
      )
      assertNoneOf(awayCollector, [key])
      const hops = spansIn(awayCollector).filter((span) => span.kind === clientSpan)
      assert.strictEqual(hops[0]?.name, "GET /v1/health")
      // Named and recorded as Effect's client and the caller's tracer would, its own path in it.
      assert.deepStrictEqual(
        [
          hops[1]?.name,
          attributeOf(hops[1], "url.path"),
          String(attributeOf(hops[1], "url.full")).startsWith(away.url)
        ],
        ["GET", "/moved/here", true]
      )
    }).pipe(Effect.scoped, isolated))

  it.live("take, within a call, a span of a request to the Engine's origin for its own whatever its path, so a redirect the transport follows within that origin records no key", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      // An Engine reached at a path below its origin, and a server in front of it that sends the request on to another
      // path of the same origin, which the transport follows. That request carries the key, since it goes to the same
      // server, and every header is recorded, none redacted.
      const carried: Array<string | undefined> = []
      const server = createServer((request, response) => {
        if (request.url?.startsWith("/elsewhere/") === true) carried.push(request.headers.authorization)
        if (request.url?.startsWith("/engine/") === true) {
          response.writeHead(307, { location: "/elsewhere/v1/health?moved=ELSEWHERESECRET" }).end()
          return
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ data: { status: "ok" }, meta: { requestId: "the stand-in's" } }))
      })
      const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
      const following = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.followRedirects())
        })
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
      )
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: `${origin}/engine`, key }).pipe(Effect.provide(following)),
          (client) => client.health
        ).pipe(
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provideService(Headers.CurrentRedactedNames, []),
          Effect.provide(telemetryTo(collector))
        )
      )
      const hops = spansIn(collector).filter((span) => span.kind === clientSpan)
      // The first is named by its route; the second, on the Engine's origin but under none of its routes, by its
      // method alone, with no path.
      assert.sameDeepMembers(
        hops.map((span) => [span.name, attributeOf(span, "url.path"), attributeOf(span, "url.full")]),
        [["GET /v1/health", "/v1/health", undefined], ["GET", undefined, undefined]]
      )
      assertNoneOf(collector, [key, "elsewhere", "ELSEWHERESECRET"])
      // What makes this the case: the hop within the origin carried the key.
      assert.deepStrictEqual(carried, [`Bearer ${key}`])
    }).pipe(Effect.scoped, isolated))

  it.live("name a redirect's next request by its route, with nothing of where it went, its Location included", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      // An Engine, or something before it, that sends the request on to a URL with a query, then answers it.
      let asked = 0
      const server = createServer((_request, response) => {
        asked += 1
        if (asked === 1) {
          response.writeHead(307, { location: "/v1/health?moved=REDIRECTSECRET" }).end()
          return
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ data: { status: "ok" }, meta: { requestId: "the stand-in's" } }))
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set())}`
      const following = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.followRedirects())
        })
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        // The runtime's fetch told not to follow the redirect, so that Effect's client follows it.
        Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ redirect: "manual" }))
      )
      yield* Effect.scoped(
        Effect.flatMap(XrioClient.make({ url, key }).pipe(Effect.provide(following)), (client) => client.health).pipe(
          // Every header recorded, `Location` among them, as a program may ask.
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
          Effect.provide(telemetryTo(collector))
        )
      )
      assert.strictEqual(asked, 2)
      const hops = spansIn(collector).filter((span) => span.name === "GET /v1/health" && span.kind === clientSpan)
      assert.lengthOf(hops, 2)
      assertNoneOf(collector, ["REDIRECTSECRET"])
    }).pipe(Effect.scoped, isolated))

  it.effect("trace a call that another call's request runs as the caller's switches say, its trace context sent or not", () =>
    Effect.gen(function*() {
      for (const off of [true, false]) {
        const collector = yield* makeCollector()
        const outer = yield* traceRecorder
        const inner = yield* traceRecorder
        yield* Effect.scoped(
          Effect.gen(function*() {
            const nested = yield* effectClient({ url: inner.url, key })
            // A transport that, as it prepares each request, makes a call of another client, with propagation off or on.
            const calling = Layer.effect(HttpClient.HttpClient)(
              Effect.gen(function*() {
                const client = yield* HttpClient.HttpClient
                return client.pipe(
                  HttpClient.mapRequestEffect((request) =>
                    // Off, by its own switch; on, by none, as the caller's context has it.
                    (off ? Effect.provideService(nested.health, Tracer.DisablePropagation, true) : nested.health).pipe(
                      Effect.orDie,
                      Effect.as(request)
                    )
                  )
                )
              })
            ).pipe(Layer.provide(FetchHttpClient.layer))
            const client = yield* XrioClient.make({ url: outer.url, key }).pipe(Effect.provide(calling))
            yield* client.health
          }).pipe(Effect.provide(telemetryTo(collector)))
        )
        assert.isString(outer.carried[0])
        assert.lengthOf(inner.carried, 1)
        // Off, none; on, the nested call's own, as a call outside the transport would send.
        if (off) assert.isUndefined(inner.carried[0], "off")
        else assert.isString(inner.carried[0], "on")
      }
    }).pipe(Effect.scoped, isolated))

  it.live("keep a transport's retries, preparing the request again, with a span for each attempt and its answer's status", () =>
    Effect.gen(function*() {
      // A transport whose preparing of the request fails once: its retry prepares it again, and sends it.
      const { carried, url } = yield* traceRecorder
      let preparations = 0
      const flaky = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(
            HttpClient.mapRequestEffect((request) => {
              preparations += 1
              return preparations === 1
                ? Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request, description: "not yet" })
                  })
                )
                : Effect.succeed(request)
            }),
            HttpClient.retry({ times: 1 })
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      const collector = yield* makeCollector()
      yield* Effect.scoped(
        Effect.flatMap(XrioClient.make({ url, key }).pipe(Effect.provide(flaky)), (client) => client.health).pipe(
          Effect.provide(telemetryTo(collector))
        )
      )
      assert.strictEqual(preparations, 2)
      assert.lengthOf(carried, 1)
      assert.isString(carried[0])
      assert.lengthOf(spansIn(collector).filter((span) => span.name === "GET /v1/health"), 1)

      // A transport that fails an answer of 400 or more, and tries once more: an Engine that answers 503, then 404.
      const answered: Array<number> = []
      const server = createServer((_request, response) => {
        const status = answered.length === 0 ? 503 : 404
        answered.push(status)
        response.writeHead(status, { "content-type": "application/json" })
        response.end("{}")
      })
      const refusing = `http://127.0.0.1:${yield* listen(server, new Set())}`
      const strict = Layer.effect(HttpClient.HttpClient)(
        Effect.gen(function*() {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.filterStatusOk, HttpClient.retry({ times: 1 }))
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))
      const strictCollector = yield* makeCollector()
      yield* Effect.scoped(
        Effect.flatMap(
          XrioClient.make({ url: refusing, key }).pipe(Effect.provide(strict)),
          (client) => Effect.flip(client.playbooks.show(secretSite))
        ).pipe(Effect.provide(telemetryTo(strictCollector)))
      )
      assert.deepStrictEqual(answered, [503, 404])
      const attempts = spansIn(strictCollector).filter((span) => span.name === "GET /v1/playbooks/{site}")
      // Each attempt's span is Effect's own, with its own answer's status.
      assert.deepStrictEqual(
        attempts.map((span) => [
          span.status?.message,
          attributeOf(span, "http.response.status_code"),
          attributeOf(span, "error.type"),
          attributeOf(span, "url.path")
        ]),
        [
          ["The Engine answered 503", 503, "503", "/v1/playbooks/{site}"],
          ["The Engine answered 404", 404, "404", "/v1/playbooks/{site}"]
        ]
      )
      assertNoneOf(strictCollector, [siteSecret])
    }).pipe(Effect.scoped, isolated))

  it.effect("end each of its spans at 0 with the tracer's timing off, as Effect ends its own", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const { url } = yield* traceRecorder
      yield* Effect.scoped(
        Effect.flatMap(
          effectClient({ url, key }),
          (client) => client.health.pipe(Effect.withSpan("untimed"), Effect.withTracerTiming(false))
        ).pipe(
          Effect.provide(telemetryTo(collector))
        )
      )
      const spans = spansIn(collector)
      const root = spans.find((span) => span.name === "untimed")
      const untimed = spans.filter((span) => span.traceId === root?.traceId && span.name !== "untimed")
      assert.includeMembers(untimed.map((span) => span.name), ["Calls.health", "GET /v1/health"])
      for (const span of untimed) assert.strictEqual(String(span.endTimeUnixNano), "0", span.name)
    }).pipe(Effect.scoped, isolated))

  // On the live clock: the call is interrupted once the stand-in holds its request, which it answers too late.
  it.live("end an interrupted call's spans as interrupted, not failed", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      let taken!: () => void
      const holding = new Promise<void>((resolve) => (taken = resolve))
      const late = createServer((_request, response) => {
        taken()
        setTimeout(() => {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data: { status: "ok" }, meta: { requestId: "late" } }))
        }, 2_000)
      })
      const lateUrl = `http://127.0.0.1:${yield* listen(late, new Set())}`
      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* effectClient({ url: lateUrl, key })
          const pending = yield* Effect.forkChild(client.health)
          yield* Effect.promise(() => holding)
          yield* Fiber.interrupt(pending)
        }).pipe(Effect.provide(telemetryTo(collector)))
      )
      // Effect's exporter marks an interrupted span so; neither span failed, nor holds a message.
      for (const name of ["Calls.health", "GET /v1/health"]) {
        const span = spansIn(collector).find((exported) => exported.name === name)
        assert.strictEqual(attributeOf(span, "effect.fiber.interrupted"), true, name)
        assert.deepStrictEqual([span?.status?.code === 2, span?.status?.message], [false, undefined], name)
      }
    }).pipe(Effect.scoped, isolated))

  it.live("end a follow's span with its own outcome: a defect, a refusal before sending and an interruption", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      // A transport whose request dies, as a program's own can.
      const dying = Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.die("the transport's own")))
      // A stand-in that holds a follow's request, and answers it too late.
      let taken!: () => void
      const holding = new Promise<void>((resolve) => (taken = resolve))
      const late = createServer((_request, response) => {
        taken()
        setTimeout(() => response.end(), 2_000)
      })
      const lateUrl = `http://127.0.0.1:${yield* listen(late, new Set())}`
      yield* Effect.scoped(
        Effect.gen(function*() {
          const dies = yield* XrioClient.make({ url: `http://127.0.0.1:${unusedPort}`, key }).pipe(
            Effect.provide(dying)
          )
          yield* Effect.exit(Stream.runDrain(dies.jobs.events("j1")).pipe(Effect.withSpan("dies")))
          const client = yield* effectClient({ url: lateUrl, key })
          yield* Effect.flip(Stream.runDrain(client.jobs.events("..")).pipe(Effect.withSpan("refused")))
          const pending = yield* Effect.forkChild(
            Stream.runDrain(client.jobs.events("j1")).pipe(Effect.withSpan("held"))
          )
          yield* Effect.promise(() => holding)
          yield* Fiber.interrupt(pending)
        }).pipe(Effect.provide(telemetryTo(collector)))
      )
      const spans = spansIn(collector)
      const followUnder = (name: string) => {
        const parent = spans.find((span) => span.name === name)
        return spans.find((span) => span.name === "Calls.jobEvents" && span.parentSpanId === parent?.spanId)
      }
      assert.strictEqual(followUnder("dies")?.status?.message, "The call ended with a defect")
      assert.strictEqual(followUnder("refused")?.status?.message, "The call was refused with InvalidRequest")
      assert.strictEqual(attributeOf(followUnder("held"), "effect.fiber.interrupted"), true)
    }).pipe(Effect.scoped, isolated))

  it.effect("name an IPv6 Engine's address without its brackets, as the semantic conventions write it", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      yield* Effect.scoped(
        Effect.flatMap(effectClient({ url: `http://[::1]:${unusedPort}`, key }), (client) => Effect.flip(client.health))
          .pipe(Effect.provide(telemetryTo(collector)))
      )
      const span = spansIn(collector).find((exported) => exported.name === "GET /v1/health")
      assert.strictEqual(attributeOf(span, "server.address"), "::1")
    }).pipe(Effect.scoped, isolated))

  it.effect("name none of a request's parameters in a span where the Engine cannot be reached, or answers what no Engine does", () =>
    Effect.gen(function*() {
      // An answer of the right status whose body no reading of the contract takes.
      const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ data: { unexpected: true } }))
      })
      const answering = `http://127.0.0.1:${yield* listen(server, new Set())}`
      for (
        const [url, expected] of [[`http://127.0.0.1:${unusedPort}`, "EngineUnreachable"], [
          answering,
          "UnexpectedResponse"
        ]] as const
      ) {
        const collector = yield* makeCollector()
        const failures = yield* Effect.scoped(
          Effect.gen(function*() {
            const client = yield* effectClient({ url, key })
            return [
              yield* Effect.flip(client.jobs.get(secretJob)),
              yield* Effect.flip(client.jobs.cancel(secretJob)),
              yield* Effect.flip(Stream.runCollect(client.jobs.events(secretJob))),
              yield* Effect.flip(client.jobs.pages(secretJob)),
              yield* Effect.flip(Stream.runCollect(client.jobs.everyPage(secretJob))),
              yield* Effect.flip(client.playbooks.show(secretSite)),
              yield* Effect.flip(client.playbooks.reset(secretSite))
            ]
          }).pipe(Effect.provide(telemetryTo(collector)))
        )
        for (const failure of failures) {
          assert.strictEqual(failure._tag, expected, url)
          // The error itself names the URL, for the caller to write where it chooses.
          assert.include(failure.message, url)
        }
        const spans = spansIn(collector)
        assert.include(spans.map((span) => span.name), "Calls.getJob")
        assert.include(
          spans.find((span) => span.name === "Calls.getJob")?.status?.message ?? "",
          `The call failed with ${expected}`
        )
        for (const name of ["Calls.jobPart", "Calls.everyJobPage"]) {
          assert.strictEqual(
            spans.find((span) => span.name === name)?.status?.message,
            `The call failed with ${expected}`,
            name
          )
        }
        // The request's own span names how it ended, and nothing of the request: no answer, or the answer's status.
        assert.strictEqual(
          spans.find((span) => span.name === "GET /v1/jobs/{id}")?.status?.message,
          expected === "EngineUnreachable" ? "No answer came" : undefined
        )
        assertNoneOf(collector, [jobSecret, siteSecret, "/v1/jobs/job-"])
      }
    }).pipe(Effect.scoped, isolated))

  it.effect("fail with EngineUnreachable where nothing listens, naming the URL", () =>
    Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const client = yield* effectClient({ url, key })
      const unreachable = yield* Effect.flip(client.health)
      assert.instanceOf(unreachable, EngineUnreachable)
      assert.include(unreachable.message, `${url}/v1/health`)
      assert.strictEqual(unreachable.reason, "nothing listens there (ECONNREFUSED)")
      const rejected = yield* rejection(async () => (await createClient({ url, key })).jobs.get("j1"))
      assert.instanceOf(rejected, EngineUnreachable)
      assert.include(rejected instanceof EngineUnreachable ? rejected.url : "", `${url}/v1/jobs/j1`)
    }))

  it.effect("fail with UnexpectedResponse for an answer the contract does not describe, and EngineUnreachable for one cut", () =>
    Effect.gen(function*() {
      // Something else at the URL: it answers every request with its own JSON.
      const server: Server = createServer((request, response) => {
        if (request.url === "/v1/jobs/gone-cut" || request.url === "/v1/jobs/gone-malformed") {
          // A refusal at a status the operation declares: cut as it is read, or whole but lacking its message.
          response.writeHead(404, { "content-type": "application/json" })
          if (request.url === "/v1/jobs/gone-cut") {
            response.write(`{"error":{"type":"not_found"`)
            setTimeout(() => response.socket?.destroy(), 200)
            return
          }
          response.end(JSON.stringify({ error: { type: "not_found", retryable: false } }))
          return
        }
        response.writeHead(request.url === "/v1/jobs/j1" ? 418 : 200, { "content-type": "application/json" })
        if (request.url === "/v1/jobs/cut") {
          // Half of a Batch, and then the connection cut, once the client has had time to read it.
          response.write(`{"data":{"id":"cut","status":"running"`)
          setTimeout(() => response.socket?.destroy(), 200)
          return
        }
        if (request.url === "/v1/jobs/broken") {
          response.end("{")
          return
        }
        if (request.url === "/v1/fetch") {
          // A page's forbidden_target without the URL that error holds.
          const page = {
            url: "http://10.0.0.1/",
            status: "failed",
            error: { type: "forbidden_target", message: "m", retryable: false }
          }
          response.end(JSON.stringify({ data: { pages: [page] }, meta: { requestId: "r1" } }))
          return
        }
        response.end(JSON.stringify(request.url === "/v1/health" ? { healthy: true } : { error: "teapot" }))
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set<Socket>())}`
      const client = yield* effectClient({ url, key })
      const health = yield* Effect.flip(client.health)
      assert.instanceOf(health, UnexpectedResponse)
      assert.strictEqual(health instanceof UnexpectedResponse ? health.status : 0, 200)
      const other = yield* Effect.flip(client.jobs.get("j1"))
      assert.deepStrictEqual(other instanceof UnexpectedResponse ? [other.status, other.url] : [], [
        418,
        `${url}/v1/jobs/j1`
      ])
      const rejected = yield* rejection(async () => (await createClient({ url, key })).health())
      assert.instanceOf(rejected, UnexpectedResponse)

      // A body cut as it is read is no answer; a whole one that is not JSON is one the contract does not describe.
      const cut = yield* Effect.flip(client.jobs.get("cut"))
      assert.instanceOf(cut, EngineUnreachable)
      assert.instanceOf(
        yield* rejection(async () => (await createClient({ url, key })).jobs.get("cut")),
        EngineUnreachable
      )
      const goneCut = yield* Effect.flip(client.jobs.get("gone-cut"))
      assert.instanceOf(goneCut, EngineUnreachable)
      const goneMalformed = yield* Effect.flip(client.jobs.get("gone-malformed"))
      assert.deepStrictEqual(goneMalformed instanceof UnexpectedResponse ? goneMalformed.status : 0, 404)
      assert.include(goneMalformed.message, "message")
      const broken = yield* Effect.flip(client.jobs.get("broken"))
      assert.deepStrictEqual(broken instanceof UnexpectedResponse ? broken.status : 0, 200)
      const page = yield* Effect.flip(client.fetchUrls({ urls: ["http://10.0.0.1/"] }))
      assert.instanceOf(page, UnexpectedResponse)
      assert.include(page.message, "pages[0]: its forbidden_target error does not decode")
    }).pipe(Effect.scoped))

  it.live("end a Batch's events with its end, and fail those the Engine ends sooner, or cuts, as unreachable", () =>
    Effect.gen(function*() {
      // A stand-in of an Engine, in the REST API's wire format. Each Batch has its events. A follow is sent those
      // after its Last-Event-ID, or, at or past the Batch's `batchEnded`, that end again under its own id, as the
      // Engine does. Then its stream is ended, cut once the client has had time to read them, or held open. A read
      // of the Batch says `status`, and the stand-in records when a client closes a stream.
      const batches: Record<
        string,
        {
          status: string
          events: ReadonlyArray<{ readonly type: string; readonly sequence: number; readonly [field: string]: unknown }>
          ending: "end" | "cut" | "hold"
        }
      > = {
        early: { status: "running", events: [pageEnded(1)], ending: "end" },
        none: { status: "running", events: [], ending: "end" },
        lost: { status: "completed", events: [], ending: "end" },
        ended: { status: "completed", events: [pageEnded(1), batchEnded(2)], ending: "end" },
        cut: { status: "running", events: [pageEnded(1)], ending: "cut" },
        held: { status: "completed", events: [pageEnded(1), batchEnded(2)], ending: "hold" },
        open: { status: "running", events: [pageEnded(1)], ending: "hold" },
        json: { status: "running", events: [], ending: "end" },
        "json-held": { status: "running", events: [], ending: "hold" },
        misnamed: { status: "running", events: [{ ...batchEnded(1), name: "batchWaiting" }], ending: "end" },
        renumbered: { status: "running", events: [{ ...pageEnded(2), id: "1" }], ending: "end" },
        lacking: {
          status: "running",
          events: [{
            ...pageEnded(1),
            page: { ...failedPage, error: { type: "timeout", message: "m", retryable: true } }
          }],
          ending: "end"
        }
      }
      const closed: Array<string> = []
      // Each follow's Last-Event-ID, as the stand-in received it, or `undefined` when a follow sent none.
      const cursors: Array<string | undefined> = []
      const server: Server = createServer((request, response) => {
        const [, , , id = "", events] = (request.url ?? "").split("/")
        const batch = batches[id]
        if (batch === undefined) {
          response.writeHead(500).end()
          return
        }
        if (id === "json-held" && events !== undefined) {
          request.socket.once("close", () => closed.push(id))
          response.writeHead(200, { "content-type": "application/json" })
          response.write(`{"data":`)
          return
        }
        if (events === undefined || id === "json") {
          const pages = { total: 1, queued: 0, running: 1, succeeded: 0, failed: 0, cancelled: 0 }
          const data = { kind: "batch", id, status: batch.status, submittedAt: "2026-11-27T00:00:00.000Z", pages }
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data, meta: { requestId: "r1" } }))
          return
        }
        request.socket.once("close", () => closed.push(id))
        const cursor = request.headers["last-event-id"]
        cursors.push(Array.isArray(cursor) ? cursor.join(",") : cursor)
        const after = Number(cursor ?? "0")
        response.writeHead(200, { "content-type": "text/event-stream" })
        const end = batch.events.find(({ type }) => type === "batchEnded")
        const sent = end !== undefined && after >= end.sequence
          ? [end]
          : batch.events.filter(({ sequence }) => sequence > after)
        for (const { id: written, name, ...event } of sent) {
          const data = JSON.stringify({ data: event, meta: { requestId: "r2" } })
          const eventId = typeof written === "string" ? written : String(event.sequence)
          response.write(`id: ${eventId}\nevent: ${typeof name === "string" ? name : event.type}\ndata: ${data}\n\n`)
        }
        if (batch.ending === "end") response.end()
        if (batch.ending === "cut") setTimeout(() => response.socket?.destroy(), 200)
      })
      const url = `http://127.0.0.1:${yield* listen(server, new Set<Socket>())}`
      const client = yield* effectClient({ url, key })
      const promised = yield* Effect.promise(() => createClient({ url, key }))
      /** The events a follow gave, and how it ended: `undefined` for an end, or its failure. */
      const followed = (id: string, after?: number) =>
        Effect.gen(function*() {
          const given: Array<number> = []
          const exit = yield* Effect.exit(
            Stream.runForEach(
              client.jobs.events(id, after === undefined ? {} : { after }),
              (event) => Effect.sync(() => given.push(event.data.sequence))
            )
          )
          return { given, failure: exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined }
        })
      /** The sequences of the events a follow through the Promise client gave. */
      const promisedFollowed = (id: string, after?: number) =>
        Effect.promise(() => collected(promised.jobs.events(id, after === undefined ? {} : { after }))).pipe(
          Effect.map((events) => events.map((event) => event.data.sequence))
        )

      // Ended with the Batch's end, whether or not the Engine closes the stream, and a follow at or past the Batch's
      // last event with that end again. Both clients are checked, and each sends its `after` as Last-Event-ID, or no
      // Last-Event-ID when it has no `after`.
      for (
        const [id, after, given] of [
          ["ended", undefined, [1, 2]],
          ["held", undefined, [1, 2]],
          ["ended", 1, [2]],
          ["ended", 2, [2]],
          ["ended", 5, [2]],
          ["held", 1, [2]],
          ["held", 2, [2]],
          ["held", 5, [2]]
        ] as const
      ) {
        cursors.length = 0
        const result = yield* followed(id, after)
        assert.deepStrictEqual(result, { given: [...given], failure: undefined }, `Effect, ${id} after ${after}`)
        assert.deepStrictEqual(yield* promisedFollowed(id, after), [...given], `Promise, ${id} after ${after}`)
        const expectedCursor = after === undefined ? undefined : String(after)
        assert.deepStrictEqual(cursors, [expectedCursor, expectedCursor], `the cursors sent, ${id} after ${after}`)
      }
      // Every other end fails, naming where to follow again from: a stream the Engine ended or cut after an event,
      // one with no event though the caller asked from the first, and one with none after an event before the end.
      // It says what did not come, not that the Batch has not ended: `lost`'s Batch has, and its end was not given.
      const notCome = "its events ended before its end, a batchEnded or a jobEnded, or a failed event came"
      for (
        const [id, after, given, reason] of [
          ["early", undefined, [1], `${notCome}, after the event numbered 1: follow it again after it`],
          ["cut", undefined, [1], "the connection"],
          ["none", undefined, [], `${notCome}, and before any event: follow it again`],
          ["lost", undefined, [], `${notCome}, and before any event: follow it again`],
          ["none", 4, [], `${notCome}, after the event numbered 4: follow it again after it`]
        ] as const
      ) {
        const result = yield* followed(id, after)
        assert.deepStrictEqual(result.given, [...given], `${id} after ${after}`)
        assert.instanceOf(result.failure, EngineUnreachable, `${id} after ${after}`)
        assert.include(result.failure instanceof Error ? result.failure.message : "", reason, `${id} after ${after}`)
      }
      // An event whose name or id is not its payload's, or whose failed page lacks what its error holds.
      for (
        const [id, reason] of [
          ["json", "it is application/json, not server-sent events"],
          ["misnamed", "named batchWaiting holds the batchEnded numbered 1"],
          ["renumbered", "its event 1 named pageEnded holds the pageEnded numbered 2"],
          ["lacking", "the event numbered 1: its timeout error does not decode"]
        ] as const
      ) {
        const result = yield* followed(id)
        assert.deepStrictEqual(result.given, [], id)
        assert.instanceOf(result.failure, UnexpectedResponse, id)
        assert.include(result.failure instanceof Error ? result.failure.message : "", reason, id)
      }
      assert.instanceOf(yield* rejection(() => collected(promised.jobs.events("early"))), EngineUnreachable)
      const lost = yield* rejection(() => collected(promised.jobs.events("lost")))
      assert.instanceOf(lost, EngineUnreachable)
      assert.include(lost instanceof Error ? lost.message : "", `${notCome}, and before any event: follow it again`)

      // A loop that stops reading closes the stream's connection, as taking the first event alone does.
      yield* Effect.promise(async () => {
        for await (const event of promised.jobs.events("open")) {
          if (event.data.sequence === 1) break
        }
      })
      yield* Stream.runHead(client.jobs.events("open"))
      yield* eventually(() => closed.filter((id) => id === "open").length === 2)

      // An answer that is not events, held open, is refused, and its connection closed.
      const held = yield* followed("json-held")
      assert.instanceOf(held.failure, UnexpectedResponse)
      yield* eventually(() => closed.includes("json-held"))
      assert.strictEqual(closed.filter((id) => id === "open").length, 2)
    }).pipe(Effect.scoped))

  it.effect("refuse a key file that holds no key, or is not a file, naming it and never what it holds", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const url = `http://127.0.0.1:${unusedPort}`
      const notAKey = "not-a-key-but-a-secret-of-the-users"
      const holdsNone = yield* stateDirectoryWith(notAKey)
      const missing = yield* openedStateDirectory
      const directory = yield* openedStateDirectory
      yield* fileSystem.makeDirectory(join(directory, "engine.key"))
      for (
        const [stateDirectory, reason] of [
          [holdsNone, "it holds no key"],
          [missing, "there is no such file"],
          [directory, "it is not a file"]
        ] as const
      ) {
        const refused = yield* Effect.flip(effectClient({ url, stateDirectory }))
        assert.instanceOf(refused, KeyUnavailable)
        assert.strictEqual(refused.path, join(stateDirectory, "engine.key"))
        assert.include(refused.message, reason)
        const rejected = yield* rejection(() => createClient({ url, stateDirectory }))
        assert.instanceOf(rejected, KeyUnavailable)
        for (const shown of [refused.message, inspect(refused), JSON.stringify(refused), String(rejected)]) {
          assert.notInclude(shown, notAKey)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("show no key in a client, a failure or a log line of it", () => {
    const logged: Array<string> = []
    // Each line as Effect formats it, with its annotations, and its message and cause, which Effect passes apart
    // from the message when a cause is logged.
    const capture = Logger.layer([
      Logger.make((options) =>
        logged.push(Logger.formatSimple.log(options), inspect([options.message, options.cause], { depth: 10 }))
      )
    ])
    return Effect.gen(function*() {
      const url = `http://127.0.0.1:${unusedPort}`
      const stateDirectory = yield* stateDirectoryWith(key)
      for (const options of [{ url, key }, { url, stateDirectory }]) {
        const client = yield* effectClient(options)
        const failure = yield* Effect.flip(client.fetch(forbidden).pipe(Effect.tapCause(Effect.logError)))
        const promised = yield* Effect.promise(() => createClient(options))
        const rejected = yield* rejection(() => promised.fetch(forbidden))
        for (
          const shown of [
            inspect(client, { depth: 10 }),
            inspect(promised, { depth: 10 }),
            inspect(failure, { depth: 10 }),
            JSON.stringify(failure),
            inspect(rejected, { depth: 10 })
          ]
        ) {
          assert.notInclude(shown, key)
        }
      }
      assert.isNotEmpty(logged)
      for (const line of logged) assert.notInclude(line, key)
    }).pipe(Effect.provide(capture), Effect.scoped, Effect.provide(NodeServices.layer))
  })

  it.effect("look for the key file where xrio serve writes it, by its name in the state directory xrio serve finds", () =>
    Effect.gen(function*() {
      assert.strictEqual(SdkKeyFile.fileName, KeyFile.fileName)
      for (
        const [platform, home, env] of [
          ["linux", "/home/u", {}],
          ["linux", "/home/u", { XDG_DATA_HOME: "/srv/data" }],
          ["linux", "/home/u", { XDG_DATA_HOME: "" }],
          ["linux", "/home/u", { XDG_DATA_HOME: "data" }],
          ["linux", "/home/u", { XDG_DATA_HOME: "/work/link/.." }],
          ["linux", "/work/link/..", {}],
          ["linux", "/", {}],
          ["linux", "/home/u", { XDG_DATA_HOME: "/srv/data/" }],
          ["linux", "home", {}],
          ["linux", "", {}],
          ["linux", "home", { XDG_DATA_HOME: "/srv/data" }],
          ["linux", "/home/\uFFFD", {}],
          ["linux", "/home/u", { XDG_DATA_HOME: "/srv/\uFFFD" }],
          ["darwin", "/Users/u", {}],
          ["darwin", "/Users/u", { XDG_DATA_HOME: "/srv/data" }],
          ["darwin", "Users", {}],
          ["linux", "/home/\u0000", {}],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/state" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/link/../state" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\uFFFD" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\u0000" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\uD800" }],
          ["linux", "/home/u", { XRIO_STATE_DIRECTORY: "/srv/\u{1F600}" }],
          ["darwin", "/Users/u", { XRIO_STATE_DIRECTORY: "/srv/state" }]
        ] as const
      ) {
        // Where xrio serve keeps its state, or that it refuses to start, and so writes no key file: the directory
        // XRIO_STATE_DIRECTORY names, or its default, each only where it takes the path.
        const named = "XRIO_STATE_DIRECTORY" in env ? env.XRIO_STATE_DIRECTORY : ""
        const folder = named === ""
          ? yield* Folders.defaultStateDirectory(platform, home).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
            Effect.map(Option.some),
            Effect.catchTag(["RelativeHome", "UnreadableFolder"], () => Effect.succeed(Option.none()))
          )
          : Option.some(named)
        const served = Option.filter(folder, takenAsPath)
        const read = SdkKeyFile.defaultStateDirectory({ platform, home, env })
        assert.deepStrictEqual(
          Result.isSuccess(read) ? Option.some(read.success) : Option.none(),
          served,
          JSON.stringify([platform, home, env])
        )
      }
    }))

  // Windows keeps no such mode, and gives every file the same uid; there the Engine judges an access list.
  it.effect.skipIf(process.platform === "win32")(
    "refuse a key file for its owner or its mode exactly where the Engine refuses it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
        const file = join(stateDirectory, KeyFile.fileName)
        yield* fileSystem.writeFileString(file, `${key}\n`, { mode: 0o600 })
        const uid = process.geteuid?.() ?? 0
        // Every mode, read by this file's own user and as if by another, through each reader.
        for (const owner of [uid, uid + 1]) {
          for (let mode = 0; mode <= 0o777; mode++) {
            yield* fileSystem.chmod(file, mode)
            const engine = yield* takenBy(KeyFile.read(stateDirectory, { owner }))
            const sdk = yield* takenBy(SdkKeyFile.read(stateDirectory, { owner }))
            assert.strictEqual(sdk, engine, `owner ${owner}, mode ${mode.toString(8).padStart(4, "0")}`)
          }
        }
        // And the two agree on taking one: a check that refused every file would agree too.
        yield* fileSystem.chmod(file, 0o600)
        assert.isTrue(yield* takenBy(SdkKeyFile.read(stateDirectory, { owner: uid })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it("bound a key file and hold its key to the contract's one form, as the Engine does", () => {
    // The key file's bound and the form of a key are the contract's, for the SDK as for the Engine, so a file too long,
    // or a key outside the form, that one refuses the other refuses.
    assert.strictEqual(SdkKeyFile.maxKeyFileBytes, KeyFile.maxKeyFileBytes)
    assert.strictEqual(SdkKeyFile.Key, KeyFile.Key)
    assert.isFalse(Schema.is(SdkKeyFile.Key)("a".repeat(43)))
  })
})

describe("The SDK's clients' Search", () => {
  // Through the Engine's own listener on loopback, on an Engine whose Searches read a stand-in's results pages.
  layer(listening.pipe(Layer.provideMerge(searchingEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("answer a Search with its results and the backend that answered, through both clients", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const request = { query: "rivers", limit: 2, backend: "bing" } as const
        for (const found of [yield* client.search(request), yield* Effect.promise(() => promised.search(request))]) {
          assert.deepStrictEqual(found.data.results.map((result) => result.url), [
            "https://example.com/rivers/1",
            "https://example.com/rivers/2"
          ])
          assert.strictEqual(found.meta.backend, "bing")
          assert.isNotEmpty(found.meta.requestId)
        }
      }))

    it.effect("fail with blocked for a results page the site refused, and reject with its type and status", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const request = { query: refusedQuery, backend: "bing" } as const
        const refused = yield* Effect.flip((yield* effectClient({ url, key })).search(request))
        assert.strictEqual(refused._tag, "Blocked")
        const rejected = yield* rejection(async () => (await createClient({ url, key })).search(request))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.message] : [],
          ["blocked", 502, refused.message]
        )
      }))

    it.effect("refuse a Search with a field it does not take before sending it, through both clients", () =>
      Effect.gen(function*() {
        // A client of no Engine at all: the refusal comes before anything is sent.
        const url = `http://127.0.0.1:${unusedPort}`
        // As a program without types would send it.
        const misspelled = { query: "rivers", limt: 5 }
        const refused = yield* Effect.flip((yield* effectClient({ url, key })).search(misspelled))
        assert.strictEqual(refused._tag, "InvalidRequest")
        const rejected = yield* rejection(async () => (await createClient({ url, key })).search(misspelled))
        assert.deepStrictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }))
  })
})

describe("The SDK's clients' Map", () => {
  // Through the Engine's own listener on loopback, on an Engine whose Maps read a stand-in's Sites.
  layer(listening.pipe(Layer.provideMerge(mappingEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("answer a Map with the URLs it found and what ended it, through both clients", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const client = yield* effectClient({ url, key })
        const promised = yield* Effect.promise(() => createClient({ url, key }))
        const request = { url: `${mappedSite}/`, sources: "sitemaps" } as const
        for (const found of [yield* client.map(request), yield* Effect.promise(() => promised.map(request))]) {
          assert.deepStrictEqual(found.data.urls.map((entry) => [entry.url, entry.foundBy]), [
            [`${mappedSite}/`, "start"],
            [`${mappedSite}/a`, "sitemap"],
            [`${mappedSite}/b`, "sitemap"]
          ])
          assert.strictEqual(found.data.ended, "complete")
          assert.isNotEmpty(found.meta.requestId)
        }
      }))

    it.effect("fail with blocked for a start page the site refused, and reject with its type and status", () =>
      Effect.gen(function*() {
        const url = yield* listenerUrl
        const request = { url: `${refusedSite}/` }
        const refused = yield* Effect.flip((yield* effectClient({ url, key })).map(request))
        assert.strictEqual(refused._tag, "Blocked")
        const rejected = yield* rejection(async () => (await createClient({ url, key })).map(request))
        assert.deepStrictEqual(
          rejected instanceof XrioApiError ? [rejected.type, rejected.status, rejected.message] : [],
          ["blocked", 502, refused.message]
        )
      }))

    it.effect("refuse a Map with a field it does not take before sending it, through both clients", () =>
      Effect.gen(function*() {
        // A client of no Engine at all: the refusal comes before anything is sent.
        const url = `http://127.0.0.1:${unusedPort}`
        // As a program without types would send it.
        const misspelled = { url: `${mappedSite}/`, limt: 5 }
        const refused = yield* Effect.flip((yield* effectClient({ url, key })).map(misspelled))
        assert.strictEqual(refused._tag, "InvalidRequest")
        const rejected = yield* rejection(async () => (await createClient({ url, key })).map(misspelled))
        assert.deepStrictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }))
  })
})
