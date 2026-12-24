// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The inputs of the score that decides whether `auto` may return a complete
 * read before the browser's read of the same navigation is in, by the names
 * the score's trees read them by, from what the Engine holds at each moment
 * it decides:
 *
 * - at the main document's body end (`documentInputs`): the document's served
 *   bytes and response headers, its read's Markdown (the main content's, then
 *   the shown text it left out, under "The page's other text"), whether the
 *   completeness check found it complete and the lengths it measured, and
 *   the page's requests so far;
 * - at the reads of the page's DOM about 1,000 and 2,000 ms after the body
 *   end (`markInputs`): the DOM's HTML, its read's Markdown and lengths, set
 *   against the document's read and the read before, and the page's requests
 *   by the moment the DOM's read ended;
 * - at a second look about 500 ms after the body end (`secondLookInputs`):
 *   the body-end score, the page's requests then, its metrics and layout
 *   size at 100, 250 and 500 ms, its main document's lifecycle events by
 *   then, and a read of its HTML at 500 ms set against the served document.
 *
 * Each family of inputs shares a prefix: `s_` the document's markup, read
 * and requests, `h_` its headers, `t_` a read's structure, `p_` the
 * placeholders in a page's markup, `n_` its requests by class, `c_` the
 * requests that bring a page's content, `m_` a DOM read against the reads
 * before it, `k_` its main content against the document's. The second
 * look's keep the names they were measured by: `doc_score` the body-end
 * score, `r500_` the requests, `g` and `l` the metrics and layout size by
 * moment, `e_` the lifecycle events, and `h_runs` and `h_html` its HTML read
 * against the served document, which are not headers. A moment the Engine
 * did not reach has no inputs, and the score reads them as missing.
 *
 * Each input is computed exactly as the score was fitted on it, to the last
 * unit. The inputs read from the page's text, its markup, its DOM's HTML and
 * its reads' Markdown, are Content's (`CompleteReadText`), so that a Content
 * worker computes them of a large page, beside its render, and the Engine's
 * thread is given numbers alone; those here read the page's requests and the
 * document's headers. `documentInputs` and `markInputs` put both together, as
 * the Fetcher does with the numbers a worker gives. The gates
 * (`safeGateOpen`, `widestGateOpen`) say whether a DOM read's moment may serve
 * at all.
 */
import type { Content } from "@xrio-ai/content"
import {
  type DocumentContext,
  documentTextInputs,
  type Inputs,
  markTextInputs,
  type Runs
} from "@xrio-ai/content/CompleteReadText"
import type { Page, Protocol } from "@xrio-ai/driver"
import { getDomain } from "tldts"
import {
  lifecycleNames,
  type LifecycleTimes,
  lookMoment,
  type Probe,
  probeMoments,
  tenths
} from "./CompleteReadSecondLook.ts"

/**
 * One request of the page's, as `RequestLog` records it: its URL without its
 * query or fragment, whether it is to the page's own Site, its resource type
 * and method as the browser gives them, whether it is the main frame's, its
 * response's MIME type, the bytes it took, and its start and end, in
 * milliseconds after the main document's body end, negative before it. An
 * end is a finished load or a failed one (`failed`, the browser's reason).
 */
export interface RequestRecord {
  readonly url: string
  readonly sameSite?: boolean | undefined
  readonly type?: string | undefined
  readonly method?: string | undefined
  readonly frameMain?: boolean | undefined
  readonly mimeType?: string | undefined
  readonly encodedBytes?: number | undefined
  readonly startMs: number
  readonly endMs?: number | undefined
  readonly failed?: string | undefined
}

/**
 * The `Network` events `RequestLog` reads, with the fields it reads of each;
 * the driver's own events (`Connection.EventMessage`) are of these shapes.
 */
export type RequestEvent =
  | {
    readonly method: "Network.requestWillBeSent"
    readonly params:
      & Pick<Protocol.Network.RequestWillBeSentEvent, "requestId" | "timestamp" | "type" | "frameId">
      & {
        readonly request: Pick<Protocol.Network.Request, "url" | "method">
        readonly redirectResponse?: object | undefined
      }
  }
  | {
    readonly method: "Network.responseReceived"
    readonly params:
      & Pick<Protocol.Network.ResponseReceivedEvent, "requestId" | "timestamp" | "type">
      & { readonly response: Pick<Protocol.Network.Response, "mimeType"> }
  }
  | {
    readonly method: "Network.loadingFinished"
    readonly params: Pick<Protocol.Network.LoadingFinishedEvent, "requestId" | "timestamp" | "encodedDataLength">
  }
  | {
    readonly method: "Network.loadingFailed"
    readonly params: Pick<Protocol.Network.LoadingFailedEvent, "requestId" | "timestamp" | "errorText" | "canceled">
  }

/** The registrable domain of a host, or the host itself, as for an IP address or `localhost`. */
const siteOf = (hostname: string): string => getDomain(hostname, { allowPrivateDomains: true }) ?? hostname

/** A URL without its query and fragment; its scheme alone for a `data:` or `blob:` URL; `<unparsed>` for no URL. */
const withoutQuery = (url: string): string => {
  const parsed = URL.parse(url)
  if (parsed === null) return "<unparsed>"
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") return parsed.protocol
  return `${parsed.origin}${parsed.pathname}`
}

