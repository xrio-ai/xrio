// SPDX-License-Identifier: MIT
/**
 * The Promise client of an Engine, for programs without Effect: each
 * operation of its REST API as a Promise of its result as JSON, of the
 * contract's types as a client reads them, open to a newer Engine, or a
 * rejection with the error the Engine answered with.
 *
 * @module
 */
import { Cause, Context, Effect, Exit, Layer, Result, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import type { InvalidRequest, XrioError } from "xrio-contract"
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
  type FailedPageResult,
  ReadBatchPage,
  ReadBatchResponse,
  ReadCrawlPage,
  ReadCrawlResponse,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  ReadJobEventResponse,
  ReadJobPage,
  ReadJobPartResponse,
  ReadJobResponse,
  ReadMapResponse,
  ReadPlaybookResetResponse,
  ReadPlaybookResponse,
  ReadSearchResponse,
  type SucceededPageResult
} from "./Reading.ts"
import type {
  BatchRequest,
  CrawlRequest,
  FetchRequest,
  FetchUrlsRequest,
  MapRequest,
  SearchRequest
} from "./Requests.ts"

export type {
  BatchRequest,
  CrawlRequest,
  FetchRequest,
  FetchUrlsRequest,
  MapRequest,
  SearchRequest
} from "./Requests.ts"
/** The answer to a health request, as JSON. */
export type HealthResult = typeof ReadHealthResponse.Encoded
/** A Fetch of one URL's result, as JSON. */
export type FetchResult = typeof ReadFetchResponse.Encoded
/** A Fetch of several URLs' result, as JSON. */
export type FetchUrlsResult = typeof ReadFetchUrlsResponse.Encoded
/**
 * A Search's whole answer, as JSON: its results, and how they were
 * obtained. Not `SearchResult`, which is the contract's name for one of
 * the results it holds.
 */
export type SearchAnswer = typeof ReadSearchResponse.Encoded

/** A Map's whole answer, as JSON: the URLs it found, what ended it, and how they were obtained. */
export type MapAnswer = typeof ReadMapResponse.Encoded
/** The answer to a Batch's submission, as JSON. */
export type BatchResult = typeof ReadBatchResponse.Encoded
/** The answer to a Crawl's submission, as JSON. */
export type CrawlResult = typeof ReadCrawlResponse.Encoded
/**
 * The answer to a read of a job or to its cancel, as JSON: a Batch, a Crawl,
 * or a job of a kind this client does not know.
 */
export type JobResult = typeof ReadJobResponse.Encoded
/** A job's event, of any kind, a Batch's or a Crawl's, as its stream carries it, as JSON. */
export type JobEvent = typeof ReadJobEventResponse.Encoded
/** The answer to a read of a Site's Playbook, as JSON. */
export type PlaybookResult = typeof ReadPlaybookResponse.Encoded
/** The answer to a reset of a Site's Playbook, as JSON. */
export type PlaybookResetResult = typeof ReadPlaybookResetResponse.Encoded
/**
 * A part of a job's pages, and the cursor to the next, as JSON: a Batch's,
 * a Crawl's, or a part of a job of a kind this client does not know, from a
 * newer Engine, as it came, its own fields and each page's among it.
 */
export type JobPartResult = typeof ReadJobPartResponse.Encoded
/** A page of a Batch, as JSON. */
export type BatchPageResult = typeof ReadBatchPage.Encoded
/** A page of a Crawl, as JSON, with its depth, and for one that ended, what the Crawl did with its links. */
export type CrawlPageResult = typeof ReadCrawlPage.Encoded
/** A page of a job of either kind, a Batch's or a Crawl's, as JSON. */
export type JobPageResult = typeof ReadJobPage.Encoded
export type { FailedPageResult, SucceededPageResult } from "./Reading.ts"

/** What a Promise of the client rejects with. */
export type Rejection = XrioApiError | EngineUnreachable | UnexpectedResponse

/** Whether `job`, a job as the Promise client gives it, is a Batch: with its pages' counts, typed. */
export const isBatch = (job: JobResult["data"]): job is BatchResult["data"] => job.kind === "batch"

