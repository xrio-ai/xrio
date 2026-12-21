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
 *   by the moment the DOM's read ended.
 *
 * Each family of inputs shares a prefix: `s_` the document's markup, read
 * and requests, `h_` its headers, `t_` a read's structure, `p_` the
 * placeholders in a page's markup, `n_` its requests by class, `c_` the
 * requests that bring a page's content, `m_` a DOM read against the reads
 * before it, `k_` its main content against the document's. A moment the
 * Engine did not reach has no inputs, and the score reads them as missing.
 *
 * Each input is computed exactly as the score was fitted on it, to the last
 * unit: `CompleteReadPage` holds the text rules that differ from JavaScript's
 * own. The gates (`safeGateOpen`, `widestGateOpen`) say whether a DOM read's
 * moment may serve at all.
 */
import { Content } from "@xrio-ai/content"
import type { Page, Protocol } from "@xrio-ai/driver"
import { Option } from "effect"
import { getDomain } from "tldts"
import {
  bytesAsRead,
  caseless,
  lengthOf,
  type Markup,
  prefixOf,
  readMarkup,
  space,
  textAsRead,
  trim,
  trimStart,
  utf8LengthOf
} from "./CompleteReadPage.ts"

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
 * The requests of a page, from its `Network` events, every frame's, by the
 * browser's own timestamps. The main document is the first `Document`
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
  private readonly endListeners: Array<() => void> = []

  /** Tells `listener`, from now on, after each request's end, finished or failed, is recorded. */
  onEnd(listener: () => void): void {
    this.endListeners.push(listener)
  }

  /**
   * How many documents, scripts and fetches are pending now, as the safe
   * gate counts them: sent, in any frame, with no end seen yet.
   */
  contentPending(): number {
    let count = 0
    for (const logged of this.order) {
      if (contentTypes.has(logged.type ?? "") && logged.end === undefined) count++
    }
    return count
  }

  /** Records one event. */
  add(event: RequestEvent): void {
    const { requestId, timestamp } = event.params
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

/** The score's inputs, by name; one the Engine could not compute is absent. */
export type Inputs = Record<string, number>

/**
 * A read's runs: each run of 5 words one after another in its Markdown,
 * read as the completeness check compares texts (`comparableWordsOf`), the
 * words apart by one space.
 */
export type Runs = ReadonlySet<string>

const runsOf = (markdown: string): Runs => {
  const words = Content.comparableWordsOf(markdown)
  const runs = new Set<string>()
  for (let index = 0; index + 5 <= words.length; index++) runs.add(words.slice(index, index + 5).join(" "))
  return runs
}

const countIn = (runs: Runs, other: Runs): number => {
  let count = 0
  for (const run of runs) if (other.has(run)) count++
  return count
}

/** A share, its denominator at least 1. */
const per = (count: number, of: number): number => count / Math.max(1, of)

/** How many times `part` is in `text`, the occurrences apart. */
const occurrencesOf = (text: string, part: string): number => {
  let count = 0
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) count++
  return count
}

// The heading the shown text a read's main content left out goes under.
const leftOutHeading = "## The page's other text\n\n"

/** A read's Markdown of its main content: all of it before the left-out text's heading, if it has one. */
const mainOf = (markdown: string): string => {
  const at = markdown.lastIndexOf(leftOutHeading)
  return at === -1 ? markdown : markdown.slice(0, at)
}

const utf8 = new TextEncoder()

/** The 32-bit FNV-1a hash of `text`'s UTF-8 bytes. */
const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5
  for (const byte of utf8.encode(text)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  return hash
}

/**
 * The first heading of a read's main content, by the hash of its line, in
 * lower case, white space at either end trimmed: two reads have the same
 * heading when the hashes are equal, as the score was fitted.
 */
const headingOf = (main: string): number | undefined => {
  const line = main.split("\n").find((each) => each.startsWith("#"))
  return line === undefined ? undefined : fnv1a(trim(line).toLowerCase())
}

const startsWithAny = (text: string, starts: ReadonlyArray<string>): boolean =>
  starts.some((start) => text.startsWith(start))

const numberedItem = new RegExp(`^[${space}]*\\p{Nd}+\\. `, "u")