interface LoggedRequest {
  readonly url: string
  readonly sameSite: boolean | undefined
  type: string | undefined
  readonly method: string
  readonly frameId: string | undefined
  // On the browser's monotonic clock, in seconds.
  readonly start: number
  mimeType?: string
  encodedBytes?: number
  end?: number
  failed?: string
}

/**
 * The requests of a page, from the `Network` events its own DevTools session
 * reports, by the browser's own timestamps: those of every frame that runs
 * in the page's process, and none of a frame that runs in a process of its
 * own, as a cross-site frame can, which reports on a session of its own. The main document is the first `Document`
 * request, whose frame is the main frame, and its finished or failed load is
 * the body end every time is counted from. A redirect ends the request
 * before it, and the request it leads to is one of its own.
 */
export class RequestLog {
  private readonly requests = new Map<string, LoggedRequest>()
  private readonly order: Array<LoggedRequest> = []
  private mainRequest: string | undefined
  private mainFrame: string | undefined
  private pageSite: string | undefined
  private bodyEnd: number | undefined
  private receiptAhead: number | undefined
  private readonly endListeners: Array<() => void> = []

  /** Tells `listener`, from now on, after each request's end, finished or failed, is recorded. */
  onEnd(listener: () => void): void {
    this.endListeners.push(listener)
  }

  /**
   * How many documents, scripts and fetches are pending now, as the safe
   * gate counts them: sent, in any frame the log reads, with no end seen yet.
   */
  contentPending(): number {
    let count = 0
    for (const logged of this.order) {
      if (contentTypes.has(logged.type ?? "") && logged.end === undefined) count++
    }
    return count
  }

  /**
   * Records one event, which the Engine received at `receivedAt`, in
   * milliseconds on its monotonic clock, when it says so.
   */
  add(event: RequestEvent, receivedAt?: number): void {
    const { requestId, timestamp } = event.params
    // The browser's clock is not the Engine's, and an event reaches the Engine some time after the moment it gives,
    // more when the renderer is busy: the least that gap was over every event is the nearest the two clocks are seen.
    if (receivedAt !== undefined) {
      const ahead = receivedAt - timestamp * 1000
      if (this.receiptAhead === undefined || ahead < this.receiptAhead) this.receiptAhead = ahead
    }
    switch (event.method) {
      case "Network.requestWillBeSent": {
        const { request, type, frameId, redirectResponse } = event.params
        const earlier = this.requests.get(requestId)
        if (earlier !== undefined && redirectResponse !== undefined) earlier.end = timestamp
        if (this.mainRequest === undefined && type === "Document") {
          this.mainRequest = requestId
          this.mainFrame = frameId
        }
        // The page's Site follows its main document's redirects.
        if (requestId === this.mainRequest) this.pageSite = siteOf(URL.parse(request.url)?.hostname ?? "")
        const host = URL.parse(request.url)?.hostname
        const logged: LoggedRequest = {
          url: withoutQuery(request.url),
          sameSite: host === undefined || this.pageSite === undefined ? undefined : siteOf(host) === this.pageSite,
          type,
          method: request.method,
          frameId,
          start: timestamp
        }
        this.requests.set(requestId, logged)
        this.order.push(logged)
        return
      }
      case "Network.responseReceived": {
        const logged = this.requests.get(requestId)
        if (logged === undefined) return
        logged.mimeType = event.params.response.mimeType
        logged.type ??= event.params.type
        return
      }
      case "Network.loadingFinished": {
        const logged = this.requests.get(requestId)
        if (logged === undefined) return
        logged.end = timestamp
        logged.encodedBytes = event.params.encodedDataLength
        if (requestId === this.mainRequest) this.bodyEnd ??= timestamp
        for (const listener of this.endListeners) listener()
        return
      }
      case "Network.loadingFailed": {
        const logged = this.requests.get(requestId)
        if (logged === undefined) return
        logged.end = timestamp
        logged.failed = event.params.canceled === true ? "canceled" : event.params.errorText
        if (requestId === this.mainRequest) this.bodyEnd ??= timestamp
        for (const listener of this.endListeners) listener()
      }
    }
  }

  /**
   * When the body's load ended by the browser's own report, in milliseconds
   * on the Engine's monotonic clock: the report's time, and the least gap
   * seen between an event's time and its receipt. So it never comes after
   * the Engine received the report, as it does when the renderer is busy as
   * the body ends. None without a body end, or without the receipts' times.
   */
  bodyEndedAt(): number | undefined {
    return this.bodyEnd === undefined || this.receiptAhead === undefined
      ? undefined
      : this.bodyEnd * 1000 + this.receiptAhead
  }

  /**
   * When the body's load ended by the browser's own report, on the browser's
   * monotonic clock, in milliseconds; none without a body end.
   */
  bodyEndedOnBrowserMs(): number | undefined {
    return this.bodyEnd === undefined ? undefined : this.bodyEnd * 1000
  }