/** Whether `job`, a job as the Promise client gives it, is a Crawl: with its pages' counts and its limit, typed. */
export const isCrawl = (job: JobResult["data"]): job is CrawlResult["data"] => job.kind === "crawl"

/** Whether `page`, a page of a job as the Promise client gives it, a Batch's or a Crawl's, succeeded: with its content, typed. */
export const isSucceededPage = (page: JobPageResult): page is SucceededPageResult =>
  page.status === "succeeded" && "data" in page

/** Whether `page`, a page of a job as the Promise client gives it, a Batch's or a Crawl's, failed: with its error, typed. */
export const isFailedPage = (page: JobPageResult): page is FailedPageResult =>
  page.status === "failed" && "error" in page

/**
 * What each call takes beside its request: an object of these, or nothing,
 * with a call's own beside them, as `pages`' `cursor`. Options that are not
 * an object, that hold one the call does not take, or whose signal is not
 * an `AbortSignal` the runtime made, reject with an `XrioApiError` of type
 * `invalid_request` before anything is sent. An option's name is looked for
 * among the options' own properties and their prototypes' but methods, as a
 * class's getter gives one; its value is read once.
 */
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
 * the Engine applies, and rejects with an `XrioApiError` for the Engine's
 * error, or with `EngineUnreachable` or `UnexpectedResponse`. A request
 * holding a value JSON has no form of, such as `NaN` or a function, is
 * refused so too: JSON would write it as another value, leave it out, or
 * not write it at all. So is one that is not plain data, as one holding a
 * `Map` or an instance of a class with no `toJSON`, which JSON would not
 * write whole. A redirect is not followed: an answer that is one rejects
 * with `UnexpectedResponse`, naming its status and at most the origin it
 * points to, and the request is not sent again, with the key, to where it
 * points.
 * What a call is given beside its request is checked before anything is
 * sent, so that one a program without types gives that its types do not take
 * rejects so too: a job's id, which is text a path can name, a Site, a
 * host name a path can name, and a call's options, as `CallOptions` says.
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
  /**
   * Searches the web for a query, and answers with the results a Search
   * Backend's results pages list, its `meta.backend` naming the backend
   * that answered, or rejects with the error the Search ended with: a
   * results page the site refused is never a result. One the site refused,
   * read first as the server sent it, is fetched once more as a browser
   * builds it where the site's limits and the Search's time allow, and one
   * a browser built that the site refused ends the Search with `Blocked`,
   * but for a Search that names no backend, which may then end otherwise on
   * the other backend, as `SearchRequest.backend` says.
   */
  search(request: SearchRequest, options?: CallOptions): Promise<SearchAnswer>
  /**
   * Maps a Site: answers with the URLs of the start URL's Site that the
   * request's rules take, found from its sitemaps and its pages' links,
   * without their content, each once, with how and where it was found first;
   * when its time or its limit ends it, with the URLs found by then, its
   * `data.ended` saying which. Rejects with the error the Map ended
   * with: a start page the site refused, unless its sitemaps gave a URL, is
   * `Blocked`, and, unless the request ignores robots.txt, a robots.txt of
   * the start URL's origin that cannot be read is `NavigationFailed`, its
   * reason `ROBOTS_TXT_UNREACHABLE`; a Map whose time ends while that
   * robots.txt is still being read answers with no URLs, `data.ended`
   * `"timeout"`.
   */
  map(request: MapRequest, options?: CallOptions): Promise<MapAnswer>
  /**
   * Batch, a job of many URLs, which the Engine runs apart from the request
   * that submits it. It is read, followed and cancelled by its id through
   * the reads of a job of any kind (`jobs`), which give it as a Batch.
   */
  readonly batch: {
    /** Submits a Batch, and answers with it as it was queued, at once. */
    submit(request: BatchRequest, options?: CallOptions): Promise<BatchResult>
  }
  /**
   * Crawl, a job that fetches the pages of a Site found by following links
   * from its start URL, which the Engine runs apart from the request that
   * submits it. It is read, followed and cancelled by its id through the
   * reads of a job of any kind (`jobs`), which give it as a Crawl.
   */
  readonly crawl: {
    /**
     * Submits a Crawl, and answers with it as it was queued, its start URL's
     * page alone, at once. A request whose rules cannot be followed, or whose
     * options every page would refuse, rejects with an `XrioApiError` of type
     * `invalid_request` and is not queued; one whose webhook leads where the
     * Engine's Guard for webhooks refuses rejects with one of type
     * `forbidden_target`, and is not queued either.
     */
    submit(request: CrawlRequest, options?: CallOptions): Promise<CrawlResult>
  }
  /**
   * The reads of a job of any kind, a Batch, a Crawl, or a job of a kind this
   * client does not know, from a newer Engine, by its id; and its cancel.
   */
  readonly jobs: {
    /**
     * The job of `id`, of any kind, and how many of its pages are where: a
     * Batch, a Crawl, or a job of a kind this client does not know, from a
     * newer Engine, with all it carried (`isBatch` and `isCrawl` tell them
     * apart).
     */
    get(id: string, options?: CallOptions): Promise<JobResult>
    /**
     * A job's progress, of any kind, a Batch's or a Crawl's, the events
     * recorded first and then each as it happens, until the job ends: those after the event numbered `after`,
     * or from the first without it. It ends with the job's end, a Batch's
     * `batchEnded` or the `jobEnded` of a job of any other kind, one this
     * client does not know among them, and as it gives that event it begins
     * to close the request's connection,
     * which then closes with no further read, and an abort after it changes
     * nothing. An Engine that ends it sooner, as by stopping, makes it throw
     * `EngineUnreachable`, after which it can be followed again after the
     * last event it gave. A follow at or past an ended job's last event, its
     * end, is given that end again, and ends there. A successful answer
     * whose content type, as `fetch` gives it, is not server-sent events',
     * `text/event-stream` with parameters or none, makes it throw
     * `UnexpectedResponse` before any event; an answer whose head `fetch`
     * itself refuses, as a field holding a control character, makes it
     * throw `EngineUnreachable`, as an answer that never arrived does. An
     * error the Engine reports on the stream carries the stream's own
     * status, 200. Leaving the loop that reads them closes the request's
     * connection, as the signal does. An option this call does not take,
     * beside the signal, makes it throw an `XrioApiError` of type
     * `invalid_request` before anything is sent.
     */
    events(id: string, options?: CallOptions & { readonly after?: number }): AsyncIterable<JobEvent>
    /**
     * A part of a job's pages, of any kind: a Batch's in the order of its
     * URLs, a Crawl's in the order it added them, with each page's depth and
     * what the Crawl did with its links; those after the
     * page `cursor` names, or from the first without it, as many as the
     * Engine bounds a part to, and the cursor to the next part while more
     * remain. A page that has not ended is read as it then stands; one that
     * failed carries its error (`isSucceededPage` and `isFailedPage` type
     * either). A cursor is the Engine's opaque text: `next` is handed back
     * as it came, and a `cursor` is sent as given, for the Engine to judge,
     * one it does not take, as another job's, rejecting with its own
     * `XrioApiError` of type `invalid_request`. A cursor that is empty or is
     * not well-formed text, which no URL can carry, and an option this call
     * does not take, reject so too, before anything is sent. A part of the
     * pages of a job of a kind this client does not know, from a newer
     * Engine, comes as it came, its own fields and each page's among it, its
     * pages and its cursor checked as a Batch's are.
     */
    pages(id: string, options?: CallOptions & { readonly cursor?: string }): Promise<JobPartResult>
    /**
     * Every page of a job, of any kind, in the order `pages` gives them,
     * read a part at a time (`pages`), each part after the one before it, so
     * that no more than one part is held at once. A page is read as it
     * stands when its part is read, and a Crawl that has not ended may add
     * pages after the last part read. Leaving the loop that reads them stops the reading, as the
     * signal does; once the signal has aborted, no page is given and no
     * request started. Calls of `next` that overlap take the pages in
     * order, each its own. It takes no option beside the signal: another is
     * refused before anything is read.
     */
    everyPage(id: string, options?: CallOptions): AsyncIterable<JobPageResult>
    /** Cancels the job of `id`, of any kind, and answers with it as it then stands, as `get` reads it. */
    cancel(id: string, options?: CallOptions): Promise<JobResult>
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
 * The stream `make` makes for a call, made only once the options are
 * checked and the signal taken, as the Promise client gives it: each value
 * written by `encode`, its failure as `rejectionOf` gives it, and stopped by
 * the signal of `given`, the call's options, whose keys must be among
 * `known` (`Calls.checkedSignal`), which, when they are not ones the call
 * takes, make it fail before anything is read. Each call of `next` waits
 * for the one before it, so that calls that overlap take values in order,
 * none skipped, and the stream is read only as `next` needs it; once the
 * signal has aborted, `next` rejects with its reason and reads nothing more,
 * so that no value is given, one read while it aborted among them, and no
 * request started after it; and `return`, as the loop leaves, closes the
 * stream without waiting for a read, a read that waits and its request with
 * it, which then gives nothing it read. `throw`, as a generator that
 * delegates to it is thrown into, closes it so too, and rejects with what
 * was thrown. A read that waits gives what came first of the signal's
 * abort, the close, and its own failure. Once it has ended, by any of these,
 * by giving its last value or by failing, every read asked for before it
 * ended is told how it ended, the end or one reason, and a read asked for
 * after gives the end. A value that `last` says is the last ends it as it is
 * given, and begins to close the stream and its request, which then close
 * with no further read, and no abort after it reaches a read.
 */
const iterate = <A, I, E extends XrioError>(
  make: () => Stream.Stream<A, Calls.CallFailure<E>>,
  encode: (value: A) => I,
  given: unknown,
  known: ReadonlyArray<string>,
  last: (value: A) => boolean = () => false
): AsyncIterable<I> => {
  const checked = Calls.checkedSignal(given, known)
  const signal = Result.isSuccess(checked) ? ownSignal(checked.success) : undefined
  // Made, and its own options read, only once the options are checked and the signal is taken.
  const read: Stream.Stream<A, Calls.CallFailure<E | InvalidRequest>> = Result.isFailure(checked)
    ? Stream.fail(checked.failure)
    : make()
  return {
    [Symbol.asyncIterator]: () => iterator(read, encode, signal, last)
  }
}

/** An iterator's end. */
const theEnd = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined })

/** How a Promise iterable ended: the end, or a rejection with one reason. */
type Ending = { readonly rejected: false } | { readonly rejected: true; readonly reason: unknown }

/** The iterator of `iterate`'s iterable, as `iterate` says. */
const iterator = <A, I, E extends XrioError>(
  stream: Stream.Stream<A, Calls.CallFailure<E>>,
  encode: (value: A) => I,
  signal: AbortSignal | undefined,
  last: (value: A) => boolean
): AsyncIterator<I> => {
  // Once ended, as `iterate` says, by the loop leaving, a throw, the signal aborting, the last value or a failure, it
  // gives nothing more. How it ended is told to every read asked for before it did, so that all of them are told the
  // same: the end, or a rejection with one reason. A read asked for after gives the end, as an ended iterator does.
  let ended = false
  let ending: Ending = { rejected: false }
  let asked = 0
  let askedBeforeTheEnd = 0
  // Which came first of the signal's abort, the iterable's close by `return` or `throw`, and a read's failure, typed
  // or not: a read that waits gives what came first, the signal's reason, the end, or its own failure. So a `fetch`
  // that aborts the signal, then leaves the loop, then throws gives the reason; one that fails before the abort or
  // the close keeps its failure.
  // - A follow's failure as its body is read, its connection failing or what arrived on it not read, is noted where
  //   it happens, before the failed read's cleanup (`Calls.OnReadFailure`). So a close or an abort made while that
  //   cleanup runs, from within it or in a turn of the caller's own, comes after it.
  // - Any other failure, `everyPage`'s among them, a follow the Engine ends before the job's end, and a defect, is
  //   noted in the stream's fiber once the failed read's cleanup has run, as `tapCause` sees it. A part's body is read
  //   whole, and a follow that ended early has closed, so for a part's failure and that end the cleanup waits on
  //   nothing, and no turn of the caller's comes between. A close or an abort made from within it, as from the
  //   transport's own, is noted first, and either is a true cause. Only a bug of the client's can make a defect, so no
  //   test makes one come first.
  let first: "abort" | "close" | "failure" | undefined
  // A follow's failure, when it was told and came first, as the Promise client rejects with it: a read that a close
  // or an abort then interrupts, while the failed read's cleanup runs, is given the end by Effect's iterator, and is
  // told this instead.
  let failedWith: Rejection | undefined
  const source = stream.pipe(
    Stream.provideService(Calls.OnReadFailure, (failure) => {
      if (first !== undefined) return
      first = "failure"
      failedWith = rejectionOf(failure)
    }),
    // Each value with whether it is the last, as `last` says: told with the value, so that it holds however the
    // stream is chunked, as a chunk's values are mapped before the first of them is given, though a follow's chunks
    // hold one event each today.
    Stream.map((value) => ({ value: encode(value), last: last(value) })),
    Stream.tapCause((cause) =>
      Effect.sync(() => {
        // An interruption is the close's or the abort's own, already noted.
        if (!Cause.hasInterruptsOnly(cause)) first ??= "failure"
      })
    ),
    Stream.mapError(rejectionOf),
    Stream.toAsyncIterableWith(Context.empty())
  )[Symbol.asyncIterator]()
  let previous: Promise<unknown> = Promise.resolve()
  const inTurn = <R>(step: () => Promise<R>): Promise<R> => {
    const next = previous.then(step, step)
    previous = next.then(() => undefined, () => undefined)
    return next
  }
  // Closes the stream a microtask later. Effect's iterator notes a read, the one its `return` interrupts, only once
  // the read's first synchronous run returns, so a `return` from within that run, as from the request's own
  // `fetch`, would close the stream and leave the read waiting; a microtask later, it finds the read and ends it.
  // A failure of the stream's own cleanup is no read's and no caller's: the close gives the end, as it would have. A
  // follow's body, whose cancel may reject, is cancelled without waiting on it (`Calls`' `unheld`), so no cleanup of
  // the client's own is known to fail; the rejection's handler is kept as a guard.
  const closeSource = (): Promise<IteratorResult<I>> =>
    new Promise((resolve) => {
      queueMicrotask(() => {
        const closing = source.return?.() ?? Promise.resolve()
        resolve(closing.then(theEnd, theEnd))
      })
    })
  // The signal's abort closes the stream, ending a read that waits and its request, and the read then rejects with
  // its reason. It is heard here, beside the stream, rather than by a stream that races the signal, which would read
  // ahead of the pulls, a part before the loop needs it.
  const interrupt = () => {
    first ??= "abort"
    void closeSource()
  }
  // Heard from the first read on, and no longer once the iterable has ended, by any of its ways.
  let listening = false
  const listen = () => {
    if (listening) return
    listening = true
    signal?.addEventListener("abort", interrupt, { once: true })
  }
  const end = (how: Ending) => {
    if (ended) return
    ended = true
    ending = how
    askedBeforeTheEnd = asked
    signal?.removeEventListener("abort", interrupt)
  }
  const abortEnding = (): Ending => ({ rejected: true, reason: signal?.reason })
  /**
   * Ends the iterable with a read's failure, which came first: over a close made since, which could not know of it,
   * as the close was made before the read settled.
   */
  const endWithFailure = (failure: unknown) => {
    const how: Ending = { rejected: true, reason: failure }
    if (ended) ending = how
    else end(how)
  }
  /** What a read asked for as the `ticket`th gives once the iterable has ended: how it ended, or, asked after, the end. */
  const afterTheEnd = (ticket: number): IteratorReturnResult<undefined> => {
    if (ticket < askedBeforeTheEnd && ending.rejected) throw ending.reason
    return theEnd()
  }
  const closed = (): Promise<IteratorResult<I>> => {
    // A close made once the signal has aborted, as by a listener of the caller's that runs before the iterable's own,
    // comes after that abort.
    first ??= aborted(signal) ? "abort" : "close"
    end(first === "abort" ? abortEnding() : { rejected: false })
    return closeSource()
  }
  /** The signal's reason, once the iterable has ended, when the signal has aborted. */
  const stopped = async () => {
    end(abortEnding())
    await closeSource()
    throw signal?.reason
  }
  return {
    next: () => {
      const ticket = asked++
      return inTurn(async (): Promise<IteratorResult<I>> => {
        if (ended) return afterTheEnd(ticket)
        if (aborted(signal)) return stopped()
        listen()
        const result = await source.next().catch((failure: unknown): IteratorReturnResult<undefined> => {
          if (first === "close") return afterTheEnd(ticket)
          if (first === "abort") end(abortEnding())
          else endWithFailure(failedWith ?? failure)
          return afterTheEnd(ticket)
        })
        // A read that waited while the signal aborted, or while the loop left, gives nothing it read, but what came
        // first of the three.
        if (first === "failure" && failedWith !== undefined) {
          endWithFailure(failedWith)
          return afterTheEnd(ticket)
        }
        if (first === "abort") return stopped()
        if (ended) return afterTheEnd(ticket)
        if (result.done === true) {
          end({ rejected: false })
          return theEnd()
        }
        if (result.value.last) {
          // The last value: the iterable ends as it is given, and its stream and request begin to close now.
          end({ rejected: false })
          void closeSource()
        }
        return { done: false, value: result.value.value }
      })
    },
    // Not in turn: closing ends a read that waits, and its request with it, rather than waiting for it.
    return: closed,
    throw: async (reason: unknown) => {
      await closed()
      throw reason
    }
  }
}