// A Markdown link is read as the score's inputs were measured: a `[`, the
// first `]` after it, a `(` at once, and the first `)` after that, the text
// between them anything. Both reads below find them in one pass, where a
// regular expression would read the rest of the text again from each `[`
// that starts no link, as a code listing's brackets can, which takes time in
// the square of the text's length.

/**
 * The total length of the links in `text`, each found from the first `[`
 * after the one before it, as a regular expression's global search finds
 * them. The first `]` found is kept for each later `[` before it, which
 * shares it: none of the text is read twice.
 */
const linkLengthOf = (text: string): number => {
  let total = 0
  let close = -1
  for (let open = text.indexOf("["); open !== -1;) {
    if (close < open) close = text.indexOf("]", open + 1)
    // No `]` after this `[`, so none after any later one.
    if (close === -1) break
    if (text.charCodeAt(close + 1) !== 0x28) {
      open = text.indexOf("[", open + 1)
      continue
    }
    const end = text.indexOf(")", close + 2)
    // No `)` after this link's `(`, so none after a later one's, which comes after it.
    if (end === -1) break
    total += lengthOf(text.slice(open, end + 1))
    open = text.indexOf("[", end + 1)
  }
  return total
}

/**
 * Whether `line` is a link alone: after white space, and a `-` or `*` and
 * white space after it, if any, with nothing but white space after it.
 */
const isLinkLine = (line: string): boolean => {
  let rest = trimStart(line)
  if (rest.startsWith("-") || rest.startsWith("*")) rest = trimStart(rest.slice(1))
  if (!rest.startsWith("[")) return false
  const close = rest.indexOf("]", 1)
  if (close === -1 || rest.charCodeAt(close + 1) !== 0x28) return false
  const end = rest.indexOf(")", close + 2)
  return end !== -1 && trim(rest.slice(end + 1)) === ""
}

/**
 * The structure of a read's main content (`t_`), over its lines with text:
 * headings by level, list items, the share of short lines and the mean line
 * length, long paragraphs, table rows, images, the share of it in links and
 * of lines that are a link alone, and the main content's share of the read.
 */
const structureOf = (markdown: string) => {
  const main = mainOf(markdown)
  const lines = main.split("\n").filter((line) => trim(line) !== "")
  const lineCount = Math.max(1, lines.length)
  const lengths = lines.map(lengthOf)
  return {
    lines: lines.length,
    h1: lines.filter((line) => line.startsWith("# ")).length,
    h2: lines.filter((line) => line.startsWith("## ")).length,
    h3: lines.filter((line) => line.startsWith("### ")).length,
    items: lines.filter((line) => startsWithAny(trimStart(line), ["- ", "* ", "+ "]) || numberedItem.test(line)).length,
    short_share: lengths.filter((length) => length < 40).length / lineCount,
    mean_line: lengths.reduce((sum, length) => sum + length, 0) / lineCount,
    long_paras: lines.filter((line, index) => lengths[index]! >= 200 && !startsWithAny(line, ["#", "-", "*", "|"]))
      .length,
    table_rows: lines.filter((line) => line.startsWith("|")).length,
    images: occurrencesOf(main, "!["),
    link_density: per(linkLengthOf(main), lengthOf(main)),
    link_lines: lines.filter(isLinkLine).length / lineCount,
    main_share: per(lengthOf(main), lengthOf(markdown))
  }
}

/**
 * The placeholders in a page's markup (`p_`): start tags, shown text, empty
 * containers and their share of the tags, empty containers a framework
 * renders into, images, those with no source or a `data:` one or loaded
 * later, loading skeletons, busy elements, lists and empty lists.
 */
