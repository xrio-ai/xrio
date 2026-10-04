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
  Timeout
} from "@xrio/contract"
import { Page } from "@xrio/driver"
import { Clock, Context, Duration, Effect, Layer, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { Guard } from "./Guard.ts"
import { type CountryUnavailable, type Session, SessionPool } from "./SessionPool.ts"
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

/** Builds the Fetcher. */
export const make = Effect.fn("Fetcher.make")(function*() {
  const pool = yield* SessionPool
  const content = yield* Content.Content
  const guard = yield* Guard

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
    const refreshHeader = headerOf(response.headers, "refresh")
    const verdict = Verdict.judge({
      _tag: "Loaded",
      status: response.status,
      signals: yield* content.inspect(source),
      refreshHeaderAfter: refreshHeader === undefined ? undefined : Content.refreshDelayOf(refreshHeader)
    })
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

  const run = Effect.fn("Fetcher.fetch")(function*(request: FetchRequest, requestId: string) {
    const startedAt = yield* Clock.currentTimeMillis
    const { formats, fullPage, timeoutMs, url } = request
    yield* Effect.annotateCurrentSpan({ "fetch.requestId": requestId, "fetch.host": new URL(url).hostname })

    yield* checkRequest(request, guard)

    const fetched = Effect.scoped(Effect.gen(function*() {
      const session = yield* pool.fresh({
        ...(request.country === undefined ? {} : { country: request.country }),
        checkMaxWait: Duration.millis(timeoutMs * checkShare)
      })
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
    }))

    return yield* fetched.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new Timeout({ message: `The fetch took longer than ${timeoutMs} ms`, timeoutMs }))
      }),
      Effect.catchTags({
        CountryUnavailable: (error) => Effect.fail(countryRefused(error)),
        NavigationError: (error) =>
          Effect.fail(
            // Fetching a file again never makes it a page.
            error.download
              ? new InvalidRequest({ message: `${withoutQuery(url)} is a file to download; Xrio fetches pages` })
              : new NavigationFailed({
                message: `${withoutQuery(url)} could not be loaded: ${errorName(error.reason)}`,
                reason: errorName(error.reason)
              })
          ),
        // A crash, out of memory for instance, may well not happen again.
        PageCrashed: () =>
          Effect.fail(
            new NavigationFailed({
              message: `The page's renderer crashed while loading ${withoutQuery(url)}`,
              reason: "PAGE_CRASHED"
            })
          ),
        InvalidProxySource: (error) => Effect.fail(new Internal({ message: `The Proxy Source: ${error.reason}` })),
        RelayUnavailable: (error) => Effect.fail(new Internal({ message: `The Relay: ${error.reason}` })),
        UnreadableContent: (error) =>
          Effect.fail(new Internal({ message: `The page could not be read: ${error.reason}` })),
        CdpProtocolError: (error) => Effect.fail(new Internal({ message: `The browser: ${error.message}` })),
        CdpConnectionClosed: (error) => Effect.fail(new Internal({ message: `The browser: ${error.reason}` })),
        CdpTimeout: (error) =>
          Effect.fail(new Internal({ message: `The browser did not answer ${error.method} in time` }))
      })
    )
  })

  const fetch = (request: FetchRequest, options: FetchOptions = {}) =>
    Effect.suspend(() => {
      const requestId = options.requestId ?? randomUUID()
      return run(request, requestId).pipe(Effect.annotateLogs({ requestId }))
    })

  return Fetcher.of({ fetch })
})

/** The Fetcher as a Layer, for the Engine to provide. */
export const layer = Layer.effect(Fetcher, make())
