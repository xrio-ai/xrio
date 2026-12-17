// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Duration, Effect, Option, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { type ClientHttp2Session, type ClientHttp2Stream, connect, constants } from "node:http2"
import type { Readable } from "node:stream"
import { createGunzip } from "node:zlib"
import type { HttpUrl, PersonaOs } from "xrio-contract"
import { checkedLookup, Guard, resolveChecked, systemResolve } from "./Guard.ts"
import * as Monotonic from "./Monotonic.ts"
import { type NoTurnInTime, Politeness, type Turn } from "./Politeness.ts"
import * as Site from "./Site.ts"

/** A page the client could not read: refused, unanswered, unreadable or out of time, with the bytes it received. */
export class PageClientFailed extends Schema.TaggedError<PageClientFailed>()("PageClientFailed", {
  reason: Schema.String,
  /**
   * Whether the site never answered on the network: no connection, no
   * response, or a stream cut before its body ended, as when the machine's
   * network changed, which may have moved its exit too.
   */
  unanswered: Schema.Boolean,
  /** Whether the request was sent: false for one that never got so far, as one its turn kept back. */
  dispatched: Schema.Boolean,
  /** The status the site answered with, for a page it refused by answering with another than 200. */
  status: Schema.optionalKey(Schema.Int),
  /** The body's bytes received before it failed, as they came over the connection. */
  bytes: Schema.Int
}) {}

/** One page asked for: where its reading may stop, and when it must end. */
export interface PageAsk {
  /** The offset just past the parts of `html`, the page so far, that are read, or `undefined` while they may still come. */
  readonly readEnd: (html: string) => number | undefined
  /** When the page's reading must end, on the monotonic clock. */
  readonly until: Monotonic.Moment
}

/** A page the client read: its HTML up to where its reading stopped, and what it took. */
export interface ClientPage {
  readonly html: string
  /** The status of the site's response: 200, as no other is read. */
  readonly status: number
  /** The id of the connection it came on, which the client keeps across pages. */
  readonly connection: string
  /** The body's bytes received, as they came over the connection. */
  readonly bytes: number
}

/**
 * The Engine's own HTTP/2 client for a Search Backend's first results page,
 * read without a browser when its Sessions go Direct. It keeps one connection
 * to each origin across pages, as a browser keeps one, and makes a new one
 * once that has closed. Each page:
 *
 * - takes a turn among its Site's requests, as a browser's page does
 *   (`Politeness`): its place in flight first, then its connection, the
 *   kept one or a new one, its name resolved and its handshake made, then
 *   its start, right before it is sent, so that the interval spaces the
 *   requests as they go out; exempt from the interval only when it goes on
 *   the connection kept from a page before, still open as it starts, and no
 *   other request of its Site is in flight (`Interval`); and tells the turn
 *   how the site answered;
 * - connects only to addresses the Guard allows, its name resolved once and
 *   checked, as a Direct Session's connections are;
 * - sends one plain set of headers, a desktop Chrome's `user-agent` of the
 *   installed browser's version, any type accepted, gzip and US English, and
 *   no client hints, `sec-fetch-*` or cookie, so that the page's language and
 *   market come from its URL alone, as its caller writes them: what the server sends back of state is thrown away. Its handshake
 *   and its HTTP/2 settings are Node's, not Chrome's, which a site can tell;
 * - reads a response of 200 alone, as it streams, decoded, until the page's
 *   `readEnd` says the rest is not read, and then cancels the stream, so
 *   that the page is read once its read parts have come rather than once all
 *   of it has.
 *
 * The page's URL is the caller's text, so nothing here logs it or puts it on
 * a span, and no error names it.
 */
export class PageClient extends Context.Service<PageClient, {
  readonly read: (url: HttpUrl, ask: PageAsk) => Effect.Effect<ClientPage, PageClientFailed>
}>()("xrio/engine/PageClient") {}