const placeholdersOf = (markup: Markup) => ({
  tags: markup.tags,
  text_chars: markup.textLength,
  empty: markup.empty,
  empty_share: per(markup.empty, markup.tags),
  empty_root: markup.emptyRoots,
  img: markup.images,
  img_nosrc: markup.imagesWithoutSource,
  img_data_src: markup.imagesWithDataSource,
  img_lazy: markup.deferredSources + markup.lazyLoading,
  skeleton: markup.skeletons,
  aria_busy: markup.busy,
  lists: markup.lists,
  empty_lists: markup.emptyLists
})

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
 * The inputs that hang on what is pending at `t`, over every request, any
 * frame's, whenever it started: how many are pending, of them data and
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
 * any of the page's frames, whenever it started.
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
  !records.some((record) =>
    isPendingAt(record, t) && contentTypes.has(record.type ?? "") &&
    !(beaconTypes.has(record.type ?? "") && isBeacon(record.url))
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

/** What a DOM read's inputs set against the document's: the document's markup's length, its read's runs, its main content's. */
export interface DocumentContext {
  /** The document's length in UTF-8 bytes, as its inputs read it. */
  readonly length: number
  readonly runs: Runs
  readonly main: string
  readonly mainRuns: Runs
  readonly heading: number | undefined
}

// Where a framework's markers are looked for: the start of a page's markup.
const markedLength = 3_000_000
/** Markers of the frameworks the score reads, each matched without regard to case. */
const frameworkMarkers = Object.entries({
  next: ["/_next/static", "__NEXT_DATA__", "self.__next_f"],
  nuxt: ["__NUXT__", "/_nuxt/"],
  wordpress: ["wp-content", "wp-json"],
  alpine: ["x-data="],
  jquery: ["jquery"],
  salesforce: ["salesforce", "force.com"],
  enable_js: [
    "enable javascript",
    "javascript is required",
    "javascript is disabled",
    "requires javascript",
    "turn on javascript"
  ]
}).map(([name, markers]) => [name, new RegExp(markers.map(caseless).join("|"))] as const)

// The longest part of a script's text that its strings are read from, and the
// most string text read from a page's scripts, in code points.
const mostStringText = 4_000_000

/** A string literal in a script: `"`, then escapes and anything but `"`, `\` or a line feed, then `"`. */
const stringLiteralsOf = function*(source: string): Generator<string> {
  for (let start = source.indexOf("\""); start !== -1;) {
    let at = start + 1
    let ended = false
    while (at < source.length) {
      const character = source[at]
      if (character === "\"") {
        ended = true
        break
      }
      if (character === "\n" || (character === "\\" && (at + 1 >= source.length || source[at + 1] === "\n"))) break
      at += character === "\\" ? 2 : 1
    }
    if (ended) {
      yield source.slice(start + 1, at)
      start = source.indexOf("\"", at + 1)
    } else start = source.indexOf("\"", start + 1)
  }
}

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text))
const tag = /<[^>]+>/g

/**
 * The natural-language strings in a page's scripts: each string literal of
 * at least 12 code points with at least 3 spaces that does not start as a
 * URL, a path, an object or markup, read as JSON reads a string (or as
 * written when it cannot be), any tag in it a space; one a line. A script
 * whose quotes are mostly escaped is JSON inside a string, read one level
 * down first.
 */