  /**
   * Every request, in the order the page sent them, its times in whole
   * milliseconds after the body end, or after the first request's start when
   * no body end was seen.
   */
  records(): Array<RequestRecord> {
    const zero = this.bodyEnd ?? this.order[0]?.start ?? 0
    const ms = (at: number) => Math.round((at - zero) * 1000)
    return this.order.map((logged) => ({
      url: logged.url,
      sameSite: logged.sameSite,
      type: logged.type,
      method: logged.method,
      frameMain: logged.frameId !== undefined && logged.frameId === this.mainFrame,
      ...(logged.mimeType === undefined ? {} : { mimeType: logged.mimeType }),
      ...(logged.encodedBytes === undefined ? {} : { encodedBytes: logged.encodedBytes }),
      startMs: ms(logged.start),
      ...(logged.end === undefined ? {} : { endMs: ms(logged.end) }),
      ...(logged.failed === undefined ? {} : { failed: logged.failed })
    }))
  }
}

/** A share, its denominator at least 1. */
const per = (count: number, of: number): number => count / Math.max(1, of)

/** How many times `part` is in `text`, the occurrences apart. */
const occurrencesOf = (text: string, part: string): number => {
  let count = 0
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) count++
  return count
}

/** `values`' entries named in `names`, each name after `prefix` and `_`. */
const named = (prefix: string, values: Readonly<Record<string, number>>, names: ReadonlyArray<string>): Inputs =>
  Object.fromEntries(names.flatMap((name) => {
    const value = values[name]
    return value === undefined ? [] : [[`${prefix}_${name}`, value]]
  }))

/** All of `values` but those named in `except`, each name after `prefix` and `_`. */
const prefixed = (
  prefix: string,
  values: Readonly<Record<string, number>>,
  except: ReadonlyArray<string> = []
): Inputs => named(prefix, values, Object.keys(values).filter((name) => !except.includes(name)))

// Requests that bring data: fetches, event streams and WebSockets.
const dataTypes = new Set(["XHR", "Fetch", "EventSource", "WebSocket"])
// Requests that can bring a page's content: documents, scripts and fetches.
const contentTypes = new Set(["Document", "Script", "XHR", "Fetch", "EventSource"])
// The longest wait an input counts, in milliseconds.
const longestWait = 10_000

const isFailed = (record: RequestRecord): boolean => record.failed !== undefined && record.failed !== ""

/**
 * Whether `record` is pending at `t`: a request is pending from its start
 * until its end shows, a finished load or a failed one; one with no end is
 * pending unless it failed.
 */
const isPendingAt = (record: RequestRecord, t: number): boolean => {
  if (record.startMs > t) return false
  return record.endMs === undefined ? !isFailed(record) : record.endMs > t
}

/**
 * Whether `record` is pending at some moment from `from` to `to`, both
 * included, as `isPendingAt` reads each of them.
 */
const isPendingWithin = (record: RequestRecord, from: number, to: number): boolean => {
  if (record.startMs > to) return false
  return record.endMs === undefined ? !isFailed(record) : record.endMs > from
}

const requestClasses = [
  "data_same",
  "data_other",
  "script_same",
  "script_other",
  "tracker",
  "image",
  "style",
  "frame",
  "other"
] as const
type RequestClass = (typeof requestClasses)[number]

/**
 * A request's class: data or a script, to the page's own Site or another;
 * a tracker, an image, a ping or another resource, or a POST, to another
 * Site; an image or media; a font or a stylesheet; a document; or anything
 * else.
 */
const classOf = (record: RequestRecord): RequestClass => {
  const sameSite = record.sameSite === true
  if (dataTypes.has(record.type ?? "")) return sameSite ? "data_same" : "data_other"
  if (record.type === "Script") return sameSite ? "script_same" : "script_other"
  if (
    !sameSite &&
    (record.type === "Image" || record.type === "Ping" || record.type === "Other" || record.method === "POST")
  ) {
    return "tracker"
  }
  if (record.type === "Image" || record.type === "Media") return "image"
  if (record.type === "Font" || record.type === "Stylesheet") return "style"
  if (record.type === "Document") return "frame"
  return "other"
}

/**
 * The inputs that hang on what is pending at `t`, over every request the
 * log holds, any frame's it reads, whenever it started: how many are pending, of them data and
 * scripts, and by class; how long since the last end that showed; how many
 * content requests (`contentTypes`) are pending, and how long since one last
 * started and last ended. A wait is at most `longestWait`.
 */
const pendingInputsAt = (records: ReadonlyArray<RequestRecord>, t: number) => {
  const pending = records.filter((record) => isPendingAt(record, t))
  const byClass = Object.fromEntries(requestClasses.map((name) => [`${name}_pending`, 0]))
  for (const record of pending) byClass[`${classOf(record)}_pending`]!++
  let lastEnd: number | undefined
  let lastContentStart: number | undefined
  let lastContentEnd: number | undefined
  for (const record of records) {
    const ended = record.endMs !== undefined && record.endMs <= t ? record.endMs : undefined
    if (ended !== undefined) lastEnd = Math.max(lastEnd ?? ended, ended)
    if (!contentTypes.has(record.type ?? "") || record.startMs > t) continue
    lastContentStart = Math.max(lastContentStart ?? record.startMs, record.startMs)
    if (ended !== undefined) lastContentEnd = Math.max(lastContentEnd ?? ended, ended)
  }
  const since = (moment: number | undefined) => moment === undefined ? longestWait : Math.min(longestWait, t - moment)
  return {
    pending: pending.length,
    pendingData: pending.filter((record) => dataTypes.has(record.type ?? "")).length,
    pendingScripts: pending.filter((record) => record.type === "Script").length,
    byClass,
    quiet: since(lastEnd),
    contentPending: pending.filter((record) => contentTypes.has(record.type ?? "")).length,
    sinceContentStart: since(lastContentStart),
    sinceContentEnd: since(lastContentEnd)
  }
}

