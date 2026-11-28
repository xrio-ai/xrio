// SPDX-License-Identifier: MIT
/**
 * The Promise client of an Engine, for programs without Effect: each
 * operation of its REST API as a Promise of its result as JSON, of the
 * contract's types as a client reads them, open to a newer Engine, or a
 * rejection with the error the Engine answered with.
 *
 * @module
 */
import type { XrioError } from "@xrio/contract"
import { Cause, Context, Effect, Exit, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as Calls from "./Calls.ts"
import {
  type EngineUnreachable,
  type InvalidOptions,
  type KeyUnavailable,
  report,
  reportOf,
  type UnexpectedResponse,
  type UnknownError,
  XrioApiError
} from "./ClientError.ts"
import type { Options } from "./Options.ts"
import {
  ReadBatchEventResponse,
  ReadBatchResponse,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  ReadPlaybookResetResponse,
  ReadPlaybookResponse
} from "./Reading.ts"
import type { BatchRequest, FetchRequest, FetchUrlsRequest } from "./Requests.ts"

export type { BatchRequest, FetchRequest, FetchUrlsRequest } from "./Requests.ts"
/** The answer to a health request, as JSON. */
export type HealthResult = typeof ReadHealthResponse.Encoded
/** A Fetch of one URL's result, as JSON. */
export type FetchResult = typeof ReadFetchResponse.Encoded
/** A Fetch of several URLs' result, as JSON. */
export type FetchUrlsResult = typeof ReadFetchUrlsResponse.Encoded
/** The answer to a request about a Batch, as JSON. */
export type BatchResult = typeof ReadBatchResponse.Encoded
/** A Batch's event, as its stream carries it, as JSON. */
export type BatchEvent = typeof ReadBatchEventResponse.Encoded
/** The answer to a read of a Site's Playbook, as JSON. */
export type PlaybookResult = typeof ReadPlaybookResponse.Encoded
/** The answer to a reset of a Site's Playbook, as JSON. */
export type PlaybookResetResult = typeof ReadPlaybookResetResponse.Encoded

/** What a Promise of the client rejects with. */
export type Rejection = XrioApiError | EngineUnreachable | UnexpectedResponse

/** What each call takes beside its request. */
export interface CallOptions {
  /** Stops waiting for the answer: the call rejects with the signal's reason, and the request's connection closes. */
  readonly signal?: AbortSignal
}

/**
 * A client of one Engine, for programs without Effect. A request and its
 * result are JSON as the REST API carries them, of the contract's types as
 * a client reads them, open to a newer Engine.
 * Each request carries the client's key, is checked first as the Engine
 * checks it, so that one with a field its operation does not take is
 * refused with an `XrioApiError` of type `invalid_request` before anything
 * is sent, is sent as the caller wrote it, with no default filled in, which
 * the Engine applies, and rejects with an `XrioApiError` for the Engine's error, or with
 * `EngineUnreachable` or `UnexpectedResponse`.
 */
export interface Client {
  /** The Engine's health: it is running and takes requests. */
  health(options?: CallOptions): Promise<HealthResult>
  /** Fetches one URL, and answers with its content, or rejects with the error its Fetch ended with. */
  fetch(request: FetchRequest, options?: CallOptions): Promise<FetchResult>
  /**
   * Fetches several URLs, up to `maxFetchUrls`, and answers with each one's
   * content or error: one page's failure leaves the others' results. What
   * every page shares and none could be fetched with, as a country no
   * Session can leave from, refuses the request as a whole with
   * `InvalidRequest`.
   */
  fetchUrls(request: FetchUrlsRequest, options?: CallOptions): Promise<FetchUrlsResult>
  /** Batch, a job of many URLs, which the Engine runs apart from the request that submits it. */
  readonly batch: {
    /** Submits a Batch, and answers with it as it was queued, at once. */
    submit(request: BatchRequest, options?: CallOptions): Promise<BatchResult>
    /** A Batch, and how many of its pages are where. */
    get(id: string, options?: CallOptions): Promise<BatchResult>
    /**
     * A Batch's progress, the events recorded first and then each as it
     * happens, until the Batch ends: those after the event numbered `after`,
     * or from the first without it. It ends with the Batch's `batchEnded`; an
     * Engine that ends it sooner, as by stopping, makes it throw
     * `EngineUnreachable`, after which it can be followed again after the
     * last event it gave. A follow at or past an ended Batch's last event, its
     * `batchEnded`, is given that `batchEnded` again, and ends there. An
     * error the Engine reports on the stream carries the stream's own status,
     * 200. Leaving the loop that reads them closes the request's connection,
     * as the signal does.
     */
    events(id: string, options?: CallOptions & { readonly after?: number }): AsyncIterable<BatchEvent>
    /** Cancels a Batch, and answers with it as it then stands. */
    cancel(id: string, options?: CallOptions): Promise<BatchResult>
  }
  /**
   * The Playbooks: what the Engine has learned works for each Site, from its
   * own attempts there. A Site is a registrable domain, such as
   * `example.com`, or a host with none, such as an IP address; a host inside
   * a Site is refused with an `XrioApiError` of type `invalid_request`,
   * which names its Site.
   */
  readonly playbooks: {
    /** A Site's Playbook; one the Engine has no attempts at has no Modes. */
    show(site: string, options?: CallOptions): Promise<PlaybookResult>
    /**
     * Forgets a Site's attempts, so that its Playbook is learned again from
     * scratch, and answers with how many there were, 0 for none; a Mode the
     * Engine's settings pin the Site to stays. Beside another Engine that
     * holds the database's write lock at that moment, an attempt recorded
     * just before the reset can land after it.
     */
    reset(site: string, options?: CallOptions): Promise<PlaybookResetResult>
  }
}

/** The Engine's refusal as the Promise client rejects with it, the report its response gave. */
const apiError = ({ body, status }: Calls.Refused): XrioApiError => new XrioApiError(reportOf(body, status))

/** A call whose result is JSON, as `schema` encodes it. */
const encoded = <S extends Schema.Top & { readonly EncodingServices: never }>(schema: S) => {
  const encode = Schema.encodeSync(schema)
  return <E extends XrioError>(effect: Effect.Effect<S["Type"], Calls.CallFailure<E>>) =>
    Effect.map(effect, (value) => encode(value))
}

/** A call's failure as the Promise client rejects: the Engine's refusal as an `XrioApiError`, any other as it is. */
const rejectionOf = <E extends XrioError>(failure: Calls.CallFailure<E>): Rejection =>
  failure._tag === "Refused" ? apiError(failure) : failure._tag === "UnknownError" ? unknownApiError(failure) : failure

/** An error this client does not know, as the Promise client rejects with it: an `XrioApiError` of the same report. */
const unknownApiError = (error: UnknownError): XrioApiError => new XrioApiError(report(error))

/**
 * Runs `effect` for a call, with `options.signal` able to stop it: its
 * result, or a rejection with its failure (`rejectionOf`), the signal's
 * reason when the signal stopped it, or the defect that ended it.
 */
const run = async <A, E extends XrioError>(
  effect: Effect.Effect<A, Calls.CallFailure<E>>,
  options: CallOptions = {}
): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect, options.signal === undefined ? {} : { signal: options.signal })
  if (Exit.isSuccess(exit)) return exit.value
  const failure = Cause.findErrorOption(exit.cause)
  if (failure._tag === "Some") throw rejectionOf(failure.value)
  if (options.signal?.aborted === true && Cause.hasInterruptsOnly(exit.cause)) throw options.signal.reason
  throw Cause.squash(exit.cause)
}

