// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import {
  Blocked,
  BlockVerdict,
  type FetchRequest,
  type FetchResponse,
  ForbiddenTarget,
  Internal,
  InvalidRequest,
  type Meta,
  NavigationFailed,
  type ResolvedMode,
  Timeout,
  type Verdict as VerdictName
} from "@xrio/contract"
import {
  type CdpConnectionClosed,
  type CdpProtocolError,
  type CdpTimeout,
  Page,
  type Protocol,
  type Targets
} from "@xrio/driver"
import { Cause, Clock, Context, Duration, Effect, Exit, Layer, Option, Schema, Scope, Stream } from "effect"
import { randomUUID } from "node:crypto"
import { Cache } from "./Cache.ts"
import type { DiagnosticOptions, DiagnosticResult } from "./Diagnostic.ts"
import { Guard } from "./Guard.ts"
import type { PersonaUnavailable } from "./PersonaSelection.ts"
import { Playbooks } from "./Playbook.ts"
import { type Answer, type NoTurnInTime, Politeness, type Turn, turnAfter } from "./Politeness.ts"
import type { InvalidProxySource, RelayUnavailable } from "./Relay.ts"
import { type CountryUnavailable, type OsUnavailable, type Session, SessionPool } from "./SessionPool.ts"
import * as Site from "./Site.ts"
import * as Telemetry from "./Telemetry.ts"
import * as Verdict from "./Verdict.ts"

/** The errors a Fetch can end with. */
export type FetchError = InvalidRequest | ForbiddenTarget | Blocked | NavigationFailed | Timeout | Internal

/** How to run a Fetch. */
export interface FetchOptions {
  /**
   * The request's id, in `meta`, on every log line and span of the Fetch, so
   * that an interface can also report it with an error. A new one if not given.
   */
  readonly requestId?: string
}

/**
 * The page's Site is held, by its errors or its `Retry-After`, past the time
 * the page has, until `heldUntil`, in milliseconds since the epoch, so the
 * page was not loaded: the error of `Fetcher.fetchUnlessHeld`, whose caller
 * can ask for the page again then.
 */
export class SiteHeld extends Schema.TaggedError<SiteHeld>()("SiteHeld", {
  site: Schema.String,
  heldUntil: Schema.Number
}) {}

/** Carries out Fetches: one URL in, its content in the requested Formats out. */
export class Fetcher extends Context.Service<Fetcher, {
  /**
   * Fetches `request.url` in a Fresh Session and returns its content with
   * how it was obtained, or, when the request allows a maximum age above 0,
   * a result cached within it (`Cache`). `timeoutMs` bounds the live load
   * alone, from its start: reading and writing the cache come on top. A
   * page the site refused is the error `Blocked`, never a result; the site's
   * own error pages, such as a 404 with content, are results with their
   * status.
   *
   * A site may refuse a page with one that runs a check in the browser and,
   * once the check passes, replaces itself with the page asked for. So after
   * a document the Verdict reads as a block, the Fetch waits for the page to
   * navigate itself, and judges the document it brings, until the time the
   * request gives the page runs out: `timeoutMs`, less a tenth kept for
   * reading and rendering. A refusal that never replaces itself is `Blocked`
   * once that time is up, within `timeoutMs`; Chrome's own error page for a
   * refusal without a body runs nothing of the site's, and is not waited for.
   *
   * For now there is one attempt, in `headless` Mode, which `auto` means, or
   * in `http` Mode when the request asks for it. In `http` Mode the
   * Session's page navigates with its document held at the response, so the
   * site gets a navigation's request and nothing after it, and the Formats
   * are made of what the server sent; see `Page.navigateHeld` for how a
   * redirect's requests differ. A refusal is judged as sent, since nothing of
   * it runs. A response that is neither HTML nor text, such as an image or a
   * PDF, or a file to download, is the error `InvalidRequest`, which names it.
   *
   * In either Mode, when the page fails on its Session's exit before any site
   * has read the request (see {@link failedOnItsExit}), the attempt loads the
   * page once more, in a new Session on another exit, if Sessions leave
   * through a Proxy Source and the request has time left.
   *
   * Each page loaded is one of its Site's requests, under the politeness
   * limits (`Politeness`): it waits for its turn, and a Fetch that gets none
   * before the time for its page runs out fails with `Timeout`.
   *
   * The attempt teaches its Site's Playbook how it ended (see
   * {@link verdictOf}), and the Engine's metrics count it and time the
   * Fetch (`Telemetry`).
   */
  readonly fetch: (request: FetchRequest, options?: FetchOptions) => Effect.Effect<FetchResponse, FetchError>
  /**
   * Fetches as `fetch` does, for a caller that would rather have a page late
   * than not at all and can ask for it again, as the job queue can: a page
   * whose Site's errors or `Retry-After` hold it past the page's time, until
   * no later than `maxSiteWaitMs` from when the page finds the hold, fails
   * with `SiteHeld` instead of `Timeout`, which says when the hold ends.
   */
  readonly fetchUnlessHeld: (
    request: FetchRequest,
    options: FetchOptions & { readonly maxSiteWaitMs: number }
  ) => Effect.Effect<FetchResponse, FetchError | SiteHeld>
  /**
   * Runs one diagnostic attempt through the same Session Pool and Verdict
   * inspection as Fetch. Retains refused and partial pages for measurement,
   * without turning them into successful Fetch responses. Loads the page
   * again only as Fetch does, after it failed on its Session's exit, and
   * notes it. Each page loaded waits for its turn among its Site's requests
   * as a Fetch's does, and one that gets none in time fails with `Timeout`.
   * It loads its page, so it refuses `http` Mode.
   */
  readonly diagnose: (
    request: FetchRequest,
    options: DiagnosticOptions
  ) => Effect.Effect<DiagnosticResult, FetchError>
}>()("xrio/engine/Fetcher") {}

// Shares of a request's time: at most this much for checking the Session's
// Exit IP, which the Session can do without; and this much kept, once the
// wait for the page ends, for reading and rendering it.
const checkShare = 0.3
const renderShare = 0.1