/**
 * The requests started after the body end and by `t` (`m_req_`): how many,
 * of them data, data to the page's own Site, scripts, frames' documents and
 * images; of those ended by `t`, JSON responses and the bytes they took, all
 * and data's; and how long since one last started, and data last started.
 */
const requestCountsAt = (records: ReadonlyArray<RequestRecord>, t: number) => {
  const counts = { n: 0, data: 0, data_same: 0, json: 0, script: 0, doc: 0, img: 0, bytes: 0, data_bytes: 0 }
  let lastStart: number | undefined
  let lastDataStart: number | undefined
  for (const record of records) {
    if (record.startMs > t || record.startMs <= 0) continue
    const isData = dataTypes.has(record.type ?? "")
    const done = record.endMs !== undefined && record.endMs <= t
    counts.n++
    if (isData) counts.data++
    if (isData && record.sameSite === true) counts.data_same++
    if (done && (record.mimeType ?? "").includes("json")) counts.json++
    if (record.type === "Script") counts.script++
    if (record.type === "Document" && record.frameMain !== true) counts.doc++
    if (record.type === "Image") counts.img++
    if (done) {
      counts.bytes += record.encodedBytes ?? 0
      if (isData) counts.data_bytes += record.encodedBytes ?? 0
    }
    lastStart = Math.max(lastStart ?? record.startMs, record.startMs)
    if (isData) lastDataStart = Math.max(lastDataStart ?? record.startMs, record.startMs)
  }
  const since = (moment: number | undefined) => moment === undefined ? longestWait : Math.min(longestWait, t - moment)
  return { ...counts, quiet: since(lastStart), data_quiet: since(lastDataStart) }
}

/**
 * The requests by class at `t` (`n_`): of those started after the body end
 * and by `t`, how many started and ended in the last 500 ms; the bytes data
 * took, all and to the page's own Site; the page's own JSON or HTML data
 * responses, the largest and how long ago it ended; with the pending ones
 * by class (`pendingInputsAt`), all pending (`awaited`), and the quiet.
 */
const networkAt = (records: ReadonlyArray<RequestRecord>, t: number, pending: ReturnType<typeof pendingInputsAt>) => {
  const counts: Record<string, number> = Object.fromEntries(
    requestClasses.flatMap((name) => [[`${name}_started500`, 0], [`${name}_ended500`, 0]])
  )
  let dataBytes = 0
  let dataSameBytes = 0
  let jsonOrHtml = 0
  let largest = 0
  let largestEnd: number | undefined
  for (const record of records) {
    if (record.startMs > t || record.startMs <= 0) continue
    const requestClass = classOf(record)
    const end = record.endMs !== undefined && record.endMs <= t ? record.endMs : undefined
    if (t - record.startMs <= 500) counts[`${requestClass}_started500`]!++
    if (end !== undefined && t - end <= 500) counts[`${requestClass}_ended500`]!++
    if (end === undefined || (requestClass !== "data_same" && requestClass !== "data_other")) continue
    const size = record.encodedBytes ?? 0
    dataBytes += size
    if (requestClass !== "data_same") continue
    dataSameBytes += size
    const mimeType = record.mimeType ?? ""
    if (!mimeType.includes("json") && !mimeType.includes("html")) continue
    jsonOrHtml++
    if (size > largest) {
      largest = size
      largestEnd = end
    }
  }
  return {
    ...counts,
    ...pending.byClass,
    data_bytes: dataBytes,
    data_same_bytes: dataSameBytes,
    data_same_jsonhtml: jsonOrHtml,
    largest_same: largest,
    largest_same_ago: largestEnd === undefined ? longestWait : t - largestEnd,
    awaited: pending.pending,
    quiet: pending.quiet
  }
}

// The network inputs each moment's model reads.
const networkNames = {
  doc: ["awaited", "image_pending", "script_other_pending", "script_same_pending", "style_pending", "tracker_pending"],
  "1000": [
    "awaited",
    "data_other_started500",
    "data_same_bytes",
    "data_same_ended500",
    "data_same_jsonhtml",
    "data_same_pending",
    "data_same_started500",
    "frame_pending",
    "frame_started500",
    "image_ended500",
    "image_pending",
    "image_started500",
    "largest_same",
    "largest_same_ago",
    "other_ended500",
    "other_pending",
    "other_started500",
    "quiet",
    "script_other_ended500",
    "script_other_pending",
    "script_other_started500",
    "script_same_ended500",
    "script_same_pending",
    "script_same_started500",
    "style_ended500",
    "style_pending",
    "style_started500",
    "tracker_ended500",
    "tracker_pending",
    "tracker_started500"
  ],
  "2000": [
    "awaited",
    "data_bytes",
    "data_other_ended500",
    "data_other_pending",
    "data_other_started500",
    "data_same_bytes",
    "data_same_jsonhtml",
    "data_same_pending",
    "frame_started500",
    "image_ended500",
    "image_pending",
    "image_started500",
    "largest_same",
    "largest_same_ago",
    "other_ended500",
    "quiet",
    "script_other_ended500",
    "script_other_started500",
    "script_same_ended500",
    "script_same_pending",
    "script_same_started500",
    "style_pending",
    "style_started500",
    "tracker_ended500",
    "tracker_pending",
    "tracker_started500"
  ]
} as const