/** An effect that fails with the signal's reason once `signal` aborts, or never ends without one. */
const abortedBy = (signal: AbortSignal | undefined) =>
  signal === undefined
    ? Effect.never
    : Effect.callback<never, unknown>((resume) => {
      const abort = () => resume(Effect.fail(signal.reason))
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
      return Effect.sync(() => signal.removeEventListener("abort", abort))
    })

/**
 * A client of the Engine at `options.url`, through the runtime's own
 * `fetch`. Its options are checked and its key read as it is made, from
 * the key file when none is given and the URL is on this machine's
 * loopback: it rejects with `InvalidOptions` for a URL, a key or a state
 * directory that cannot be used, or a state directory that cannot be found,
 * and with `KeyUnavailable` when the key file cannot be read, holds
 * no key, or would be sent off the machine.
 */
export const createClient = async (options: Options): Promise<Client> => {
  const made = await Effect.runPromiseExit(
    Effect.flatMap(HttpClient.HttpClient, (httpClient) => Calls.make(httpClient, options)).pipe(
      Effect.provide(FetchHttpClient.layer)
    )
  )
  if (Exit.isFailure(made)) {
    const failure = Cause.findErrorOption(made.cause)
    throw failure._tag === "Some" ? (failure.value satisfies InvalidOptions | KeyUnavailable) : Cause.squash(made.cause)
  }
  const calls = made.value
  const health = encoded(ReadHealthResponse)
  const fetchResult = encoded(ReadFetchResponse)
  const fetchUrlsResult = encoded(ReadFetchUrlsResponse)
  const batch = encoded(ReadBatchResponse)
  const event = Schema.encodeSync(ReadBatchEventResponse)
  const playbook = encoded(ReadPlaybookResponse)
  const playbookReset = encoded(ReadPlaybookResetResponse)
  return {
    health: (call) => run(health(calls.health), call),
    fetch: (request, call) => run(fetchResult(calls.fetch(request)), call),
    fetchUrls: (request, call) => run(fetchUrlsResult(calls.fetchUrls(request)), call),
    batch: {
      submit: (request, call) => run(batch(calls.submitBatch(request)), call),
      get: (id, call) => run(batch(calls.getBatch(id)), call),
      events: (id, { after, signal } = {}) =>
        calls.batchEvents(id, after === undefined ? {} : { after }).pipe(
          Stream.map((value) => event(value)),
          Stream.mapError(rejectionOf),
          Stream.interruptWhen(abortedBy(signal)),
          Stream.toAsyncIterableWith(Context.empty())
        ),
      cancel: (id, call) => run(batch(calls.cancelBatch(id)), call)
    },
    playbooks: {
      show: (site, call) => run(playbook(calls.showPlaybook(site)), call),
      reset: (site, call) => run(playbookReset(calls.resetPlaybook(site)), call)
    }
  }
}
