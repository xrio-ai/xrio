// SPDX-License-Identifier: MIT
/**
 * The Effect client of an Engine: each operation of its REST API as an
 * Effect, whose result is the contract's answer as a client reads it, open
 * to a newer Engine (`Reading`), and whose failure is the contract's error
 * the Engine answered with, an error this client does not know, or one of
 * the client's own.
 *
 * @module
 */
import type { XrioError } from "@xrio/contract"
import { Context, Effect, Layer, Stream } from "effect"
import { HttpClient } from "effect/http"
import * as Calls from "./Calls.ts"
import type { EngineUnreachable, UnexpectedResponse, UnknownError } from "./ClientError.ts"
import type { Options } from "./Options.ts"
import type {
  ReadBatchEventResponse,
  ReadBatchPage,
  ReadBatchPartResponse,
  ReadBatchResponse,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  ReadPlaybookResetResponse,
  ReadPlaybookResponse
} from "./Reading.ts"
import type { BatchRequest, FetchRequest, FetchUrlsRequest } from "./Requests.ts"

export type { Answered, BatchError, EveryRequestError, FetchError } from "./Calls.ts"
export type { Options } from "./Options.ts"

/**
 * How a request fails: with one of the errors `E` the Engine answered with,
 * with its request's id (`Answered`), or one this client does not know, from
 * a newer Engine; or with no answer the contract describes.
 */
export type Failure<E extends XrioError> = Calls.Answered<E> | UnknownError | EngineUnreachable | UnexpectedResponse

/**
 * A client of one Engine. Each request carries the client's key, is
 * checked first as the Engine checks it, so that one with a field its
 * operation does not take fails with `InvalidRequest` before anything is
 * sent, is sent as the caller wrote it, with no default filled in, which
 * the Engine applies, and fails with the Engine's error: one of the
 * contract's error classes, or an `UnknownError` for one this client does
 * not know, from a newer Engine. A request holding a value JSON has no form
 * of, such as `NaN` or a function, fails with `InvalidRequest` too: JSON
 * would write it as another value, leave it out, or not write it at all. So
 * does one that is not plain data, as one holding a `Map` or an instance of
 * a class with no `toJSON`, which JSON would not write whole. An answer that
 * is a redirect, which an Engine never gives, fails with
 * `UnexpectedResponse`, naming its status and at most the origin it points
 * to, when the transport gives it back as it is; see `make`.
 * What a call is given beside its request is checked so too,
 * as a program without types may give it: a Batch's id is text a path can
 * name, a Site is a host name a path can name, and a call's options are an
 * object of the options it takes, an option's name looked for among the
 * options' own properties and their prototypes' but methods, as a class's
 * getter gives one, its value read once.
 */