const isBlock = Schema.is(BlockVerdict)

/**
 * A URL without its query and fragment, for messages and traces, which must
 * not record query strings: they can hold tokens.
 */
const withoutQuery = (url: string) => {
  const parsed = new URL(url)
  return `${parsed.origin}${parsed.pathname}`
}

/** A response header's value, whatever the case of its name. */
const headerOf = (headers: Readonly<Record<string, unknown>>, name: string): string | undefined => {
  const value = Object.entries(headers).find(([candidate]) => candidate.toLowerCase() === name)?.[1]
  return typeof value === "string" ? value : undefined
}

/**
 * Refuses a request the Fetcher cannot carry out, before anything starts for
 * it: a Mode not available yet, or a URL the Guard refuses. The Relay
 * refuses such a URL too, but only as a network error; this says why.
 */
export const checkRequest = Effect.fn("Fetcher.checkRequest")(
  function*(request: FetchRequest, guard: Guard["Service"]) {
    if (request.mode === "headed") {
      return yield* new InvalidRequest({ message: "The headed Mode is not available yet; use auto, http or headless" })
    }
    return yield* guard.checkHost(new URL(request.url).hostname).pipe(
      Effect.asVoid,
      Effect.mapError((error) =>
        new ForbiddenTarget({
          message: `The Guard refuses ${withoutQuery(request.url)}: ${error.reason}`,
          url: request.url
        })
      )
    )
  }
)

/** The error for a Session that cannot be in the country asked for. */
export const countryRefused = (error: CountryUnavailable) =>
  new InvalidRequest({ message: `Cannot fetch from ${error.country}: ${error.reason}` })

/** The error for a Session that cannot present the operating system asked for. */
export const osRefused = (error: OsUnavailable) =>
  new InvalidRequest({ message: `Cannot present ${error.os}: ${error.reason}` })

/**
 * The error for a page closed because one of its targets was not set up, its
 * set-up having failed or taken too long: the browser's failure, which a new
 * Session may not meet.
 */
export const notSetUp = (error: Targets.TargetNotSetUp) =>
  new NavigationFailed({ message: error.message, reason: "TARGET_NOT_SET_UP" })

/**
 * Runs `effect` with the Session's page, failing as soon as one of the
 * Session's targets is not set up: its page is then closed, and whatever
 * `effect` reads of it would fail without naming the cause.
 */
const whileSetUp = <A, E, R>(session: Session, effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, session.failed)

/**
 * Where a Fetch arrives from when its caller names nothing: a link on
 * Google's results. That is a common way to reach a page for the first time,
 * where a first visit with no referer reads as an address typed in or opened
 * from outside the browser. The results page's policy, `origin`, sends its
 * origin alone, to an http page too.
 */
const defaultArrival = { referrer: "https://www.google.com/", referrerPolicy: "origin" } as const

/**
 * Refuses a referer the browser would send unlike any visit from a link:
 * only Xrio Browser's Sessions arrive from a referrer as a link on the
 * referring page does, and any other Chrome sends it with
 * `Sec-Fetch-Site: none`.
 */
const checkReferer = (request: FetchRequest, pool: SessionPool["Service"]) =>
  request.referer === undefined || request.referer === null || pool.xrioBrowser
    ? Effect.void
    : Effect.fail(
      new InvalidRequest({
        message: "A referer needs Xrio Browser: this browser would send it as no visit from a link does"
      })
    )

/**
 * Where the navigation to the request's URL arrives from: no page, when the
 * caller asks for none; the caller's referer; or, when it names nothing,
 * {@link defaultArrival} in Xrio Browser, the one browser that arrives from a
 * referrer as a link does. Every Fetch's page is its Fresh Session's first
 * visit to the Site, which is where the default belongs.
 */
const navigateOptions = (
  request: FetchRequest,
  pool: SessionPool["Service"]
): Pick<Page.NavigateOptions, "referrer" | "referrerPolicy"> => {
  if (request.referer === null) return {}
  if (request.referer !== undefined) return { referrer: request.referer }
  return pool.xrioBrowser ? defaultArrival : {}
}

/** A document's response, as the politeness limits read it. */
const respondedWith = (response: Protocol.Network.Response): Answer => ({
  _tag: "Responded",
  status: response.status,
  retryAfter: headerOf(response.headers, "retry-after")
})

/** The error of a request whose page the Site's limits give no turn or start in time. */
const noTurn = (request: FetchRequest) => (error: NoTurnInTime) =>
  new Timeout({
    message: `${withoutQuery(request.url)} had no turn among ${error.site}'s requests in time: ${error.reason}`,
    timeoutMs: request.timeoutMs
  })

/**
 * The error of a request whose page the Site's limits give no turn or start
 * in time: `SiteHeld` when they hold the Site until no later than
 * `maxSiteWaitMs` from now, and otherwise as `noTurn` gives it.
 */
const heldOrNoTurn = (request: FetchRequest, maxSiteWaitMs: number) => (error: NoTurnInTime) =>
  Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    if (error.heldUntil !== undefined && error.heldUntil - now <= maxSiteWaitMs) {
      return yield* new SiteHeld({ site: error.site, heldUntil: error.heldUntil })
    }
    return yield* noTurn(request)(error)
  })

/**
 * Navigates in a turn among the Site's requests, once it has started, and
 * tells the Site's limits how the site answered: every response to the
 * page's documents as it arrives, for as long as the calling scope, the
 * Session's, lasts, so that a `Retry-After` holds the Site while a page
 * still loads, or once it has replaced itself; and that it gave no answer
 * when the navigation failed on the network before any response, unless it
 * failed on the Session's exit, which no site saw, or found a file to
 * download.
 */