/**
 * Whether a DOM read's moment `t` may serve at all, by the safe gate: no
 * document, script or fetch request (XHR, Fetch, EventSource) pending in
 * any frame `RequestLog` reads, whenever it started; a frame in a process of
 * its own is not among them.
 */
export const safeGateOpen = (records: ReadonlyArray<RequestRecord>, t: number): boolean =>
  !records.some((record) => isPendingAt(record, t) && contentTypes.has(record.type ?? ""))

// Hosts of analytics, advertising and monitoring, each with its subdomains;
// one with a path counts only under that path.
const beaconHosts = [
  "google-analytics.com",
  "analytics.google.com",
  "googletagmanager.com",
  "googletagservices.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google.com",
  "connect.facebook.net",
  "amazon-adsystem.com",
  "adnxs.com",
  "criteo.com",
  "criteo.net",
  "taboola.com",
  "outbrain.com",
  "scorecardresearch.com",
  "quantserve.com",
  "hotjar.com",
  "clarity.ms",
  "bat.bing.com",
  "segment.io",
  "cdn.segment.com",
  "chartbeat.com",
  "chartbeat.net",
  "nr-data.net",
  "js-agent.newrelic.com",
  "static.cloudflareinsights.com",
  "mc.yandex.ru",
  "ads-twitter.com",
  "analytics.tiktok.com",
  "px.ads.linkedin.com",
  "snap.licdn.com",
  "rubiconproject.com",
  "pubmatic.com",
  "openx.net",
  "casalemedia.com",
  "moatads.com",
  "adsrvr.org",
  "rlcdn.com",
  "demdex.net",
  "omtrdc.net",
  "bluekai.com",
  "statcounter.com",
  "mixpanel.com",
  "amplitude.com",
  "heap.io",
  "fullstory.com",
  "pinimg.com/ct",
  "sentry-cdn.com"
].map((entry) => {
  const slash = entry.indexOf("/")
  return slash === -1 ? { host: entry, path: undefined } : { host: entry.slice(0, slash), path: entry.slice(slash) }
})

/** Whether `url` is to a beacon, analytics or advertising host (`beaconHosts`). */
const isBeacon = (url: string): boolean => {
  const parsed = URL.parse(url)
  const host = parsed?.hostname.toLowerCase() ?? ""
  const path = parsed?.pathname || "/"
  return beaconHosts.some((beacon) =>
    (host === beacon.host || host.endsWith(`.${beacon.host}`)) &&
    (beacon.path === undefined || path.startsWith(beacon.path))
  )
}

const beaconTypes = new Set(["XHR", "Fetch", "EventSource", "Script"])

/**
 * Whether a DOM read's moment `t` may serve by the widest gate: the safe
 * gate (`safeGateOpen`), with scripts and fetches to a beacon, analytics or
 * advertising host not counted, which a page's own text rarely waits on.
 */
export const widestGateOpen = (records: ReadonlyArray<RequestRecord>, t: number): boolean =>
  !records.some((record) => isPendingAt(record, t) && countedByWidestGate(record))

/** Whether the widest gate counts `record` when it is pending. */
const countedByWidestGate = (record: RequestRecord): boolean =>
  contentTypes.has(record.type ?? "") && !(beaconTypes.has(record.type ?? "") && isBeacon(record.url))

/**
 * How far the requests' clock runs ahead of a DOM read's, in milliseconds:
 * from the body's end as the browser timed it, on the Engine's clock
 * (`RequestLog.bodyEndedAt`), to `bodyEndedAt`, when the Engine had the body
 * and the reads' schedule starts. Without the receipts' times it counts from
 * `reportReceivedAt`, when the Engine received the report of the body's end,
 * later by however long that report took.
 */
export const requestsAheadMs = (bodyEndedAt: number, log: RequestLog, reportReceivedAt: number): number =>
  bodyEndedAt - (log.bodyEndedAt() ?? reportReceivedAt)

/**
 * Whether a DOM read taken from `read.startedMs` to `read.endedMs` after the
 * body's end, as the Engine's clock reads them, may still be returned by the
 * widest gate as the requests in `records` stand: none it counts may have
 * been pending at any moment of the read, on the requests' clock, which runs
 * `bodyReadAfterEndMs` ahead. The gate the score was fitted with is read at
 * one moment, and a request it counts that is pending while the DOM's HTML
 * is captured, or the layout snapshot after it is taken, can change the page
 * after that, whether it has ended since or not. It can only withhold a read.
 */
export const widestGateOpenThroughRead = (
  records: ReadonlyArray<RequestRecord>,
  read: { readonly startedMs: number; readonly endedMs: number },
  bodyReadAfterEndMs: number
): boolean =>
  !records.some((record) =>
    isPendingWithin(record, read.startedMs + bodyReadAfterEndMs, read.endedMs + bodyReadAfterEndMs) &&
    countedByWidestGate(record)
  )