export class XrioClient extends Context.Service<XrioClient, {
  /** The Engine's health: it is running and takes requests. */
  readonly health: Effect.Effect<ReadHealthResponse, Failure<Calls.EveryRequestError>>
  /** Fetches one URL, and answers with its content, or fails with the error its Fetch ended with. */
  readonly fetch: (request: FetchRequest) => Effect.Effect<ReadFetchResponse, Failure<Calls.FetchError>>
  /**
   * Fetches several URLs, up to `maxFetchUrls`, and answers with each one's
   * content or error: one page's failure leaves the others' results. What
   * every page shares and none could be fetched with, as a country no
   * Session can leave from, refuses the request as a whole with
   * `InvalidRequest`.
   */
  readonly fetchUrls: (
    request: FetchUrlsRequest
  ) => Effect.Effect<ReadFetchUrlsResponse, Failure<Calls.FetchError>>
  /** Batch, a job of many URLs, which the Engine runs apart from the request that submits it. */
  readonly batch: {
    /** Submits a Batch, and answers with it as it was queued, at once. */
    readonly submit: (
      request: BatchRequest
    ) => Effect.Effect<ReadBatchResponse, Failure<Calls.EveryRequestError>>
    /** A Batch, and how many of its pages are where. */
    readonly get: (id: string) => Effect.Effect<ReadBatchResponse, Failure<Calls.BatchError>>
    /**
     * A Batch's progress, the events recorded first and then each as it
     * happens, until the Batch ends: those after the event numbered `after`,
     * or from the first without it. It ends with the Batch's `batchEnded`; an
     * Engine that ends it sooner, as by stopping, fails it with
     * `EngineUnreachable`, after which it can be followed again after the
     * last event it gave. A follow at or past an ended Batch's last event, its
     * `batchEnded`, is given that `batchEnded` again, and ends there. An
     * error the Engine reports on the stream carries the stream's own status,
     * 200. An option this call does not take fails it with `InvalidRequest`
     * before anything is sent.
     */
    readonly events: (
      id: string,
      options?: { readonly after?: number }
    ) => Stream.Stream<ReadBatchEventResponse, Failure<Calls.BatchError>>
    /**
     * A part of a Batch's pages, in the order of its URLs: those after the
     * page `cursor` names, or from the first without it, as many as the
     * Engine bounds a part to, and the cursor to the next part while more
     * remain. A page that has not ended is read as it then stands; one that
     * failed carries its error (`isSucceededPage` and `isFailedPage` type
     * either). A cursor is the Engine's opaque text: `next` is handed back
     * as it came, and a `cursor` is sent as given, for the Engine to judge,
     * one it does not take, as another Batch's, failing with its own
     * `InvalidRequest`. A cursor that is empty or is not well-formed text,
     * which no URL can carry, and an option this call does not take, fail
     * with `InvalidRequest` before anything is sent.
     */
    readonly pages: (
      id: string,
      options?: { readonly cursor?: string }
    ) => Effect.Effect<ReadBatchPartResponse, Failure<Calls.BatchError>>
    /**
     * Every page of a Batch, in the order of its URLs, read a part at a time
     * (`pages`), each part after the one before it, so that no more than one
     * part is held at once. A page is read as it stands when its part is
     * read, so a Batch that has not ended may give pages that have not ended.
     */
    readonly everyPage: (id: string) => Stream.Stream<ReadBatchPage, Failure<Calls.BatchError>>
    /** Cancels a Batch, and answers with it as it then stands. */
    readonly cancel: (id: string) => Effect.Effect<ReadBatchResponse, Failure<Calls.BatchError>>
  }
  /**
   * The Playbooks: what the Engine has learned works for each Site, from its
   * own attempts there. A Site is a registrable domain, such as
   * `example.com`, or a host with none, such as an IP address; a host inside
   * a Site is refused with `InvalidRequest`, which names its Site.
   */
  readonly playbooks: {
    /** A Site's Playbook; one the Engine has no attempts at has no Modes. */
    readonly show: (site: string) => Effect.Effect<ReadPlaybookResponse, Failure<Calls.EveryRequestError>>
    /**
     * Forgets a Site's attempts, so that its Playbook is learned again from
     * scratch, and answers with how many there were, 0 for none; a Mode the
     * Engine's settings pin the Site to stays. Beside another Engine that
     * holds the database's write lock at that moment, an attempt recorded
     * just before the reset can land after it.
     */
    readonly reset: (site: string) => Effect.Effect<ReadPlaybookResetResponse, Failure<Calls.EveryRequestError>>
  }
}>()("xrio/sdk/XrioClient") {}

/**
 * A call's failure as the Effect client fails: the Engine's error for its
 * refusal, with the request's id when the Engine gave one (`Answered`).
 */
const engineError = <E extends XrioError>(failure: Calls.CallFailure<E>): Failure<E> =>
  failure._tag === "Refused" ? failure.error : failure

/**
 * A client of the Engine at `options.url`, sending its requests through the
 * `HttpClient` the program provides, such as `FetchHttpClient.layer`'s. Its
 * options are checked and its key read once, as it is made, from the key
 * file when none is given and the URL is on this machine's loopback: it
 * fails with `InvalidOptions` for a URL, a key or a state directory that
 * cannot be used, or a state directory that cannot be found, and
 * with `KeyUnavailable` when the key file cannot be read, holds no key, or
 * would be sent off the machine. The client leaves the transport as it is
 * given. An Engine never answers with a redirect; a transport that follows
 * redirects, as the runtime's `fetch` does by default, hides one from the
 * client, which then reads the answer it was led to, and sends the request
 * again to where it points, the key with it on the same origin. A program
 * keeps `FetchHttpClient` from following one by its `RequestInit`:
 * `FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })))`.
 */
export const make = Effect.fn("XrioClient.make")(function*(options: Options) {
  const calls = yield* Calls.make(yield* HttpClient.HttpClient, options)
  return XrioClient.of({
    health: Effect.mapError(calls.health, engineError),
    fetch: (request) => Effect.mapError(calls.fetch(request), engineError),
    fetchUrls: (request) => Effect.mapError(calls.fetchUrls(request), engineError),
    batch: {
      submit: (request) => Effect.mapError(calls.submitBatch(request), engineError),
      get: (id) => Effect.mapError(calls.getBatch(id), engineError),
      events: (id, following) => Stream.mapError(calls.batchEvents(id, following), engineError),
      pages: (id, reading) => Effect.mapError(calls.batchPart(id, reading), engineError),
      everyPage: (id) => Stream.mapError(calls.everyBatchPage(id), engineError),
      cancel: (id) => Effect.mapError(calls.cancelBatch(id), engineError)
    },
    playbooks: {
      show: (site) => Effect.mapError(calls.showPlaybook(site), engineError),
      reset: (site) => Effect.mapError(calls.resetPlaybook(site), engineError)
    }
  })
})

/** The client `make` makes, as a layer. */
export const layer = (options: Options) => Layer.effect(XrioClient, make(options))