const navigateInTurn = Effect.fn("Fetcher.navigateInTurn")(
  function*(turn: Turn, page: Page.Page, url: string, options: Page.NavigateOptions) {
    let responded = false
    const responses = yield* Page.observeDocumentResponses(page)
    yield* Effect.forkScoped(Stream.runForEach(responses, (response) => {
      responded = true
      return turn.answered(respondedWith(response))
    }))
    return yield* Page.navigate(page, url, options).pipe(
      Effect.tapError((error) =>
        error instanceof Page.NavigationError && !responded && !toldNothingOfItsSite(error)
          ? turn.answered({ _tag: "NoResponse" })
          : Effect.void
      )
    )
  }
)

/** The browser's error name without its `net::` prefix, as the contract writes it. */
const errorName = (reason: string) => reason.replace(/^net::/, "")

/**
 * The browser's errors for a navigation that failed on its route, which
 * another exit can cure: its TLS handshake failed, or the proxy opened no
 * tunnel to the site. Some exits of a residential pool pass a Session's Exit
 * IP check and then fail every TLS handshake, answering it with plain HTTP or
 * a TLS alert, while another exit of the pool loads the page. A site that
 * refuses a request it has read, by closing or resetting the connection,
 * gives other errors, which a route can give too: those are never tried
 * again, so that a site's refusal never is.
 */
const exitFailures: ReadonlySet<string> = new Set([
  "net::ERR_SSL_PROTOCOL_ERROR",
  "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
  "net::ERR_TUNNEL_CONNECTION_FAILED"
])

/**
 * Whether a navigation failed on its Session's exit before any site read its
 * request: with one of the route's errors, which come before a request is
 * sent, and with none of its requests sent or redirected first. Chrome gives
 * the same errors for a TLS connection that breaks after the request, so the
 * error alone does not tell. Loading the page again on another exit then
 * sends no site a request twice.
 */
export const failedOnItsExit = (error: Page.NavigationError): boolean =>
  !error.requestSent && exitFailures.has(error.reason)

/**
 * Whether a failed navigation tells nothing of how its site answers: it found
 * a file to download, or it failed on its Session's exit (see
 * {@link failedOnItsExit}). Neither the politeness limits nor a Playbook
 * learns from it.
 */
const toldNothingOfItsSite = (error: Page.NavigationError): boolean => error.download || failedOnItsExit(error)

/** When the request's time for its page ends: `timeoutMs` past `startedAt`, less what reading and rendering keep. */
const pageDeadline = (request: FetchRequest, startedAt: number) => startedAt + request.timeoutMs * (1 - renderShare)

/** The request's time left, past `startedAt`. */
const timeLeft = Effect.fn("Fetcher.timeLeft")(function*(request: FetchRequest, startedAt: number) {
  return request.timeoutMs - ((yield* Clock.currentTimeMillis) - startedAt)
})

/**
 * A held response's headers as the browser's DevTools reports a response's:
 * one entry a name, the values of a repeated one joined by line breaks.
 */
const joinedHeaders = (headers: ReadonlyArray<{ readonly name: string; readonly value: string }>) => {
  const joined: Record<string, string> = {}
  for (const { name, value } of headers) {
    const known = Object.keys(joined).find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ?? name
    const before = joined[known]
    joined[known] = before === undefined ? value : `${before}\n${value}`
  }
  return joined
}

/** Reads which document the page holds, as `Page.observeDocument` returns it. */
type DocumentSnapshot = Effect.Success<ReturnType<typeof Page.observeDocument>>

/**
 * The page's current document and its HTML, both of the same document: a
 * page that navigates while it is read is read again. For an HTTP error
 * without a body, the document is Chrome's own error page: nothing of it is
 * the site's.
 */
const readDocument = Effect.fn("Fetcher.readDocument")(function*(page: Page.Page, snapshot: DocumentSnapshot) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = yield* snapshot()
    const html = before.errorPage ? "" : yield* Page.content(page)
    const after = yield* snapshot()
    if (before.loaderId === after.loaderId) return { navigation: after, html }
  }
  return yield* new Internal({ message: "The document kept changing while it was read" })
})

/**
 * Waits for the page to replace the document `from` with one of its own, a
 * navigation the page starts itself, until that document reaches `until` as
 * `Page.navigate` counts it, or until `deadline`; checked at least once. The
 * page's document when the wait ends.
 */
const awaitOwnNavigation = Effect.fn("Fetcher.awaitOwnNavigation")(function*(
  snapshot: DocumentSnapshot,
  from: Protocol.Network.LoaderId | undefined,
  until: "load" | "networkQuiet",
  deadline: number
) {
  while (true) {
    const current = yield* snapshot()
    if (current.loaderId !== from && current.loaded && (until === "load" || current.networkQuiet)) return current
    const left = deadline - (yield* Clock.currentTimeMillis)
    if (left <= 0) return current
    yield* Effect.sleep(Duration.millis(Math.min(100, left)))
  }
})

const failures = () => ({
  CountryUnavailable: (error: CountryUnavailable) => Effect.fail(countryRefused(error)),
  OsUnavailable: (error: OsUnavailable) => Effect.fail(osRefused(error)),
  InvalidProxySource: (error: InvalidProxySource) =>
    Effect.fail(new Internal({ message: `The Proxy Source: ${error.reason}` })),
  RelayUnavailable: (error: RelayUnavailable) => Effect.fail(new Internal({ message: `The Relay: ${error.reason}` })),
  PersonaUnavailable: (error: PersonaUnavailable) =>
    Effect.fail(new Internal({ message: `No Persona for the Session: ${error.reason}` })),
  CdpProtocolError: (error: CdpProtocolError) =>
    Effect.fail(new Internal({ message: `The browser: ${error.message}` })),
  CdpConnectionClosed: (error: CdpConnectionClosed) =>
    Effect.fail(new Internal({ message: `The browser: ${error.reason}` })),
  CdpTimeout: (error: CdpTimeout) =>
    Effect.fail(new Internal({ message: `The browser did not answer ${error.method} in time` })),
  TargetNotSetUp: (error: Targets.TargetNotSetUp) => Effect.fail(notSetUp(error))
})