/**
 * The client's own signal of the caller's `signal`, which aborts with it, as
 * the runtime makes it abort, not through the caller's signal's listeners: a
 * listener of the caller's that stops the abort event from reaching others
 * does not keep a call waiting.
 */
const ownSignal = (signal: AbortSignal | undefined): AbortSignal | undefined =>
  signal === undefined ? undefined : AbortSignal.any([signal])

/**
 * The options a call takes of its own, `names`, read once from `given` as it
 * is called, as a getter gives each, so that what is sent is what was given
 * then; options not given are left so, since the options were checked
 * before (`Calls.checkedSignal`).
 */
const readNow = <T extends object>(
  given: T | undefined,
  names: ReadonlyArray<keyof T & string>
): Partial<T> | undefined => {
  if (given === undefined) return undefined
  const read: Partial<T> = {}
  for (const name of names) {
    const value = given[name]
    if (value !== undefined) read[name] = value
  }
  return read
}

/** Whether `signal` has aborted, read when it is asked, as it may abort while a call waits. */
const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/**
 * Runs the effect `make` makes for a call, with the signal of `given`, the
 * call's options, able to stop it: its result, or a rejection with its
 * failure (`rejectionOf`), the signal's reason when the signal aborted
 * before it ended, or the defect that ended it. Options that are not an
 * object, that hold one not in `known`, the options the call takes, or whose
 * signal is not an `AbortSignal` the runtime made (`Calls.checkedSignal`),
 * reject before it starts.
 */