/**
 * The lengths the completeness check holds a read to, in code points: its
 * Markdown's body, the part of that body a reader running the page's scripts
 * is not shown, what is left of the body without it, the shown text its
 * main content left out, and the last two together.
 */
interface ReadLengths {
  readonly bodyLength: number
  readonly unshown: number
  readonly markdown: number
  readonly kept: number
  readonly length: number
}

/**
 * The document at its body end, as `documentInputs` reads it: its body as
 * the driver streamed it, its response headers as the browser gives them,
 * the completeness check's outcome (none when the check did not run), its
 * read's Markdown with the left-out text and the lengths the check measured
 * (none when it measured none), the page's requests, and how long after the
 * Fetch started the body ended, in whole milliseconds.
 */
export interface DocumentRead {
  readonly body: Page.StreamedBody
  readonly headers: Readonly<Record<string, unknown>> | undefined
  readonly completeness:
    | { readonly _tag: "Complete" }
    | { readonly _tag: "Incomplete"; readonly reason: Content.Incompleteness }
    | undefined
  readonly markdown: string
  readonly lengths: ReadLengths | undefined
  readonly records: ReadonlyArray<RequestRecord>
  readonly bodyAfterFetchMs: number
}

/**
 * The response headers' inputs (`h_`): how many there are, by lowercase
 * name; what `Cache-Control`, `Vary` and `Content-Type` say; which server,
 * CDN or framework sent the page; how many preloads `Link` asks for; and
 * whether the body is the text the browser decoded rather than the bytes.
 */
const headerInputs = (given: Readonly<Record<string, unknown>> | undefined, decoded: boolean): Inputs => {
  const headers = new Map(
    Object.entries(given ?? {}).map(([name, value]) => [name.toLowerCase(), String(value).toLowerCase()])
  )
  const value = (name: string) => headers.get(name) ?? ""
  const anyName = (test: (name: string) => boolean) => [...headers.keys()].some(test)
  const cache = value("cache-control")
  const server = value("server")
  return {
    h_count: headers.size,
    h_no_store: Number(cache.includes("no-store")),
    h_max_age0: Number(cache.includes("max-age=0") || cache.includes("no-cache")),
    h_public: Number(cache.includes("public") || cache.includes("s-maxage")),
    h_age: Number(headers.has("age")),
    h_powered: Number(headers.has("x-powered-by")),
    h_vercel: Number(anyName((name) => name.startsWith("x-vercel")) || server.includes("vercel")),
    h_netlify: Number(server.includes("netlify") || anyName((name) => name.startsWith("x-nf"))),
    h_cloudflare: Number(server.includes("cloudflare") || headers.has("cf-ray")),
    h_akamai: Number(anyName((name) => name.includes("akamai")) || server.includes("akamai")),
    h_fastly: Number(headers.has("x-served-by") || server.includes("fastly")),
    h_nginx: Number(server.includes("nginx")),
    h_x_cache_hit: Number(value("x-cache").includes("hit")),
    h_vary_cookie: Number(value("vary").includes("cookie")),
    h_csp: Number(headers.has("content-security-policy")),
    h_link_preload: occurrencesOf(value("link"), "preload"),
    h_utf8: Number(value("content-type").includes("utf-8")),
    h_decoded: Number(decoded)
  }
}

/**
 * The inputs at the main document's body end read from the page's requests,
 * the document's headers and the completeness check (`documentInputs` gives
 * them with those read from its text): every input the score reads there
 * that `CompleteReadText.documentTextInputs` does not give.
 */
export const documentRequestInputs = (read: Omit<DocumentRead, "markdown">): Inputs => {
  const check = read.completeness === undefined
    ? undefined
    : read.completeness._tag === "Complete"
    ? "Complete"
    : read.completeness.reason
  const lengths = read.lengths
  const before = read.records.filter((record) => record.startMs <= 0)
  const pending = pendingInputsAt(read.records, 0)
  return {
    ...headerInputs(read.headers, read.body._tag === "Decoded"),
    s_check_Complete: Number(check === "Complete"),
    s_check_tooShort: Number(check === "tooShort"),
    s_check_titleMissing: Number(check === "titleMissing"),
    s_bar_bodyLength: lengths?.bodyLength ?? 0,
    s_bar_unshown: lengths?.unshown ?? 0,
    s_bar_markdown: lengths?.markdown ?? 0,
    s_bar_kept: lengths?.kept ?? 0,
    s_bar_length: lengths?.length ?? 0,
    s_bar_kept_share: per(lengths?.kept ?? 0, lengths?.length ?? 0),
    s_req_before: before.length,
    s_req_before_data: before.filter((record) => dataTypes.has(record.type ?? "")).length,
    s_req_before_script: before.filter((record) => record.type === "Script").length,
    s_body_after_fetch_ms: read.bodyAfterFetchMs,
    s_req0_pending: pending.pending,
    s_req0_pending_script: pending.pendingScripts,
    ...named("n_doc", { ...pending.byClass, awaited: pending.pending }, networkNames.doc),
    c_doc_pending: pending.contentPending,
    c_doc_since_start: pending.sinceContentStart
  }
}