/** A typed operation failure, without browser protocol payloads. */
const diagnosticError = (error: { readonly _tag: string }) => ({
  type: error._tag === "PageCrashed" ? "NavigationFailed" as const : "Internal" as const,
  message: error._tag === "PageCrashed" ?
    "PAGE_CRASHED"
    : "message" in error && typeof error.message === "string" ?
    error.message
    : "reason" in error && typeof error.reason === "string" ?
    error.reason
    : error._tag
})

/**
 * The Verdict an attempt ended with, for its Site's Playbook to learn from:
 * its page's, a block's included; `error` when the page could not be loaded,
 * or its renderer crashed; `timeout` when it did not answer in time. An
 * attempt that tells nothing of its Site has none: a file to download; in
 * `http` Mode, a response that is no page, such as an image or a PDF; a
 * failure of the Engine's own; an attempt cut short; and a page that failed
 * with one of the errors of a Session's exit before any request was sent
 * ({@link failedOnItsExit}). Through a Proxy Source, such a page failed on
 * its Session's exit, which no site saw. Direct, it may be the site's, but
 * every Mode makes the same handshake in the same browser, so it tells
 * nothing of which Mode works there. Any other failure to load, such as a
 * certificate the browser refuses, is `error`.
 */
export const verdictOf = (
  exit: Exit.Exit<{ readonly verdict: VerdictName }, { readonly _tag: string }>
): VerdictName | undefined => {
  if (Exit.isSuccess(exit)) return exit.value.verdict
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  if (error instanceof Blocked) return error.verdict
  if (error instanceof Page.NavigationError) return toldNothingOfItsSite(error) ? undefined : "error"
  if (error instanceof NavigationFailed || error instanceof Page.PageCrashed) return "error"
  if (error instanceof Timeout) return "timeout"
  return undefined
}