const run = async <A, E extends XrioError>(
  make: () => Effect.Effect<A, Calls.CallFailure<E>>,
  given: unknown,
  known: ReadonlyArray<string> = ["signal"]
): Promise<A> => {
  const checked = Calls.checkedSignal(given, known)
  if (Result.isFailure(checked)) throw rejectionOf(checked.failure)
  const signal = ownSignal(checked.success)
  // Made, and its own options read, only once the options are checked and the signal is taken.
  const effect = make()
  // A signal that has aborted starts nothing, one an option's getter aborted as the call read it among them.
  if (aborted(signal)) throw signal?.reason
  // Whether the signal aborted before the call ended: then a failure is the abort's, as of a `toJSON` that aborted it
  // and threw, or the interruption it made; an abort that came after leaves the call's own failure as it was.
  let ended = false
  let abortedFirst = false
  const abort = () => {
    abortedFirst = !ended
  }
  signal?.addEventListener("abort", abort, { once: true })
  // The fiber's first run, which reads and writes the request, runs here, as the call is made, so that what is sent
  // is what was given then, whatever the caller changes after.
  const exit = await Effect.runPromiseExit(
    Effect.ensuring(
      effect,
      Effect.sync(() => {
        ended = true
      })
    ),
    signal === undefined ? {} : { signal }
  )
  signal?.removeEventListener("abort", abort)
  if (Exit.isSuccess(exit)) return exit.value
  if (abortedFirst) throw signal?.reason
  const failure = Cause.findErrorOption(exit.cause)
  if (failure._tag === "Some") throw rejectionOf(failure.value)
  throw Cause.squash(exit.cause)
}