/** How to build the client. */
export interface PageClientOptions {
  /** The browser's version, such as `159.0.8154.59`, whose major version its `user-agent` names. */
  readonly browserVersion: string
  /** Resolves a name to its addresses. Defaults to the system's resolver, as a Direct Session's Relay does. */
  readonly resolve?: (host: string) => Effect.Effect<ReadonlyArray<string>>
  /** Certificates to trust in place of the system's, for a test's site. */
  readonly certificates?: string
}

/**
 * The most characters of a page read: as measured, Bing's page for any type
 * is about 120,000, and the page it sends a browser at most about 600,000;
 * one far longer is no results page.
 */
const maxPageChars = 8 * 1024 * 1024

/**
 * A desktop Chrome's `user-agent` of the browser's major version, in the
 * reduced form Chrome sends: a normal browser's user agent.
 */
const userAgentOf = (browserVersion: string) =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${
    browserVersion.split(".")[0]
  }.0.0.0 Safari/537.36`

/** The operating system the client's `user-agent` presents, as a page's `meta` names a Session's. */
export const presents: PersonaOs = "windows"

/**
 * The languages the client asks in: US English, whatever the exit. As
 * measured from an exit in France, a client of these headers asking in
 * French got the engine's challenge on every page.
 */
const acceptLanguage = "en-US,en;q=0.9"

const failed = (reason: string) => new PageClientFailed({ reason, unanswered: false, dispatched: false, bytes: 0 })

/** A page the site never answered on the network (`PageClientFailed.unanswered`). */
const unanswered = (reason: string) => new PageClientFailed({ reason, unanswered: true, dispatched: false, bytes: 0 })

/**
 * The body of `stream`, decoded, until `readEnd` says its rest is not read,
 * or until it ends; counting its bytes as they come in `received.bytes`.
 */
const bodyOf = (
  stream: ClientHttp2Stream,
  encoding: unknown,
  readEnd: PageAsk["readEnd"],
  received: { bytes: number }
) =>
  Effect.callback<string, PageClientFailed>((resume) => {
    const gunzip = encoding === "gzip" ? createGunzip() : undefined
    const decoded: Readable = gunzip === undefined ? stream : stream.pipe(gunzip)
    const decoder = new TextDecoder()
    let html = ""
    let ended = false
    const stop = () => {
      stream.close(constants.NGHTTP2_CANCEL)
      gunzip?.destroy()
    }
    const end = (result: Effect.Effect<string, PageClientFailed>) => {
      if (ended) return
      ended = true
      stop()
      resume(result)
    }
    stream.on("data", (chunk: Buffer) => {
      received.bytes += chunk.length
    })
    decoded.on("data", (chunk: Buffer) => {
      html += decoder.decode(chunk, { stream: true })
      if (html.length > maxPageChars) return end(Effect.fail(failed("its page is too long")))
      const at = readEnd(html)
      if (at !== undefined) end(Effect.succeed(html.slice(0, at)))
    })
    const unreadable = (error: Error) => end(Effect.fail(unanswered(`its body could not be read: ${error.message}`)))
    decoded.once("end", () => end(Effect.succeed(html + decoder.decode())))
    decoded.on("error", unreadable)
    gunzip?.on("error", unreadable)
    stream.on("error", unreadable)
    // A stream reset before its end, or closed before this read began, ends no body.
    const cut = () => {
      if (!stream.readableEnded) end(Effect.fail(unanswered("its stream closed before its body ended")))
    }
    if (stream.destroyed) cut()
    else stream.once("close", cut)
    return Effect.sync(stop)
  })

/** What became of one request: its body's bytes received, and whether it was sent and its headers came. */
interface Sent {
  bytes: number
  dispatched: boolean
  headers: boolean
}

/** A connection kept to one origin, by its id. */
interface Connection {
  readonly id: string
  readonly session: ClientHttp2Session
}

const isOpen = (connection: Connection | undefined): connection is Connection =>
  connection !== undefined && !connection.session.closed && !connection.session.destroyed

/** Builds the client, whose connections close with the scope. */
export const make = Effect.fn("PageClient.make")(function*(options: PageClientOptions) {
  const guard = yield* Guard
  const politeness = yield* Politeness
  const resolve = options.resolve ?? systemResolve
  const userAgent = userAgentOf(options.browserVersion)
  // The connection kept to each origin, and every connection open: two
  // pages that find none kept open one each, and only the later is kept, so
  // the other is closed with the client all the same.
  const connections = new Map<string, Connection>()
  const opened = new Set<ClientHttp2Session>()
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const session of opened) session.destroy()
      opened.clear()
      connections.clear()
    })
  )

  /**
   * A new connection to `url`'s origin, to the addresses its name resolves
   * to once the Guard has checked them all, kept until it closes.
   */
  const open = Effect.fn("PageClient.open")(
    function*(url: URL) {
      const host = yield* guard.checkHost(url.hostname)
      const addresses = yield* resolveChecked(guard, resolve, host)
      if (Option.isNone(addresses)) return yield* failed("its host does not resolve")
      return yield* Effect.callback<Connection, PageClientFailed>((resume) => {
        const session = connect(url.origin, {
          lookup: checkedLookup(addresses.value),
          ...(options.certificates === undefined ? {} : { ca: options.certificates })
        })
        const connection: Connection = { id: randomUUID(), session }
        let connected = false
        // Forgotten once it closes, fails or goes away, so that the next page
        // makes another. Its listener for errors stays for its whole life, so
        // that an error after it connected is never one with none.
        const forget = () => {
          if (connections.get(url.origin) === connection) connections.delete(url.origin)
        }
        session.on("error", (error) => {
          forget()
          if (!connected) resume(Effect.fail(unanswered(`it could not connect: ${error.message}`)))
        })
        session.once("goaway", forget)
        session.once("close", () => {
          forget()
          opened.delete(session)
        })
        opened.add(session)
        session.once("connect", () => {
          connected = true
          connections.set(url.origin, connection)
          resume(Effect.succeed(connection))
        })
        return Effect.sync(() => session.destroy())
      })
    },
    Effect.mapError((error) =>
      error._tag === "PageClientFailed" ? error : failed(`the Guard refuses it: ${error.reason}`)
    )
  )

  /** The response's headers to `url`'s page on `connection`, or why none came. */
  const responseOf = (connection: Connection, url: URL) =>
    Effect.callback<
      { readonly stream: ClientHttp2Stream; readonly status: number; readonly headers: Record<string, unknown> },
      PageClientFailed
    >((resume) => {
      const stream = connection.session.request({
        ":method": "GET",
        ":path": `${url.pathname}${url.search}`,
        "user-agent": userAgent,
        accept: "*/*",
        "accept-language": acceptLanguage,
        "accept-encoding": "gzip"
      })
      // Its listener for errors stays for the stream's whole life, so that
      // closing it, which may end it with an error, never meets none.
      let answered = false
      stream.on("error", (error) => {
        if (answered) return
        answered = true
        resume(Effect.fail(unanswered(`it got no answer: ${error.message}`)))
      })
      stream.once("response", (headers) => {
        if (answered) return
        answered = true
        resume(Effect.succeed({ stream, status: Number(headers[":status"]), headers }))
      })
      // The peer can close the stream, as by cancelling it, with neither an
      // error nor a response.
      stream.once("close", () => {
        if (answered) return
        answered = true
        resume(Effect.fail(unanswered("its stream closed before its headers came")))
      })
      return Effect.sync(() => stream.close(constants.NGHTTP2_CANCEL))
    })

  /**
   * Reads `url`'s page on `connection` once its turn has started, telling the
   * turn how the site answered, and `sent` that it was sent and whether its
   * headers came.
   */
  const ask = Effect.fn("PageClient.ask")(function*(
    url: URL,
    turn: Turn,
    connection: Connection,
    { readEnd }: PageAsk,
    sent: Sent
  ) {
    sent.dispatched = true
    // Spans of their own, with no attribute, so that a trace shows when the
    // response's headers came and when the read end did.
    const response = yield* responseOf(connection, url).pipe(
      Effect.withSpan("PageClient.response"),
      Effect.tapError(() => turn.answered({ _tag: "NoResponse" }))
    )
    sent.headers = true
    const retryAfter = response.headers["retry-after"]
    yield* turn.answered({
      _tag: "Responded",
      status: response.status,
      retryAfter: typeof retryAfter === "string" ? retryAfter : undefined
    })
    if (response.status !== 200) {
      response.stream.close(constants.NGHTTP2_CANCEL)
      return yield* new PageClientFailed({
        reason: `the site answered ${response.status}`,
        unanswered: false,
        dispatched: true,
        status: response.status,
        bytes: 0
      })
    }
    const html = yield* bodyOf(response.stream, response.headers["content-encoding"], readEnd, sent).pipe(
      Effect.withSpan("PageClient.body")
    )
    return { html, status: response.status, connection: connection.id, bytes: sent.bytes } satisfies ClientPage
  })

  const read = Effect.fn("PageClient.read")(function*(url: HttpUrl, page: PageAsk) {
    const target = new URL(url)
    const sent: Sent = { bytes: 0, dispatched: false, headers: false }
    const timeLeft = Effect.map(Monotonic.now, (now) => Duration.millis(Math.max(0, page.until - now)))
    return yield* Effect.scoped(Effect.gen(function*() {
      const ready = yield* Effect.gen(function*() {
        const turn = yield* politeness.turn(Site.of(url), page.until)
        // The connection once the request has its place: the kept one if still
        // open, or a new one, set up before the start, so that its setup takes
        // nothing of the interval.
        const kept = connections.get(target.origin)
        const connection = isOpen(kept) ? kept : yield* open(target)
        // Exempt only on the connection kept from a page before, as a person's
        // next search goes on the connection their last one opened. One that
        // closed while the request waited for its start takes no start, and
        // nothing from the site: the page is asked for in a Session, as any
        // this client could not read is, on a request that keeps the interval.
        const started = yield* turn.startExemptWhen(
          () => connection === kept && isOpen(connection),
          () => isOpen(connection)
        )
        if (!started) return yield* failed("its connection closed before the page was asked for")
        return { turn, connection }
      }).pipe(
        Effect.timeoutOrElse({ duration: yield* timeLeft, orElse: () => Effect.fail(failed("it ran out of time")) })
      )
      return yield* ask(target, ready.turn, ready.connection, page, sent).pipe(
        Effect.timeoutOrElse({
          duration: yield* timeLeft,
          // Sent, with no headers by its time: the site did not answer it,
          // which the turn is told, as any request the site did not answer,
          // so that the Site's next request waits after it.
          orElse: () =>
            sent.headers
              ? Effect.fail(failed("it ran out of time"))
              : Effect.andThen(
                ready.turn.answered({ _tag: "NoResponse" }),
                Effect.fail(unanswered("it got no answer in time"))
              )
        })
      )
    })).pipe(
      Effect.mapError((error: PageClientFailed | NoTurnInTime) =>
        error._tag === "NoTurnInTime"
          ? new PageClientFailed({
            reason: `its Site's limits gave it no turn: ${error.reason}`,
            unanswered: false,
            dispatched: false,
            bytes: sent.bytes
          })
          : new PageClientFailed({
            reason: error.reason,
            unanswered: error.unanswered,
            dispatched: sent.dispatched,
            ...(error.status === undefined ? {} : { status: error.status }),
            bytes: sent.bytes
          })
      )
    )
  })

  return PageClient.of({ read })
})