/** Builds the Fetcher. */
export const make = Effect.fn("Fetcher.make")(function*() {
  const pool = yield* SessionPool
  const content = yield* Content.Content
  const guard = yield* Guard
  const politeness = yield* Politeness
  const cache = yield* Cache
  const playbooks = yield* Playbooks

  const inspect = Effect.fn("Fetcher.inspect")(function*(
    source: Content.Source,
    response: Pick<Protocol.Network.Response, "status" | "headers">
  ) {
    const refreshHeader = headerOf(response.headers, "refresh")
    return Verdict.judge({
      _tag: "Loaded",
      status: response.status,
      signals: yield* content.inspect(source),
      refreshHeaderAfter: refreshHeader === undefined ? undefined : Content.refreshDelayOf(refreshHeader),
      asksForAuthentication: headerOf(response.headers, "www-authenticate") !== undefined
    })
  })

  /**
   * Reads the page's current document and judges it. A document the browser
   * could not load, as when a page replaces itself with an unreachable one,
   * fails with the browser's reason.
   */
  const judged = Effect.fn("Fetcher.judged")(
    function*(request: FetchRequest, page: Page.Page, snapshot: DocumentSnapshot) {
      const { navigation, html } = yield* readDocument(page, snapshot)
      const { networkError, response } = navigation
      if (networkError !== undefined) {
        return yield* new NavigationFailed({
          message: `${withoutQuery(navigation.url)} could not be loaded: ${errorName(networkError)}`,
          reason: errorName(networkError)
        })
      }
      if (response === undefined) {
        return yield* new Internal({
          message: `${withoutQuery(request.url)} went on to a document without an HTTP response, such as a blank page`
        })
      }
      const source = { html, url: navigation.url }
      return { navigation, response, source, verdict: yield* inspect(source, response) }
    }
  )

  /**
   * A Fresh Session for `request`, its page's turn among its Site's
   * requests, and what `load` does with them: open its page and navigate it,
   * telling through `failure` how the navigation failed, if it did. A
   * navigation that failed on the Session's exit ({@link failedOnItsExit})
   * loads once more, in a new Session on another exit and a turn of its own,
   * when Sessions leave through a Proxy Source and the request has time left
   * for a page. The first Session is closed first, and what it carried
   * counts in the new one's `transferred`, as the request's cost. Each
   * Session's Exit IP check gets at most `checkShare` of the time left.
   */
  const inSession = Effect.fn("Fetcher.inSession")(function*<A, E>(
    request: FetchRequest,
    startedAt: number,
    load: (session: Session, turn: Turn) => Effect.Effect<A, E, Scope.Scope>,
    failure: (loaded: A) => Page.NavigationError | undefined
  ) {
    const scope = yield* Scope.Scope
    // Each Session in a scope of its own, so that the first can be closed for the next.
    const attempt = Effect.fn("Fetcher.attemptInSession")(function*() {
      const own = yield* Scope.fork(scope)
      return yield* Effect.gen(function*() {
        // The page's turn, once the Session is ready, keeps its place in
        // flight until the page and the Session have closed.
        const { prepared: session, turn } = yield* turnAfter(
          politeness,
          Site.of(request.url),
          pageDeadline(request, startedAt),
          Effect.gen(function*() {
            return yield* pool.fresh({
              ...(request.country === undefined ? {} : { country: request.country }),
              ...(request.persona?.os === undefined ? {} : { os: request.persona.os }),
              checkMaxWait: Duration.millis((yield* timeLeft(request, startedAt)) * checkShare)
            })
          })
        )
        return { own, session, loaded: yield* whileSetUp(session, load(session, turn)) }
      }).pipe(Scope.provide(own))
    })

    const first = yield* attempt()
    const failed = failure(first.loaded)
    if (
      failed === undefined || !failedOnItsExit(failed) || pool.direct ||
      (yield* Clock.currentTimeMillis) >= pageDeadline(request, startedAt)
    ) {
      return { session: first.session, loaded: first.loaded, retried: undefined }
    }
    yield* Effect.logWarning("The page failed on the Session's exit, so it loads again in a new Session").pipe(
      Effect.annotateLogs({ session: first.session.id, reason: failed.reason })
    )
    const carried = yield* first.session.transferred
    yield* Scope.close(first.own, Exit.void)
    const { session, loaded } = yield* attempt()
    return {
      session: { ...session, transferred: Effect.map(session.transferred, (bytes) => bytes + carried) },
      loaded,
      retried: failed
    }
  })

  /** Fails with `Timeout` when the time for the page ran out while its Session was prepared. */
  const checkTimeLeft = Effect.fn("Fetcher.checkTimeLeft")(function*(request: FetchRequest, deadline: number) {
    return yield* Clock.currentTimeMillis.pipe(
      Effect.filterOrFail(
        (now) => now < deadline,
        () =>
          new Timeout({
            message: `No time was left to load ${withoutQuery(request.url)} after preparing its Session`,
            timeoutMs: request.timeoutMs
          })
      ),
      Effect.asVoid
    )
  })

  /**
   * Opens the Session's page and navigates it to the request's URL, in its
   * turn among its Site's requests, by `deadline`, watching its documents
   * from before the navigation, so that those the page goes on to after it
   * settles are seen too. A navigation the browser could not load at all is
   * returned, for `inSession` to read, and so is a renderer that crashed
   * while loading it, for the attempt to fail with.
   */
  const navigateIn = Effect.fn("Fetcher.navigateIn")(
    function*(request: FetchRequest, session: Session, turn: Turn, deadline: number) {
      yield* checkTimeLeft(request, deadline)
      const page = yield* session.openPage
      const snapshot = yield* Page.observeDocument(page)
      yield* turn.start
      // The time left read now, once the page is open and the request has
      // started, so that the navigation ends by `deadline`.
      const navigation = yield* navigateInTurn(turn, page, request.url, {
        maxWait: Duration.millis(deadline - (yield* Clock.currentTimeMillis)),
        ...navigateOptions(request, pool)
      }).pipe(Effect.catchTags({
        NavigationError: (error) => Effect.succeed(error),
        PageCrashed: (error) => Effect.succeed(error)
      }))
      return { page, snapshot, navigation }
    }
  )

  /**
   * Judges the page a navigation reached, by `deadline`; a navigation the
   * browser could not load, or whose renderer crashed, fails with its error,
   * and a block is the error `Blocked`. A page that was first a block and
   * then replaced itself with one that is not, as a check in the browser
   * does once it passes, gives how long that took, from the block's Verdict
   * to the new page's.
   */
  const attempt = Effect.fn("Fetcher.attempt")(function*(
    request: FetchRequest,
    page: Page.Page,
    snapshot: DocumentSnapshot,
    navigation: Page.Navigation | Page.NavigationError | Page.PageCrashed,
    deadline: number
  ) {
    const { url } = request
    if (navigation instanceof Page.NavigationError || navigation instanceof Page.PageCrashed) return yield* navigation
    if (navigation.response === undefined) {
      return navigation.loaded
        ? yield* new Internal({
          message: `${withoutQuery(url)} went on to a document without an HTTP response, such as a blank page`
        })
        : yield* new Timeout({ message: `${withoutQuery(url)} did not answer in time`, timeoutMs: request.timeoutMs })
    }

    let read = yield* judged(request, page, snapshot)
    const blockedAt = isBlock(read.verdict) ? yield* Clock.currentTimeMillis : undefined
    // A check in a frame of another site can pass after the page's own
    // network has gone quiet, where the navigation ends; the page then
    // replaces itself. Each document the Verdict reads as a block waits for
    // that, as long as the page has time. Chrome's own error page runs
    // nothing of the site's, so it never replaces itself.
    while (isBlock(read.verdict) && !read.navigation.errorPage && (yield* Clock.currentTimeMillis) < deadline) {
      const reached = yield* awaitOwnNavigation(snapshot, read.navigation.loaderId, "networkQuiet", deadline)
      if (reached.loaderId === read.navigation.loaderId) break
      read = yield* judged(request, page, snapshot)
    }
    const { response, verdict } = read
    yield* Effect.annotateCurrentSpan({ "fetch.status": response.status, "fetch.verdict": verdict })
    if (isBlock(verdict)) {
      return yield* new Blocked({
        message: `The site refused ${withoutQuery(read.navigation.url)} (HTTP ${response.status})`,
        verdict,
        attempts: 1
      })
    }
    return {
      ...read,
      clearedAfterMs: blockedAt === undefined ? undefined : (yield* Clock.currentTimeMillis) - blockedAt
    }
  })

  /**
   * Teaches the Site's Playbook how an attempt in `mode` ended, if it tells
   * anything of the Site ({@link verdictOf}), and counts it in the Engine's
   * metrics. A Playbook that cannot learn is logged, and the Fetch goes on:
   * its page is no worse for it.
   */
  const learn = Effect.fn("Fetcher.learn")(function*(
    request: FetchRequest,
    mode: ResolvedMode,
    exit: Exit.Exit<
      { readonly verdict: VerdictName; readonly clearedAfterMs?: number | undefined },
      { readonly _tag: string }
    >
  ) {
    const verdict = verdictOf(exit)
    if (verdict === undefined) return
    const site = Site.of(request.url)
    yield* Telemetry.recordAttempt({ site, mode, verdict })
    const clearedAfterMs = Exit.isSuccess(exit) ? exit.value.clearedAfterMs : undefined
    yield* playbooks.record({
      site,
      mode,
      verdict,
      ...(clearedAfterMs === undefined ? {} : { clearedAfterMs })
    }).pipe(
      Effect.catchTag(
        "PlaybookFailed",
        (error) =>
          Effect.logWarning("The Site's Playbook could not learn from the attempt").pipe(
            Effect.annotateLogs({ reason: error.reason })
          )
      )
    )
  })

  /**
   * Opens the Session's page and navigates it to the request's URL held at
   * its response, in its turn among its Site's requests, by `deadline`:
   * `None` when no response came in time. It tells the Site's limits how the
   * site answered, as `navigateInTurn` does for a loaded page: the held
   * response as its headers arrive, before its body, or no answer when the
   * navigation failed on the network, unless it failed on the Session's exit,
   * which no site saw. A navigation the browser could not load at all is
   * returned, for `inSession` to read.
   */
  const holdIn = Effect.fn("Fetcher.holdIn")(
    function*(request: FetchRequest, session: Session, turn: Turn, deadline: number) {
      yield* checkTimeLeft(request, deadline)
      const page = yield* session.openPage
      yield* turn.start
      // The time left read now, once the page is open and the request has
      // started, so that the navigation ends by `deadline`.
      const held = yield* Page.navigateHeld(page, request.url, {
        maxWait: Duration.millis(deadline - (yield* Clock.currentTimeMillis)),
        ...navigateOptions(request, pool),
        // As its headers arrive, so that a `Retry-After` holds the Site while its body still comes.
        onHeld: ({ status, headers }) =>
          turn.answered({ _tag: "Responded", status, retryAfter: headerOf(joinedHeaders(headers), "retry-after") })
      }).pipe(Effect.catchTag("NavigationError", Effect.succeed))
      if (held instanceof Page.NavigationError && !failedOnItsExit(held)) yield* turn.answered({ _tag: "NoResponse" })
      return held
    }
  )

  /**
   * Reads the response a held navigation reached as a page and judges it as
   * sent: nothing of it ran, so a refusal cannot replace itself. A navigation
   * the browser could not load fails with its error, a block is the error
   * `Blocked`, and a response that is no page, `InvalidRequest`.
   */
  const attemptHeld = Effect.fn("Fetcher.attemptHeld")(
    function*(request: FetchRequest, held: Option.Option<Page.HeldResponse> | Page.NavigationError) {
      if (held instanceof Page.NavigationError) return yield* held
      if (Option.isNone(held)) {
        return yield* new Timeout({
          message: `${withoutQuery(request.url)} did not answer in time`,
          timeoutMs: request.timeoutMs
        })
      }
      const { url, status, body } = held.value
      const headers = joinedHeaders(held.value.headers)
      const served = Content.readServed({ body, headers: held.value.headers })
      if (served._tag === "Download") {
        return yield* new InvalidRequest({
          message: `${withoutQuery(url)} is a file to download, ${served.mediaType}; Xrio fetches pages`
        })
      }
      if (served._tag === "NotAPage") {
        return yield* new InvalidRequest({
          message: `${withoutQuery(url)} is ${served.mediaType}, not a page; Xrio fetches pages`
        })
      }
      const source = { html: served.html, url }
      const verdict = yield* inspect(source, { status, headers })
      yield* Effect.annotateCurrentSpan({ "fetch.status": status, "fetch.verdict": verdict })
      if (isBlock(verdict)) {
        return yield* new Blocked({
          message: `The site refused ${withoutQuery(url)} (HTTP ${status})`,
          verdict,
          attempts: 1
        })
      }
      return { url, status, verdict, source, rawHtml: served.text }
    }
  )

  /** The page a Fresh Session loads in `headless` Mode, judged. */
  const loadedPage = Effect.fn("Fetcher.loadedPage")(
    function*(request: FetchRequest, startedAt: number, deadline: number) {
      const { session, loaded } = yield* inSession(
        request,
        startedAt,
        (candidate, turn) => navigateIn(request, candidate, turn, deadline),
        ({ navigation }) => navigation instanceof Page.NavigationError ? navigation : undefined
      )
      const { navigation, response, source, verdict } = yield* whileSetUp(
        session,
        attempt(request, loaded.page, loaded.snapshot, loaded.navigation, deadline)
      ).pipe(Effect.onExit((exit) => learn(request, "headless", exit)))
      return {
        session,
        mode: "headless" as const,
        page: { url: navigation.url, status: response.status, verdict, source, rawHtml: source.html }
      }
    }
  )

  /** The page a Fresh Session's navigation held at its response gives in `http` Mode, judged. */
  const heldPage = Effect.fn("Fetcher.heldPage")(
    function*(request: FetchRequest, startedAt: number, deadline: number) {
      const { session, loaded } = yield* inSession(
        request,
        startedAt,
        (candidate, turn) => holdIn(request, candidate, turn, deadline),
        (held) => held instanceof Page.NavigationError ? held : undefined
      )
      const page = yield* whileSetUp(session, attemptHeld(request, loaded)).pipe(
        Effect.onExit((exit) => learn(request, "http", exit))
      )
      return { session, mode: "http" as const, page }
    }
  )

  // The Fetch, whose page's lack of a turn in time fails as `whenNoTurn`
  // says: `fetch` and `fetchUnlessHeld` each give their own error.
  const run = Effect.fn("Fetcher.fetch")(function*<E>(
    request: FetchRequest,
    requestId: string,
    whenNoTurn: (error: NoTurnInTime) => Effect.Effect<never, E>
  ) {
    const startedAt = yield* Clock.currentTimeMillis
    const { formats, fullPage, timeoutMs, url } = request
    yield* Effect.annotateCurrentSpan({ "fetch.requestId": requestId, "fetch.host": new URL(url).hostname })

    yield* checkRequest(request, guard)
    yield* checkReferer(request, pool)

    const fetched = Effect.scoped(Effect.gen(function*() {
      // The page's time counts from the live load's start, after any look
      // into the cache, as `timeoutMs` does. `total` counts from the Fetch's
      // start to its result, but not the time the cache then takes to keep it.
      const loadStartedAt = yield* Clock.currentTimeMillis
      const deadline = pageDeadline(request, loadStartedAt)
      const { session, mode, page } = request.mode === "http"
        ? yield* heldPage(request, loadStartedAt, deadline)
        : yield* loadedPage(request, loadStartedAt, deadline)
      const rendered = yield* content.render(page.source, { formats, fullPage, mode })
      const meta: Meta = {
        requestId,
        status: page.status,
        verdict: page.verdict,
        mode,
        session: {
          id: session.id,
          os: session.os,
          ...(session.exitCountry === undefined ? {} : { exitCountry: session.exitCountry })
        },
        cached: false,
        timingsMs: { total: (yield* Clock.currentTimeMillis) - startedAt },
        cost: { bytes: yield* session.transferred, llmTokens: 0 }
      }
      // In `http` Mode, the HTML before cleaning is what the server sent, even text the page shows in a `<pre>`.
      const data = { url: page.url, ...rendered, ...(rendered.rawHtml === undefined ? {} : { rawHtml: page.rawHtml }) }
      const result: FetchResponse = { data, meta }
      return result
    }))

    // The time limit is the page's: a result loaded in time is returned
    // whether or not the cache then keeps it. A result from the cache loads
    // no page, so it takes no turn of its Site.
    const live = fetched.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new Timeout({ message: `The fetch took longer than ${timeoutMs} ms`, timeoutMs }))
      })
    )
    return yield* cache.through(request, { requestId, startedAt }, live).pipe(
      Effect.catchTag("NavigationError", (error) =>
        Effect.fail(
          error.download
            ? new InvalidRequest({ message: `${withoutQuery(url)} is a file to download; Xrio fetches pages` })
            : new NavigationFailed({
              message: `${withoutQuery(url)} could not be loaded: ${errorName(error.reason)}`,
              reason: errorName(error.reason)
            })
        )),
      Effect.catchTag(
        "PageCrashed",
        () =>
          Effect.fail(
            new NavigationFailed({
              message: `The page's renderer crashed while loading ${withoutQuery(url)}`,
              reason: "PAGE_CRASHED"
            })
          )
      ),
      Effect.catchTag(
        "NotHeld",
        () => Effect.fail(new Internal({ message: `The browser loaded ${withoutQuery(url)} instead of holding it` }))
      ),
      Effect.catchTag(
        "UnreadableContent",
        (error) => Effect.fail(new Internal({ message: `The page could not be read: ${error.reason}` }))
      ),
      Effect.catchTags(failures()),
      Effect.catchTag("NoTurnInTime", whenNoTurn)
    )
  })

  const runWithId = <E extends { readonly _tag: string }>(
    request: FetchRequest,
    options: FetchOptions,
    whenNoTurn: (error: NoTurnInTime) => Effect.Effect<never, E>
  ) =>
    Effect.suspend(() => {
      const requestId = options.requestId ?? randomUUID()
      return run(request, requestId, whenNoTurn).pipe(
        Telemetry.timeFetch(request.url),
        Effect.annotateLogs({ requestId })
      )
    })

  const fetch = (request: FetchRequest, options: FetchOptions = {}) =>
    runWithId(request, options, (error) => Effect.fail(noTurn(request)(error)))

  const fetchUnlessHeld = (request: FetchRequest, options: FetchOptions & { readonly maxSiteWaitMs: number }) =>
    runWithId(request, options, heldOrNoTurn(request, options.maxSiteWaitMs))

  const diagnose = Effect.fn("Fetcher.diagnose")(function*(request: FetchRequest, options: DiagnosticOptions) {
    const startedAt = yield* Clock.currentTimeMillis
    if (request.mode !== "auto" && request.mode !== "headless") {
      return yield* new InvalidRequest({
        message: `A diagnostic attempt loads its page in headless Mode, not ${request.mode}: use auto or headless`
      })
    }
    yield* checkRequest(request, guard)
    yield* checkReferer(request, pool)
    return yield* Effect.scoped(Effect.gen(function*() {
      const notes: Array<string> = []
      // Reserve time for partial-page capture rather than destroying the
      // Session when a wait consumes the request's entire budget.
      const remaining = Effect.fn("Fetcher.diagnosticBudget")(function*() {
        return Math.max(0, pageDeadline(request, startedAt) - (yield* Clock.currentTimeMillis))
      })
      const { session, loaded, retried } = yield* inSession(
        request,
        startedAt,
        (candidate, turn) =>
          Effect.gen(function*() {
            const page = yield* candidate.openPage
            const snapshot = yield* Page.observeDocument(page)
            const waitForNetwork = yield* Page.observeNetwork(page)
            yield* turn.start
            const pageStartedAt = yield* Clock.currentTimeMillis
            const loadBudget = Math.min(options.loadTimeoutMs, yield* remaining())
            const navigated = yield* navigateInTurn(turn, page, request.url, {
              maxWait: Duration.millis(loadBudget),
              until: "load",
              ...navigateOptions(request, pool)
            }).pipe(
              Effect.map((navigation) => ({ navigation, error: undefined, failure: undefined })),
              Effect.catchTags({
                NavigationError: (failure) =>
                  Effect.succeed({
                    navigation: undefined,
                    error: {
                      type: failure.download ? "InvalidRequest" as const : "NavigationFailed" as const,
                      message: errorName(failure.reason)
                    },
                    failure
                  }),
                PageCrashed: () =>
                  Effect.succeed({
                    navigation: undefined,
                    error: { type: "NavigationFailed" as const, message: "PAGE_CRASHED" },
                    failure: undefined
                  })
              })
            )
            return { page, snapshot, waitForNetwork, pageStartedAt, navigated }
          }),
        ({ navigated }) => navigated.failure
      )
      const { page, snapshot, waitForNetwork, pageStartedAt, navigated } = loaded
      if (retried !== undefined) {
        notes.push(
          `the first Session's exit failed the page with ${errorName(retried.reason)}; loaded again in a new Session`
        )
      }
      let operationError: DiagnosticResult["error"] = navigated.error
      let retained: {
        navigation: Page.Navigation & {
          networkError: string | undefined
          loaderId: Protocol.Network.LoaderId | undefined
        }
        html: string
      } = {
        navigation: {
          ...(navigated.navigation ?? { url: request.url, loaded: false, networkQuiet: false, errorPage: false }),
          networkError: undefined,
          loaderId: undefined
        },
        html: ""
      }
      // Retain an initial document before optional waits. Later failures can
      // then return that evidence with an error and an explicit stale note.
      const capture = Effect.fn("Fetcher.captureDiagnostic")(function*() {
        return yield* readDocument(page, snapshot).pipe(
          Effect.map((read) => {
            retained = read
            return true
          }),
          Effect.catch((error) => {
            operationError ??= diagnosticError(error)
            notes.push("final capture failed; retained the last observed document")
            return Effect.succeed(false)
          })
        )
      })
      // Whether the page commits and loads a document other than `from` by
      // `deadline`, a navigation it starts itself.
      const navigatedItself = Effect.fn("Fetcher.navigatedItself")(function*(
        from: Protocol.Network.LoaderId | undefined,
        deadline: number
      ) {
        return yield* awaitOwnNavigation(snapshot, from, "load", deadline).pipe(
          Effect.map((reached) => reached.loaderId !== from && reached.loaded),
          Effect.catch((error) => {
            operationError = diagnosticError(error)
            return Effect.succeed(false)
          })
        )
      })
      // Whether the retained document is one the Verdict reads as a block: a
      // thin page the site refused, which may still run a check. Only a
      // refused page's document is inspected, so other pages cost nothing.
      // A failed inspection waits for nothing; the final inspection, of the
      // document the attempt then reads, records its error.
      const retainedIsBlock = Effect.fn("Fetcher.retainedIsBlock")(function*() {
        const { navigation, html } = retained
        if (navigation.response === undefined || !Verdict.refuses(navigation.response.status)) return false
        return yield* inspect({ html, url: navigation.url }, navigation.response).pipe(
          Effect.map(isBlock),
          Effect.orElseSucceed(() => false)
        )
      })
      yield* capture()
      if (navigated.navigation !== undefined && !navigated.navigation.loaded) notes.push("load event timed out")
      if (operationError === undefined && options.networkIdleTimeoutMs > 0) {
        const budget = Math.min(options.networkIdleTimeoutMs, yield* remaining())
        const deadline = (yield* Clock.currentTimeMillis) + budget
        let quiet = yield* waitForNetwork(Duration.millis(budget))
        // A site may refuse a page with one that runs a check in the browser
        // and, once the check passes, replaces itself with the page asked for.
        // After a document the Verdict reads as a block, the rest of the
        // budget waits for that navigation, and then for the network of the
        // page it brings.
        const status = retained.navigation.response?.status
        if (
          (yield* retainedIsBlock()) && (yield* navigatedItself(retained.navigation.loaderId, deadline))
        ) {
          notes.push(`the page navigated itself after its ${status}`)
          quiet = yield* waitForNetwork(Duration.millis(Math.max(0, deadline - (yield* Clock.currentTimeMillis))))
        }
        if (!quiet) notes.push("network idle timed out")
      }
      if (operationError === undefined && options.assertionTimeoutMs > 0 && (options.selector || options.text)) {
        const assertion = Effect.gen(function*() {
          while (true) {
            const attached = options.selector
              ? yield* Page.hasSelector(page, options.selector)
              : (yield* content.render({ html: yield* Page.content(page), url: request.url }, {
                formats: ["text"],
                fullPage: true,
                mode: "headless"
              })).text?.toLowerCase().includes(options.text?.toLowerCase() ?? "") === true
            if (attached) return
            yield* Effect.sleep("100 millis")
          }
        })
        const seen = yield* assertion.pipe(
          Effect.timeoutOption(Duration.millis(Math.min(options.assertionTimeoutMs, yield* remaining()))),
          Effect.catch((error) => {
            operationError = diagnosticError(error)
            return Effect.succeed(Option.some(undefined))
          })
        )
        if (Option.isNone(seen)) notes.push("assertion did not appear within the wait")
      }
      yield* capture()
      const capturedAt = yield* Clock.currentTimeMillis
      const { navigation, html } = retained
      const url = navigation.url === "about:blank" ? request.url : navigation.url
      if (navigation.networkError !== undefined) {
        operationError = { type: "NavigationFailed", message: errorName(navigation.networkError) }
      }
      // A page closed because one of its targets was not set up says so,
      // rather than what reading the closed page answered. `failed` has
      // failed already, or does not by the time no time has passed.
      if (Option.isSome(yield* Effect.flip(session.failed).pipe(Effect.timeoutOption(Duration.zero)))) {
        operationError = { type: "NavigationFailed", message: "TARGET_NOT_SET_UP" }
      }
      const verdict = operationError !== undefined ? "error" : navigation.response === undefined
        ? "timeout"
        : yield* inspect({ html, url }, navigation.response).pipe(Effect.catch((error) => {
          operationError = diagnosticError(error)
          return Effect.succeed("error" as const)
        }))
      const screenshotBase64 = yield* Page.screenshot(page).pipe(Effect.catch((error) => {
        notes.push(`screenshot failed: ${error._tag}`)
        return Effect.succeed(undefined)
      }))
      const result: DiagnosticResult = {
        url,
        ...(navigation.response === undefined ? {} : { status: navigation.response.status }),
        verdict,
        html,
        ...(screenshotBase64 === undefined ? {} : { screenshotBase64 }),
        session: {
          id: session.id,
          os: session.os,
          ...(session.exitCountry === undefined ? {} : { exitCountry: session.exitCountry }),
          ...(session.personaId === undefined ? {} : { personaId: session.personaId })
        },
        timingsMs: {
          session: pageStartedAt - startedAt,
          page: capturedAt - pageStartedAt,
          total: (yield* Clock.currentTimeMillis) - startedAt
        },
        notes,
        ...(operationError === undefined ? {} : { error: operationError })
      }
      return result
    })).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(request.timeoutMs + 10_000),
        orElse: () =>
          Effect.fail(
            new Timeout({ message: "Diagnostic capture exceeded its time budget", timeoutMs: request.timeoutMs })
          )
      }),
      Effect.catchTag("NoTurnInTime", (error) => Effect.fail(noTurn(request)(error))),
      Effect.catchTags(failures())
    )
  })

  return Fetcher.of({ fetch, fetchUnlessHeld, diagnose })
})

/** The Fetcher as a Layer, for the Engine to provide. */
export const layer = Layer.effect(Fetcher, make())