/**
 * The runtime's `fetch`, by `FetchHttpClient`, asked not to follow a
 * redirect, so that an answer that is one comes back as it is, and the
 * request is not sent again, with the key, to where it points.
 */
const notFollowing = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }))
)

/**
 * A client of the Engine at `options.url`, through the runtime's own
 * `fetch`. Its options are checked and its key read as it is made, from
 * the key file when none is given and the URL is on this machine's
 * loopback: it rejects with `InvalidOptions` for a URL, a key or a state
 * directory that cannot be used, or a state directory that cannot be found,
 * and with `KeyUnavailable` when the key file cannot be read, holds
 * no key, or would be sent off the machine. Its requests run as the Effect
 * client's do, each in a span of its route that holds no path parameter's
 * value, in a runtime of its own, whose spans go to Effect's default tracer,
 * which sends them nowhere.
 */
export const createClient = async (options: Options): Promise<Client> => {
  const made = await Effect.runPromiseExit(
    Effect.flatMap(HttpClient.HttpClient, (httpClient) => Calls.make(httpClient, options)).pipe(
      Effect.provide(notFollowing)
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
  const searchResult = encoded(ReadSearchResponse)
  const mapResult = encoded(ReadMapResponse)
  const batch = encoded(ReadBatchResponse)
  const crawl = encoded(ReadCrawlResponse)
  const job = encoded(ReadJobResponse)
  const event = Schema.encodeSync(ReadJobEventResponse)
  const playbook = encoded(ReadPlaybookResponse)
  const playbookReset = encoded(ReadPlaybookResetResponse)
  const part = encoded(ReadJobPartResponse)
  const page = Schema.encodeSync(ReadJobPage)
  return {
    health: (call) => run(() => health(calls.health), call),
    fetch: (request, call) => run(() => fetchResult(calls.fetch(request)), call),
    fetchUrls: (request, call) => run(() => fetchUrlsResult(calls.fetchUrls(request)), call),
    search: (request, call) => run(() => searchResult(calls.search(request)), call),
    map: (request, call) => run(() => mapResult(calls.map(request)), call),
    batch: {
      submit: (request, call) => run(() => batch(calls.submitBatch(request)), call)
    },
    crawl: {
      submit: (request, call) => run(() => crawl(calls.submitCrawl(request)), call)
    },
    jobs: {
      get: (id, call) => run(() => job(calls.getJob(id)), call),
      // Each checks its options and takes its signal in `run` or `iterate`, then reads its own options once, at the
      // call (`readNow`).
      events: (id, given) =>
        iterate(
          () => calls.jobEvents(id, readNow(given, Calls.jobEventsOptions)),
          event,
          given,
          ["signal", ...Calls.jobEventsOptions],
          Calls.endsJob
        ),
      pages: (id, given) =>
        run(
          () => part(calls.jobPart(id, readNow(given, Calls.jobPartOptions))),
          given,
          ["signal", ...Calls.jobPartOptions]
        ),
      everyPage: (id, given) => iterate(() => calls.everyJobPage(id), page, given, ["signal"]),
      cancel: (id, call) => run(() => job(calls.cancelJob(id)), call)
    },
    playbooks: {
      show: (site, call) => run(() => playbook(calls.showPlaybook(site)), call),
      reset: (site, call) => run(() => playbookReset(calls.resetPlaybook(site)), call)
    }
  }
}