/**
 * The inputs at the main document's body end, and what a DOM read's inputs
 * set against the document's (`markInputs`): those read from its text
 * (`CompleteReadText.documentTextInputs`) and the rest
 * (`documentRequestInputs`).
 */
export const documentInputs = (read: DocumentRead): { readonly inputs: Inputs; readonly context: DocumentContext } => {
  const { context, inputs } = documentTextInputs(read.body, read.markdown)
  return { inputs: { ...inputs, ...documentRequestInputs(read) }, context }
}

/**
 * A DOM read, as `markInputs` reads it: when it ended (`t`) and started, in
 * whole milliseconds after the body end; the DOM's HTML; its read's Markdown
 * with the left-out text, and the lengths the check measured of it (none
 * when it measured none); the runs of the read before it, the document's or
 * the last DOM read's; the document's context; and the page's requests.
 */
export interface MarkRead {
  readonly t: number
  readonly started: number
  readonly html: string
  readonly markdown: string
  readonly lengths: Pick<ReadLengths, "kept" | "length"> | undefined
  readonly previousRuns: Runs
  readonly document: DocumentContext
  readonly records: ReadonlyArray<RequestRecord>
}

/**
 * The inputs at the DOM read about `mark` ms after the body end read from
 * its times, the lengths the check measured and the page's requests by its
 * end (`markInputs` gives them with those read from its text): every input
 * the score reads there that `CompleteReadText.markTextInputs` does not give.
 */
export const markRequestInputs = (
  mark: "1000" | "2000",
  read: Pick<MarkRead, "t" | "started" | "lengths" | "records">
): Inputs => {
  const { records, t } = read
  const pending = pendingInputsAt(records, t)
  const m = `m${mark}`
  return {
    [`${m}_t`]: t,
    [`${m}_started`]: read.started,
    [`${m}_bar_length`]: read.lengths?.length ?? 0,
    [`${m}_bar_kept`]: read.lengths?.kept ?? 0,
    ...prefixed(`${m}_req`, {
      ...requestCountsAt(records, t),
      pending: pending.pending,
      pending_data: pending.pendingData,
      pending_script: pending.pendingScripts
    }),
    ...named(`n${mark}`, networkAt(records, t, pending), networkNames[mark]),
    [`c${mark}_pending`]: pending.contentPending,
    [`c${mark}_since_start`]: pending.sinceContentStart,
    [`c${mark}_since_end`]: pending.sinceContentEnd
  }
}

/**
 * The inputs at the DOM read about `mark` ms after the body end, and its
 * read's runs, which the next DOM read sets itself against: those read from
 * its text (`CompleteReadText.markTextInputs`) and the rest
 * (`markRequestInputs`).
 */
export const markInputs = (
  mark: "1000" | "2000",
  read: MarkRead
): { readonly inputs: Inputs; readonly runs: Runs } => {
  const { inputs, runs } = markTextInputs(mark, read)
  return { inputs: { ...inputs, ...markRequestInputs(mark, read) }, runs }
}

// The kinds of request a second look counts pending, each with the resource types it counts: a WebSocket or an event
// stream, which can stay open for the page's life, says nothing of whether the page is still loading.
const lookKinds = [
  ["script", ["Script"]],
  ["fetch", ["XHR", "Fetch"]],
  ["stylesheet", ["Stylesheet"]],
  ["image", ["Image", "Media"]],
  ["font", ["Font"]],
  ["document", ["Document"]]
] as const
const lookTypes: ReadonlySet<string> = new Set(lookKinds.flatMap(([, types]) => types))

// The metrics of `Performance.getMetrics` a second look reads, by name.
const lookMetrics = [
  "Nodes",
  "LayoutObjects",
  "LayoutCount",
  "RecalcStyleCount",
  "ScriptDuration",
  "TaskDuration",
  "JSHeapUsedSize",
  "Documents",
  "Frames",
  "JSEventListeners"
] as const

/**
 * How far the requests' clock runs ahead of a second look's, in
 * milliseconds: from the body's end as the browser timed it to when the
 * Engine had the body, both on the browser's clock, the second by
 * `bodyEndOnBrowserMs` (`CompleteReadSecondLook.browserClockOf`), to a tenth,
 * as the second look's inputs were measured. One the two clocks put under 0,
 * within their error, is 0, the least it can be. None without either: the
 * requests then cannot be read at the second look's moment, and it answers
 * nothing.
 */
export const lookRequestsAheadMs = (log: RequestLog, bodyEndOnBrowserMs: number | undefined): number | undefined => {
  const bodyEnd = log.bodyEndedOnBrowserMs()
  return bodyEnd === undefined || bodyEndOnBrowserMs === undefined
    ? undefined
    : Math.max(0, -tenths(bodyEnd - bodyEndOnBrowserMs))
}

/**
 * A second look, as `secondLookInputs` reads it: the page's requests; how
 * far their clock runs ahead of the look's (`lookRequestsAheadMs`); the
 * probes answered (`CompleteReadSecondLook.startLook`); the main document's
 * lifecycle events (`CompleteReadSecondLook.LifecycleLog`); the moment the
 * look decides at, after its HTML read and that read's render have ended
 * and its last probe has answered, in milliseconds after the body's end, to a
 * tenth; the served document's length in bytes and its body-end score
 * (`CompleteReadScore.bodyEndScoreOf`); and the runs and characters of the
 * HTML read's read and of the document's, as Content counts them.
 */
