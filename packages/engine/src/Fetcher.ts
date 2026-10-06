// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import {
  Blocked,
  BlockVerdict,
  FetchRequest,
  type FetchResponse,
  ForbiddenTarget,
  Internal,
  InvalidRequest,
  type Meta,
  NavigationFailed,
  Timeout
} from "@xrio/contract"
import {
  type CdpConnectionClosed,
  type CdpError,
  type CdpProtocolError,
  type CdpTimeout,
  Page,
  type Protocol
} from "@xrio/driver"
import { Cause, Clock, Context, Duration, Effect, Layer, Option, Schema, type Scope } from "effect"
import { randomUUID } from "node:crypto"
import type * as BrowserRun from "./BrowserRun.ts"
import { DiagnosticOptions, type DiagnosticResult } from "./Diagnostic.ts"
import { Guard } from "./Guard.ts"
import { LocationDatabase } from "./LocationDatabase.ts"
import { type InvalidProxySource, Relay, type RelayUnavailable } from "./Relay.ts"
import * as OwnedSessionPool from "./SessionPool.ts"
import { type CountryUnavailable, type Session, SessionPool } from "./SessionPool.ts"
import { StorageState } from "./StorageState.ts"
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

/** Carries out Fetches: one URL in, its content in the requested Formats out. */
export class Fetcher extends Context.Service<Fetcher, {
  /**
   * Fetches `request.url` in a Fresh Session and returns its
   * content with how it was obtained. A page the site refused is
   * the error `Blocked`, never a result; the site's own error pages, such as
   * a 404 with content, are results with their status.
   *
   * For now there is one attempt, in `headless` Mode, which `auto` means.
   */
  readonly fetch: (request: FetchRequest, options?: FetchOptions) => Effect.Effect<FetchResponse, FetchError>
  /**
   * Runs one diagnostic attempt through the same Session Pool and Verdict
   * inspection as Fetch. Retains refused and partial pages for measurement,
   * without turning them into successful Fetch responses. Never retries.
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
    if (request.mode === "http" || request.mode === "headed") {
      return yield* new InvalidRequest({
        message: `The ${request.mode} Mode is not available yet; use auto or headless`
      })
    }
    return yield* guard.checkHost(new URL(request.url).hostname).pipe(
      Effect.mapError((error) =>
        new ForbiddenTarget({ message: `The Guard refuses ${request.url}: ${error.reason}`, url: request.url })
      )
    )
  }
)

/** The error for a Session that cannot be in the country asked for. */
export const countryRefused = (error: CountryUnavailable) =>
  new InvalidRequest({ message: `Cannot fetch from ${error.country}: ${error.reason}` })

/** The browser's error name without its `net::` prefix, as the contract writes it. */
const errorName = (reason: string) => reason.replace(/^net::/, "")

const failures = () => ({
  CountryUnavailable: (error: CountryUnavailable) => Effect.fail(countryRefused(error)),
  InvalidProxySource: (error: InvalidProxySource) =>
    Effect.fail(new Internal({ message: `The Proxy Source: ${error.reason}` })),
  RelayUnavailable: (error: RelayUnavailable) => Effect.fail(new Internal({ message: `The Relay: ${error.reason}` })),
  ...cdpFailures()
})

const cdpFailures = () => ({
  CdpProtocolError: (error: CdpProtocolError) =>
    Effect.fail(new Internal({ message: `The browser: ${error.message}` })),
  CdpConnectionClosed: (error: CdpConnectionClosed) =>
    Effect.fail(new Internal({ message: `The browser: ${error.reason}` })),
  CdpTimeout: (error: CdpTimeout) =>
    Effect.fail(new Internal({ message: `The browser did not answer ${error.method} in time` }))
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

const makeCaptures = Effect.fn("Fetcher.makeCaptures")(function*() {
  const content = yield* Content.Content

  const inspect = Effect.fn("Fetcher.inspect")(function*(source: Content.Source, response: Protocol.Network.Response) {
    const refreshHeader = headerOf(response.headers, "refresh")
    return Verdict.judge({
      _tag: "Loaded",
      status: response.status,
      signals: yield* content.inspect(source),
      refreshHeaderAfter: refreshHeader === undefined ? undefined : Content.refreshDelayOf(refreshHeader)
    })
  })

  /** Loads the page in the Session and judges it, within `maxWait`; a block is the error `Blocked`. */
  const attempt = Effect.fn("Fetcher.attempt")(function*(request: FetchRequest, session: Session, maxWait: number) {
    const { url } = request
    const page = yield* session.openPage
    const navigation = yield* Page.navigate(page, url, { maxWait: Duration.millis(maxWait) })
    const { response } = navigation
    if (response === undefined) {
      return navigation.loaded
        ? yield* new Internal({
          message: `${withoutQuery(url)} went on to a document without an HTTP response, such as a blank page`
        })
        : yield* new Timeout({ message: `${withoutQuery(url)} did not answer in time`, timeoutMs: request.timeoutMs })
    }

    // For an HTTP error without a body, the document is Chrome's own error
    // page: nothing of it is the site's.
    const html = navigation.errorPage ? "" : yield* Page.content(page)
    const source = { html, url: navigation.url }
    const verdict = yield* inspect(source, response)
    yield* Effect.annotateCurrentSpan({ "fetch.status": response.status, "fetch.verdict": verdict })
    if (isBlock(verdict)) {
      return yield* new Blocked({
        message: `The site refused ${withoutQuery(navigation.url)} (HTTP ${response.status})`,
        verdict,
        attempts: 1
      })
    }
    return { navigation, response, source, verdict }
  })

  const fetch = Effect.fn("Fetcher.captureFetch")(function*(
    request: FetchRequest,
    session: Session,
    startedAt: number,
    requestId: string
  ) {
    const { formats, fullPage, timeoutMs, url } = request
    return yield* Effect.gen(function*() {
      const maxWait = timeoutMs * (1 - renderShare) - ((yield* Clock.currentTimeMillis) - startedAt)
      if (maxWait <= 0) {
        return yield* new Timeout({
          message: `No time was left to load ${withoutQuery(url)} after preparing its Session`,
          timeoutMs
        })
      }
      const { navigation, response, source, verdict } = yield* attempt(request, session, maxWait)
      const rendered = yield* content.render(source, { formats, fullPage })
      const meta: Meta = {
        requestId,
        status: response.status,
        verdict,
        mode: "headless",
        session: {
          id: session.id,
          os: session.os,
          ...(session.exitCountry === undefined ? {} : { exitCountry: session.exitCountry })
        },
        cached: false,
        timingsMs: { total: (yield* Clock.currentTimeMillis) - startedAt },
        cost: { bytes: yield* session.transferred, llmTokens: 0 }
      }
      const result: FetchResponse = { data: { url: navigation.url, ...rendered }, meta }
      return result
    }).pipe(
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
        "UnreadableContent",
        (error) => Effect.fail(new Internal({ message: `The page could not be read: ${error.reason}` }))
      ),
      Effect.catchTags(cdpFailures())
    )
  })

  const diagnose = Effect.fn("Fetcher.captureDiagnosticAttempt")(function*(
    request: FetchRequest,
    options: DiagnosticOptions,
    session: Session,
    startedAt: number
  ) {
    return yield* Effect.gen(function*() {
      const notes: Array<string> = []
      const page = yield* session.openPage
      const snapshot = yield* Page.observeDocument(page)
      const waitForNetwork = yield* Page.observeNetwork(page)
      const pageStartedAt = yield* Clock.currentTimeMillis
      // Reserve time for partial-page capture rather than destroying the
      // Session when a wait consumes the request's entire budget.
      const remaining = Effect.fn("Fetcher.diagnosticBudget")(function*() {
        return Math.max(0, request.timeoutMs * (1 - renderShare) - ((yield* Clock.currentTimeMillis) - startedAt))
      })
      const loadBudget = Math.min(options.loadTimeoutMs, yield* remaining())
      const navigated = yield* Page.navigate(page, request.url, {
        maxWait: Duration.millis(loadBudget),
        until: "load"
      }).pipe(
        Effect.map((navigation) => ({ navigation, error: undefined })),
        Effect.catchTags({
          NavigationError: (error) =>
            Effect.succeed({
              navigation: undefined,
              error: {
                type: error.download ? "InvalidRequest" as const : "NavigationFailed" as const,
                message: errorName(error.reason)
              }
            }),
          PageCrashed: () =>
            Effect.succeed({
              navigation: undefined,
              error: { type: "NavigationFailed" as const, message: "PAGE_CRASHED" }
            })
        })
      )
      let operationError: DiagnosticResult["error"] = navigated.error
      let retained: { navigation: Page.Navigation & { networkError: string | undefined }; html: string } = {
        navigation: {
          ...(navigated.navigation ?? { url: request.url, loaded: false, networkQuiet: false, errorPage: false }),
          networkError: undefined
        },
        html: ""
      }
      // Retain an initial document before optional waits. Later failures can
      // then return that evidence with an error and an explicit stale note.
      const capture = Effect.fn("Fetcher.captureDiagnostic")(function*() {
        return yield* Effect.gen(function*() {
          for (let captureAttempt = 0; captureAttempt < 3; captureAttempt++) {
            const before = yield* snapshot()
            const html = before.errorPage ? "" : yield* Page.content(page)
            const after = yield* snapshot()
            if (before.loaderId === after.loaderId) {
              retained = { navigation: after, html }
              return true
            }
          }
          return yield* new Internal({ message: "The document kept changing during diagnostic capture" })
        }).pipe(Effect.catch((error) => {
          operationError ??= diagnosticError(error)
          notes.push("final capture failed; retained the last observed document")
          return Effect.succeed(false)
        }))
      })
      yield* capture()
      if (navigated.navigation !== undefined && !navigated.navigation.loaded) notes.push("load event timed out")
      if (operationError === undefined && options.networkIdleTimeoutMs > 0) {
        const quiet = yield* waitForNetwork(Duration.millis(Math.min(options.networkIdleTimeoutMs, yield* remaining())))
        if (!quiet) notes.push("network idle timed out")
      }
      if (operationError === undefined && options.assertionTimeoutMs > 0 && (options.selector || options.text)) {
        const assertion = Effect.gen(function*() {
          while (true) {
            const attached = options.selector
              ? yield* Page.hasSelector(page, options.selector)
              : (yield* content.render({ html: yield* Page.content(page), url: request.url }, {
                formats: ["text"],
                fullPage: true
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
          ...(session.exitCountry === undefined ? {} : { exitCountry: session.exitCountry })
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
    }).pipe(Effect.catchTags(cdpFailures()))
  })

  return { fetch, diagnose }
})

/** Builds the legacy Fetcher over the supplied shared Session Pool. */
export const make = Effect.fn("Fetcher.make")(function*() {
  const pool = yield* SessionPool
  const guard = yield* Guard
  const captures = yield* makeCaptures()
  const fetch = Effect.fn("Fetcher.fetch")(function*(request: FetchRequest, options: FetchOptions = {}) {
    const startedAt = yield* Clock.currentTimeMillis
    const requestId = options.requestId ?? randomUUID()
    yield* Effect.annotateCurrentSpan({ "fetch.requestId": requestId, "fetch.host": new URL(request.url).hostname })
    yield* checkRequest(request, guard)
    return yield* Effect.scoped(Effect.gen(function*() {
      const session = yield* pool.fresh({
        ...(request.country === undefined ? {} : { country: request.country }),
        checkMaxWait: Duration.millis(request.timeoutMs * checkShare)
      })
      return yield* captures.fetch(request, session, startedAt, requestId)
    })).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(request.timeoutMs),
        orElse: () =>
          Effect.fail(
            new Timeout({
              message: `The fetch took longer than ${request.timeoutMs} ms`,
              timeoutMs: request.timeoutMs
            })
          )
      }),
      Effect.catchTags(failures()),
      Effect.annotateLogs({ requestId })
    )
  })
  const diagnose = Effect.fn("Fetcher.diagnose")(function*(request: FetchRequest, options: DiagnosticOptions) {
    const startedAt = yield* Clock.currentTimeMillis
    yield* checkRequest(request, guard)
    return yield* Effect.scoped(Effect.gen(function*() {
      const session = yield* pool.fresh({
        ...(request.country === undefined ? {} : { country: request.country }),
        checkMaxWait: Duration.millis(request.timeoutMs * checkShare)
      })
      return yield* captures.diagnose(request, options, session, startedAt)
    })).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(request.timeoutMs + 10_000),
        orElse: () =>
          Effect.fail(
            new Timeout({
              message: "Diagnostic capture exceeded its time budget",
              timeoutMs: request.timeoutMs
            })
          )
      }),
      Effect.catchTags(failures())
    )
  })
  return Fetcher.of({ fetch, diagnose })
})

/** Fetch failures plus admitted owned Browser startup and retained cleanup failures. */
export type OwnedFetchError =
  | FetchError
  | Exclude<OwnedSessionPool.OwnedSessionPoolError, CountryUnavailable | BrowserRun.BrowserRunWorkTimeoutError>
  | RelayUnavailable
  | CdpError

/** Actual Fetch and diagnostic operations with one owned Browser lifetime per Fresh Session. */
export class OwnedFetcher extends Context.Service<OwnedFetcher, {
  /** Returns content and native completion only after this Fresh Session's Browser cleanup joins. */
  readonly fetch: (
    request: FetchRequest,
    options?: FetchOptions
  ) => Effect.Effect<BrowserRun.Result<FetchResponse>, OwnedFetchError>
  /** Retains one diagnostic attempt, then joins its separate Fresh Session's Browser cleanup. */
  readonly diagnose: (
    request: FetchRequest,
    options: DiagnosticOptions
  ) => Effect.Effect<BrowserRun.Result<DiagnosticResult>, OwnedFetchError>
}>()("xrio/engine/OwnedFetcher") {}

/**
 * Build the owned Fetcher with actual supporting services and State supplied at
 * the edge. No Browser starts until an admitted operation uses its Fresh Session.
 * Each operation bounds Browser work independently; scope release and native
 * cleanup stay outside that clock. Combined causes retain every cleanup reason.
 * Operations must finish inside the lifetime of the supplied services and State.
 */
export const makeOwned = Effect.fn("OwnedFetcher.make")(
  function*(configuration: typeof OwnedSessionPool.OwnedOptions.Type) {
    const poolOptions = yield* Schema.decodeUnknownEffect(OwnedSessionPool.OwnedOptions, { onExcessProperty: "error" })(
      configuration
    )
      .pipe(Effect.mapError(() =>
        new OwnedSessionPool.SessionPoolConfigurationError({
          reason: "Invalid owned Fetcher configuration"
        })
      ))
    const guard = yield* Guard
    const content = yield* Content.Content
    const relay = yield* Relay
    const location = yield* LocationDatabase
    const state = yield* StorageState
    const captures = yield* makeCaptures()
    const decodeRequest = Schema.decodeUnknownEffect(Schema.Struct(FetchRequest.fields), { onExcessProperty: "error" })
    const useSession = Effect.fn("OwnedFetcher.useSession")(function*<A>(
      requestInput: FetchRequest,
      extraCaptureMillis: number,
      operation: (
        request: FetchRequest,
        session: Session,
        startedAt: number
      ) => Effect.Effect<A, FetchError, Scope.Scope>
    ) {
      const request = yield* decodeRequest(requestInput).pipe(
        Effect.mapError(() => new InvalidRequest({ message: "Invalid Fetch request" }))
      )
      const startedAt = yield* Clock.currentTimeMillis
      yield* checkRequest(request, guard)
      return yield* OwnedSessionPool.useFresh({
        ...poolOptions,
        ...(request.country === undefined ? {} : { country: request.country }),
        checkMaxWaitMillis: Math.floor(request.timeoutMs * checkShare),
        workTimeoutMillis: Math.min(request.timeoutMs + extraCaptureMillis, poolOptions.workTimeoutMillis ?? 300_000)
      }, (session) => operation(request, session, startedAt)).pipe(
        Effect.provideService(Content.Content, content),
        Effect.provideService(Relay, relay),
        Effect.provideService(LocationDatabase, location),
        Effect.provideService(StorageState, state),
        // Error-level catch/map can collapse a multi-reason cause, so map its reasons directly.
        Effect.catchCause((cause) =>
          Effect.failCause(Cause.map(cause, (error): OwnedFetchError => {
            if (error._tag === "CountryUnavailable") return countryRefused(error)
            if (error._tag === "BrowserRunWorkTimeoutError") {
              return new Timeout({
                message: `Browser work exceeded ${error.timeoutMillis} ms`,
                timeoutMs: request.timeoutMs
              })
            }
            return error
          }))
        )
      )
    })
    const fetch = Effect.fn("OwnedFetcher.fetch")(function*(requestInput: FetchRequest, input: FetchOptions = {}) {
      const fetchOptions = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ requestId: Schema.optionalKey(Schema.String) }),
        {
          onExcessProperty: "error"
        }
      )(input).pipe(Effect.mapError(() => new InvalidRequest({ message: "Invalid Fetch options" })))
      const requestId = fetchOptions.requestId ?? randomUUID()
      return yield* useSession(requestInput, 0, (request, session, startedAt) =>
        Effect.gen(function*() {
          yield* Effect.annotateCurrentSpan({
            "fetch.requestId": requestId,
            "fetch.host": new URL(request.url).hostname
          })
          return yield* captures.fetch(request, session, startedAt, requestId)
        })).pipe(Effect.annotateLogs({ requestId }))
    })
    const diagnose = Effect.fn("OwnedFetcher.diagnose")(
      function*(requestInput: FetchRequest, input: DiagnosticOptions) {
        const diagnosticOptions = yield* Schema.decodeUnknownEffect(Schema.Struct(DiagnosticOptions.fields), {
          onExcessProperty: "error"
        })(input).pipe(
          Effect.mapError(() => new InvalidRequest({ message: "Invalid diagnostic options" }))
        )
        return yield* useSession(
          requestInput,
          10_000,
          (request, session, startedAt) => captures.diagnose(request, diagnosticOptions, session, startedAt)
        )
      }
    )
    return OwnedFetcher.of({ fetch, diagnose })
  }
)

/** The Fetcher as a Layer, for the Engine to provide. */
export const layer = Layer.effect(Fetcher, make())