const stringTextOf = (sources: ReadonlyArray<string>): string => {
  const found: Array<string> = []
  let total = 0
  for (const whole of sources) {
    let source = prefixOf(whole, mostStringText)
    if (occurrencesOf(source, "\\\"") * 2 > occurrencesOf(source, "\"")) {
      source = source.replaceAll("\\\\", "\0").replaceAll("\\\"", "\"").replaceAll("\0", "\\")
    }
    for (const literal of stringLiteralsOf(source)) {
      if (lengthOf(literal) < 12 || occurrencesOf(literal, " ") < 3) continue
      if (startsWithAny(literal, ["http", "/", "{", "<"])) continue
      const parsed = Option.getOrUndefined(parseJson(`"${literal}"`))
      let value = typeof parsed === "string" ? parsed : literal
      if (value.includes("<") && value.includes(">")) value = value.replace(tag, " ")
      found.push(value)
      total += lengthOf(value)
      // Past the most, each further script gives its first string alone.
      if (total > mostStringText) break
    }
  }
  return found.join("\n")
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
 * The inputs at the main document's body end, and what a DOM read's inputs
 * set against the document's (`markInputs`).
 */
export const documentInputs = (read: DocumentRead): { readonly inputs: Inputs; readonly context: DocumentContext } => {
  const decoded = read.body._tag === "Decoded"
  const served = read.body._tag === "Served" ? read.body.bytes : utf8.encode(read.body.text)
  const html = bytesAsRead(served)
  const markup = readMarkup(html)
  const htmlLength = utf8LengthOf(html)
  const markdown = textAsRead(read.markdown)
  const runs = runsOf(markdown)
  const main = mainOf(markdown)
  const mainRuns = runsOf(main)

  const strings = Object.fromEntries(
    ([["json", [...markup.jsonTexts, ...markup.stateTexts]], ["ld", markup.linkedDataTexts]] as const).flatMap(
      ([name, sources]) => {
        const found = runsOf(stringTextOf(sources))
        const absent = found.size - countIn(found, runs)
        return [
          [`s_${name}_runs`, found.size],
          [`s_${name}_absent_runs`, absent],
          [`s_${name}_absent_share`, found.size > 0 ? absent / found.size : 0],
          [`s_${name}_absent_over_d`, per(absent, runs.size)]
        ]
      }
    )
  )
  const lowered = prefixOf(html.toLowerCase(), markedLength)
  const frameworks = Object.fromEntries(
    frameworkMarkers.map(([name, marker]) => [`s_fw_${name}`, Number(marker.test(lowered))])
  )
  const stateLength = [...markup.stateTexts, ...markup.jsonTexts].reduce((sum, text) => sum + lengthOf(text), 0)
  const check = read.completeness === undefined
    ? undefined
    : read.completeness._tag === "Complete"
    ? "Complete"
    : read.completeness.reason
  const lengths = read.lengths
  const lines = main.split("\n")
  const before = read.records.filter((record) => record.startMs <= 0)
  const pending = pendingInputsAt(read.records, 0)

  const inputs: Inputs = {
    s_html_bytes: htmlLength,
    s_doc_bytes: served.length,
    s_text_chars: markup.textLength,
    s_text_words: markup.textWords,
    s_text_share: per(markup.textLength, htmlLength),
    s_tags: markup.tags,
    s_divs: markup.divs,
    s_empty: markup.empty,
    s_empty_share: per(markup.empty, markup.tags),
    s_empty_with_id: markup.emptyNamed,
    s_empty_root: markup.emptyRoots,
    s_aria_busy: markup.busy,
    s_loading_tokens: markup.loadingNamed,
    s_lazy_attr: markup.lazyLoading,
    s_data_src: markup.deferredSources,
    s_inline_script_bytes: markup.inlineScriptLength,
    s_inline_scripts: markup.inlineScripts,
    s_external_scripts: markup.externalScripts,
    s_module_scripts: markup.moduleScripts,
    s_async_defer: markup.asyncScripts,
    s_script_share: per(markup.inlineScriptLength, htmlLength),
    s_json_script_bytes: markup.jsonScriptLength,
    s_ldjson_bytes: markup.linkedDataLength,
    s_style_bytes: markup.styleLength,
    s_noscript_chars: markup.noscriptLength,
    s_templates: markup.templates,
    s_links: markup.links,
    s_headings: markup.headings,
    s_images: markup.images,
    s_iframes: markup.iframes,
    s_forms: markup.forms,
    s_buttons: markup.buttons,
    s_main: markup.mains,
    s_article: markup.articles,
    s_state_next_data: Number(html.includes("__NEXT_DATA__")),
    s_state_next_f: Number(html.includes("self.__next_f")),
    ...frameworks,
    s_state_bytes: stateLength,
    s_state_over_text: per(stateLength, markup.textLength),
    ...strings,
    ...headerInputs(read.headers, decoded),
    s_check_Complete: Number(check === "Complete"),
    s_check_tooShort: Number(check === "tooShort"),
    s_check_titleMissing: Number(check === "titleMissing"),
    s_bar_bodyLength: lengths?.bodyLength ?? 0,
    s_bar_unshown: lengths?.unshown ?? 0,
    s_bar_markdown: lengths?.markdown ?? 0,
    s_bar_kept: lengths?.kept ?? 0,
    s_bar_length: lengths?.length ?? 0,
    s_bar_kept_share: per(lengths?.kept ?? 0, lengths?.length ?? 0),
    s_d_chars: lengthOf(markdown),
    s_d_main_chars: lengthOf(main),
    s_d_other_chars: lengthOf(markdown) - lengthOf(main),
    s_d_headings: lines.filter((line) => line.startsWith("#")).length,
    s_d_list_items: lines.filter((line) => startsWithAny(trimStart(line), ["- ", "* ", "1. "])).length,
    s_d_links: occurrencesOf(main, "]("),
    s_d_words: Content.comparableWordsOf(markdown).length,
    s_d_runs: runs.size,
    s_d_over_text: per(lengthOf(markdown), markup.textLength),
    s_req_before: before.length,
    s_req_before_data: before.filter((record) => dataTypes.has(record.type ?? "")).length,
    s_req_before_script: before.filter((record) => record.type === "Script").length,
    s_body_after_fetch_ms: read.bodyAfterFetchMs,
    s_req0_pending: pending.pending,
    s_req0_pending_script: pending.pendingScripts,
    ...prefixed("t_doc", structureOf(markdown)),
    ...prefixed("p_doc", placeholdersOf(markup)),
    ...named("n_doc", { ...pending.byClass, awaited: pending.pending }, networkNames.doc),
    c_doc_pending: pending.contentPending,
    c_doc_since_start: pending.sinceContentStart
  }
  return { inputs, context: { length: htmlLength, runs, main, mainRuns, heading: headingOf(main) } }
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
 * The inputs at the DOM read about `mark` ms after the body end, and its
 * read's runs, which the next DOM read sets itself against.
 */
export const markInputs = (
  mark: "1000" | "2000",
  read: MarkRead
): { readonly inputs: Inputs; readonly runs: Runs } => {
  const { t, document, previousRuns, records } = read
  const html = textAsRead(read.html)
  const markdown = textAsRead(read.markdown)
  const runs = runsOf(markdown)
  const main = mainOf(markdown)
  const mainRuns = runsOf(main)
  const inDocument = countIn(document.runs, runs)
  const mainInDocumentMain = countIn(document.mainRuns, mainRuns)
  const pending = pendingInputsAt(records, t)
  const m = `m${mark}`
  const inputs: Inputs = {
    [`${m}_t`]: t,
    [`${m}_started`]: read.started,
    [`${m}_runs`]: runs.size,
    [`${m}_chars`]: lengthOf(markdown),
    [`${m}_html_chars`]: lengthOf(html),
    [`${m}_html_over_doc`]: per(lengthOf(html), document.length),
    [`${m}_doc_in_mark`]: document.runs.size > 0 ? inDocument / document.runs.size : 0,
    [`${m}_mark_in_doc`]: runs.size > 0 ? inDocument / runs.size : 0,
    [`${m}_new_vs_doc`]: per(runs.size - inDocument, document.runs.size),
    [`${m}_new_vs_prev`]: per(runs.size - countIn(runs, previousRuns), runs.size),
    [`${m}_lost_vs_prev`]: per(previousRuns.size - countIn(previousRuns, runs), previousRuns.size),
    [`${m}_growth_vs_doc`]: per(runs.size, document.runs.size),
    [`${m}_growth_vs_prev`]: per(runs.size, previousRuns.size),
    [`${m}_bar_length`]: read.lengths?.length ?? 0,
    [`${m}_bar_kept`]: read.lengths?.kept ?? 0,
    ...prefixed(`${m}_req`, {
      ...requestCountsAt(records, t),
      pending: pending.pending,
      pending_data: pending.pendingData,
      pending_script: pending.pendingScripts
    }),
    [`k${mark}_doc_main_in_main`]: per(mainInDocumentMain, document.mainRuns.size),
    [`k${mark}_main_in_doc_main`]: per(mainInDocumentMain, mainRuns.size),
    [`k${mark}_doc_main_in_all`]: per(countIn(document.mainRuns, runs), document.mainRuns.size),
    [`k${mark}_same_heading`]: Number(document.heading !== undefined && document.heading === headingOf(main)),
    [`k${mark}_main_ratio`]: per(lengthOf(main), lengthOf(document.main)),
    // The model at 2,000 ms reads no empty root, and neither reads a DOM read's table rows.
    ...prefixed(`p${mark}`, placeholdersOf(readMarkup(html)), mark === "2000" ? ["empty_root"] : []),
    ...prefixed(`t${mark}`, structureOf(markdown), ["table_rows"]),
    ...named(`n${mark}`, networkAt(records, t, pending), networkNames[mark]),
    [`c${mark}_pending`]: pending.contentPending,
    [`c${mark}_since_start`]: pending.sinceContentStart,
    [`c${mark}_since_end`]: pending.sinceContentEnd
  }
  return { inputs, runs }
}