export interface LookRead {
  readonly records: ReadonlyArray<RequestRecord>
  readonly requestsAheadMs: number
  readonly probes: ReadonlyArray<Probe>
  readonly lifecycle: Readonly<Partial<Record<typeof lifecycleNames[number], LifecycleTimes>>>
  readonly decidedMs: number
  readonly documentBytes: number
  readonly documentScore: number
  readonly runs: { readonly read: number; readonly document: number }
  readonly characters: { readonly read: number; readonly document: number }
}

/** `of` over `by`, none when `of` is missing or `by` is 0 or missing. */
const ratioOf = (of: number | undefined, by: number | undefined): number | undefined =>
  of === undefined || by === undefined || by === 0 ? undefined : of / by

/**
 * The inputs of a second look (`CompleteReadScore.SecondLookModel`), as it
 * was measured. A missing one is left out, so that the score reads it as
 * missing.
 *
 * - `doc_score`: the body-end score.
 * - `r500_`: the page's requests at 500 ms on the requests' clock, 500 ms
 *   and `requestsAheadMs` after the body's end, of the kinds `lookKinds`
 *   names in any frame, none to a beacon, analytics or advertising host,
 *   whatever its kind: how many are pending then, in all and by kind, how
 *   many started after the body's end and by then, and how many ended so,
 *   a failed one when its failure shows; and whether the widest gate is open
 *   then (`widestGateOpen`), 1 or 0.
 * - `g<moment>_` and `l<moment>_`: each probe answered by `decidedMs`, its
 *   metrics (`lookMetrics`) and its content's CSS height and width; with
 *   `g_nodes_growth` and `l_height_growth`, the nodes and height at 500 ms
 *   over those at 100 ms, and `g_nodes_per_kb`, the nodes at 500 ms per
 *   kilobyte of the served document.
 * - `e_<name>_in` and `e_<name>_ms`, for each lifecycle event the look
 *   reads: whether the main document's first event of that name was
 *   received by `decidedMs`, 1 or 0, and if so its time after the body's
 *   end.
 * - `h_runs` and `h_html`: the HTML read's runs over the document's, and
 *   its characters over the document's.
 */
export const secondLookInputs = (look: LookRead): Inputs => {
  const inputs: Record<string, number | undefined> = { doc_score: look.documentScore }
  const at = lookMoment + look.requestsAheadMs
  const counted = look.records.filter((record) => lookTypes.has(record.type ?? "") && !isBeacon(record.url))
  const waiting = counted.filter((record) => isPendingAt(record, at))
  inputs["r500_pending"] = waiting.length
  inputs["r500_started"] = counted.filter((record) => record.startMs > 0 && record.startMs <= at).length
  inputs["r500_ended"] =
    counted.filter((record) => record.endMs !== undefined && record.endMs > 0 && record.endMs <= at).length
  inputs["r500_gate_widest"] = Number(widestGateOpen(look.records, at))
  for (const [kind, types] of lookKinds) {
    inputs[`r500_pending_${kind}`] = waiting.filter((record) =>
      (types as ReadonlyArray<string>).includes(record.type ?? "")
    )
      .length
  }
  const taken = new Map<number, { readonly nodes?: number; readonly height?: number }>()
  for (const moment of probeMoments) {
    const probe = look.probes.find((each) => each.moment === moment)
    const answered = probe !== undefined &&
      Math.max(probe.metrics.answeredMs, probe.layout.answeredMs) <= look.decidedMs
    const metrics = answered ? probe.metrics.answer ?? {} : {}
    const size = answered ? probe.layout.answer : undefined
    for (const name of lookMetrics) inputs[`g${moment}_${name}`] = metrics[name]
    inputs[`l${moment}_height`] = size?.height
    inputs[`l${moment}_width`] = size?.width
    taken.set(moment, {
      ...(metrics["Nodes"] === undefined ? {} : { nodes: metrics["Nodes"] }),
      ...(size === undefined ? {} : { height: size.height })
    })
  }
  const last = taken.get(lookMoment)
  const first = taken.get(probeMoments[0])
  inputs["g_nodes_growth"] = ratioOf(last?.nodes, first?.nodes)
  inputs["l_height_growth"] = ratioOf(last?.height, first?.height)
  inputs["g_nodes_per_kb"] = ratioOf(last?.nodes, look.documentBytes / 1024)
  for (const name of lifecycleNames) {
    const event = look.lifecycle[name]
    const received = event !== undefined && event.receivedMs <= look.decidedMs
    inputs[`e_${name}_in`] = Number(received)
    inputs[`e_${name}_ms`] = received ? event.atMs : undefined
  }
  inputs["h_runs"] = ratioOf(look.runs.read, look.runs.document)
  inputs["h_html"] = ratioOf(look.characters.read, look.characters.document)
  return Object.fromEntries(
    Object.entries(inputs).flatMap(([name, value]) => value === undefined ? [] : [[name, value]])
  )
}
