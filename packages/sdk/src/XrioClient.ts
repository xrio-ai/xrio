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
import { Context, Effect, Layer, Stream } from "effect"
import { HttpClient } from "effect/http"
import type { XrioError } from "xrio-contract"
import * as Calls from "./Calls.ts"
import type { EngineUnreachable, UnexpectedResponse, UnknownError } from "./ClientError.ts"
import type { Options } from "./Options.ts"
import type {
  ReadBatchResponse,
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

export type { Answered, EveryRequestError, FetchError, JobError, MapError, SearchError } from "./Calls.ts"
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
 * as a program without types may give it: a job's id is text a path can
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
  /**
   * Searches the web for a query, and answers with the results a Search
   * Backend's results pages list, its `meta.backend` naming the backend
   * that answered, or fails with the error the Search ended with: a results
   * page the site refused is never a result. One the site refused, read
   * first as the server sent it, is fetched once more as a browser builds
   * it where the site's limits and the Search's time allow, and one a
   * browser built that the site refused ends the Search with `Blocked`, but
   * for a Search that names no backend, which may then end otherwise on the
   * other backend, as `SearchRequest.backend` says.
   */
  readonly search: (request: SearchRequest) => Effect.Effect<ReadSearchResponse, Failure<Calls.SearchError>>
  /**
   * Maps a Site: answers with the URLs of the start URL's Site that the
   * request's rules take, found from its sitemaps and its pages' links,
   * without their content, each once, with how and where it was found first;
   * when its time or its limit ends it, with the URLs found by then, its
   * `data.ended` saying which. Fails with the error the Map ended
   * with: a start page the site refused, unless its sitemaps gave a URL, is
   * `Blocked`, and, unless the request ignores robots.txt, a robots.txt of
   * the start URL's origin that cannot be read is `NavigationFailed`, its
   * reason `ROBOTS_TXT_UNREACHABLE`; a Map whose time ends while that
   * robots.txt is still being read answers with no URLs, `data.ended`
   * `"timeout"`.
   */
  readonly map: (request: MapRequest) => Effect.Effect<ReadMapResponse, Failure<Calls.MapError>>
  /**
   * Batch, a job of many URLs, which the Engine runs apart from the request
   * that submits it. It is read, followed and cancelled by its id through
   * the reads of a job of any kind (`jobs`), which give it as a Batch.
   */
  readonly batch: {
    /** Submits a Batch, and answers with it as it was queued, at once. */
    readonly submit: (
      request: BatchRequest
    ) => Effect.Effect<ReadBatchResponse, Failure<Calls.EveryRequestError>>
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
     * options every page would refuse, fails with `InvalidRequest` and is not
     * queued; one whose webhook leads where the Engine's Guard for webhooks
     * refuses fails with `ForbiddenTarget`, and is not queued either.
     */
    readonly submit: (
      request: CrawlRequest
    ) => Effect.Effect<ReadCrawlResponse, Failure<Calls.CrawlSubmitError>>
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
    readonly get: (id: string) => Effect.Effect<ReadJobResponse, Failure<Calls.JobError>>
    /**
     * A job's progress, of any kind, a Batch's or a Crawl's, the events
     * recorded first and then each as it happens, until the job ends: those after the event numbered `after`,
     * or from the first without it. It ends with the job's end, a Batch's
     * `batchEnded` or the `jobEnded` of a job of any other kind, one this
     * client does not know among them; an Engine that ends it sooner, as by stopping, fails it with
     * `EngineUnreachable`, after which it can be followed again after the
     * last event it gave. A follow at or past an ended job's last event, its
     * end, is given that end again, and ends there. A successful answer
     * whose content type, as the HTTP client gives it, is not server-sent
     * events', `text/event-stream` with parameters or none, fails it with
     * `UnexpectedResponse` before any event; an answer whose head the HTTP
     * client itself refuses fails it with `EngineUnreachable`, as an answer
     * that never arrived does. An error the Engine reports on the stream
     * carries the stream's own status, 200. An option this call does not
     * take fails it with `InvalidRequest` before anything is sent.
     */
    readonly events: (
      id: string,
      options?: { readonly after?: number }
    ) => Stream.Stream<ReadJobEventResponse, Failure<Calls.JobError>>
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
     * one it does not take, as another job's, failing with its own
     * `InvalidRequest`. A cursor that is empty or is not well-formed text,
     * which no URL can carry, and an option this call does not take, fail
     * with `InvalidRequest` before anything is sent. A part of the pages of a
     * job of a kind this client does not know, from a newer Engine, comes
     * with its kind, its pages and its cursor read as a Batch's are, and
     * `payload`, all it carried, each page's own fields among it.
     */
    readonly pages: (
      id: string,
      options?: { readonly cursor?: string }
    ) => Effect.Effect<ReadJobPartResponse, Failure<Calls.JobError>>
    /**
     * Every page of a job, of any kind, in the order `pages` gives them,
     * read a part at a time (`pages`), each part after the one before it, so
     * that no more than one part is held at once. A page is read as it
     * stands when its part is read, so a job that has not ended may give
     * pages that have not ended, and a Crawl that has not ended may add pages
     * after the last part read.
     */
    readonly everyPage: (id: string) => Stream.Stream<ReadJobPage, Failure<Calls.JobError>>
    /** Cancels the job of `id`, of any kind, and answers with it as it then stands, as `get` reads it. */
    readonly cancel: (id: string) => Effect.Effect<ReadJobResponse, Failure<Calls.JobError>>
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
 *
 * Each call runs in a span named for it, such as `Calls.getJob`. Each
 * request has the span the `HttpClient` itself makes for it, with its
 * status, timing, switches of tracing and trace context as the `HttpClient`
 * gives them: each attempt its own, and each redirect the `HttpClient`
 * follows, as with `followRedirects`, though not one the runtime's `fetch`
 * follows itself. A request to the Engine's origin, whatever its path,
 * decided by the URL the `HttpClient` writes on its span, is named for its
 * method and its route, one of those the client sends, such as `GET
 * /v1/jobs/{id}`, a `HEAD` for the `GET` route the Engine serves it by,
 * with the route's template as `url.path`, and for its method alone, with
 * no `url.path`, where no route is its, a method that is not one of HTTP's
 * own being named `HTTP` and recorded as `_OTHER`; and has neither
 * `url.full`, `url.query` nor any header, the key's and a redirect's
 * `Location` among them, and keeps the answer's status only where it is an
 * HTTP status, a whole number from 100 to 599, and `error.type` only where
 * it is that status as text. Neither span holds a path parameter's value or
 * the key from what the client or the `HttpClient` writes on it. A failed
 * call's span names only its error's kind, and records no request id: the
 * refusal the call fails with holds the id the Engine gave, which, for a
 * refusal an operation of the Engine gave, that operation's span records,
 * in the same trace where the request carried its trace context, as it does
 * unless the program turns that off. A failed request's span keeps its
 * errors' kinds, their count and their names where a name is on the
 * client's list of names, the runtime's own errors', the platform's for an
 * abort and a timeout, those of Node's `fetch` for its timeouts, the
 * `HttpClient`'s for its failures, and the client's own, any other given as
 * `Error`, each saying only why, such as `The Engine answered 404`, and
 * each error of its cause chain that its own message is left out. It keeps
 * neither their stack frames nor their stack annotations, since either can
 * quote the request, nor an error's other fields, which can hold it. The
 * error the call fails with is unchanged, with its own stack. Every other
 * span, of the program's or of a request to another origin, is the
 * program's tracer's own.
 *
 * Its limits: an `HttpClient` that sets a tracer of its own inside it
 * records its requests itself, and the client never sees them. A tracer
 * given only to the `HttpClient`'s own layer is not the one used during a
 * call: give the program's tracer in the context the call runs in, as by
 * providing it to the program, not to the `HttpClient` alone. Within a
 * call, a span of a request to the Engine's origin is the client's,
 * whatever its path and whoever sends it, and a redirect that leaves the
 * Engine's origin is not: a followed redirect's span is the `HttpClient`'s
 * own, whether a redirect is followed being the `HttpClient`'s; on a hop to
 * another origin `followRedirects` takes `Authorization` off, as Node's
 * `fetch` does on one it follows itself, and an `HttpClient` of the
 * program's own that sends it there is that program's. A cleanup the
 * follow's code adds to the caller's scope, as a pull or a finalizer of the
 * follow's own scope adds one to the scope of the context it runs in, runs
 * where the `HttpClient` alone runs it: in the caller's scope's close, or,
 * added once that scope is closed, at once in the context that adds it. One
 * that keeps no context of its own, added while that scope is open, runs in
 * the context that closes that scope, and a request it sends to the
 * Engine's origin is traced as one of the client's only where that close is
 * within a call, as within a pull or the follow's own close; and where one
 * is added once that scope is closed, by a pull or the follow's close, a
 * request it sends to the Engine's origin is traced as one of the client's,
 * which differs from the `HttpClient` alone. What code that kept that
 * scope, or a scope or fiber it made from it, does through it from a
 * context outside the call runs in that code's own context: a request
 * either sends outside a call is the program's own, and its span is the
 * program's tracer's own, the Site and the key among what it may hold. One
 * that keeps the context it was added in, as one `Effect.addFinalizer` or
 * `Effect.acquireRelease` adds, runs in that context: where a pull, or the
 * follow's close, added it, a request it sends to the Engine's origin is
 * traced as one of the client's, named by its route, or by its method alone
 * where no route is its, which differs from the `HttpClient` alone, where
 * it is exported with its URL. An `HttpClient` that writes a request's URL
 * onto a span itself, under a name of its own, records what it writes; and
 * so does a program that annotates spans with a request's values itself,
 * through the context, on the client's call spans as on its own. A client
 * span a program makes within a call that holds a run of a method, whatever
 * it is, a URL on the Engine's origin as `url.full`, in any spelling of it,
 * and a `url.path`, in the order Effect's client writes a request's,
 * whether the program writes them itself or through the context's
 * annotations, is taken for one of the client's requests whatever else it
 * holds: it is named by the last such run's method and route, by its method
 * alone where no route is its, or `HTTP`, with `_OTHER` as its method, for
 * a method that is not one of HTTP's own, and loses its URL; and so is one
 * whose last method has no `url.full` after it, whatever runs come before
 * it, named by that method alone, or `HTTP`, which is decided first where a
 * span is both. That takes in a request to another origin made within a
 * call under annotations that name the Engine's origin, and one whose
 * redaction throws before its URL is written. Both are decided once, at the
 * span's first read that is not of an attribute, or at its end, from what
 * was written before then, so a span decided then to be neither keeps what
 * is written on it after, as written. A request whose own accessors throw
 * as the `HttpClient` reads them before it writes anything on the span,
 * with a name generator of the program's that names a span by the request's
 * values, has its span named as that generator names it, where what was
 * written before, the context's annotations among it, makes it neither of
 * the two kinds of span above that are taken, and as above where they do:
 * the `HttpClient` has then written nothing on the span, no method, no URL
 * and no header. And within a call the client stands between the
 * `HttpClient` and the tracer: code that reads the tracer's own state
 * during a call, a span's identity as an object, the moment the tracer is
 * asked for a span, or the order of calls on it, may see the client's
 * stand-in and its timing, and a tracer that looks spans or links up by
 * their identity as objects may not find the stand-in or the link it was
 * given, while what the tracer exports from a span's ids and fields is as
 * above. A tracer that throws as it is asked for a span, or as an attribute
 * is written: since the client keeps a span's writes until it decides it,
 * and its `error.type` until it ends, the throw can come later than under
 * the `HttpClient` alone, so that the span can be ended or left unended,
 * and the call can end, otherwise than under the `HttpClient` alone;
 * whatever it does, no span of the client's requests holds a query, the
 * key, a path parameter's value, or a name that holds one, beyond what the
 * limits above allow. A follow runs in a scope of its own, closed as the
 * follow ends; each pull, and that close, runs with the scope of the
 * context it runs in, as under the `HttpClient` alone, so that what either
 * adds to that scope is the caller's, run where the `HttpClient` alone runs
 * it, as above. Whether a failure of a finalizer after the follow's
 * consumer stops is recorded on the follow's own span can differ from the
 * `HttpClient` alone. No span of the client's requests holds a query, the
 * key, a path parameter's value, or a name that holds one, from what the
 * client or the `HttpClient` writes, and the caller gets every failure it
 * would get without it.
 */
export const make = Effect.fn("XrioClient.make")(function*(options: Options) {
  const calls = yield* Calls.make(yield* HttpClient.HttpClient, options)
  return XrioClient.of({
    health: Effect.mapError(calls.health, engineError),
    fetch: (request) => Effect.mapError(calls.fetch(request), engineError),
    fetchUrls: (request) => Effect.mapError(calls.fetchUrls(request), engineError),
    search: (request) => Effect.mapError(calls.search(request), engineError),
    map: (request) => Effect.mapError(calls.map(request), engineError),
    batch: {
      submit: (request) => Effect.mapError(calls.submitBatch(request), engineError)
    },
    crawl: {
      submit: (request) => Effect.mapError(calls.submitCrawl(request), engineError)
    },
    jobs: {
      get: (id) => Effect.mapError(calls.getJob(id), engineError),
      events: (id, following) => Stream.mapError(calls.jobEvents(id, following), engineError),
      pages: (id, reading) => Effect.mapError(calls.jobPart(id, reading), engineError),
      everyPage: (id) => Stream.mapError(calls.everyJobPage(id), engineError),
      cancel: (id) => Effect.mapError(calls.cancelJob(id), engineError)
    },
    playbooks: {
      show: (site) => Effect.mapError(calls.showPlaybook(site), engineError),
      reset: (site) => Effect.mapError(calls.resetPlaybook(site), engineError)
    }
  })
})

/** The client `make` makes, as a layer. */
export const layer = (options: Options) => Layer.effect(XrioClient, make(options))
