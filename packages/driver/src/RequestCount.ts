// SPDX-License-Identifier: AGPL-3.0-only
import { getDomain } from "tldts"

/**
 * The count of a document's requests in flight that tells whether its
 * network is idle, kept by the driver from the page's Network events rather
 * than taken from Chrome's `networkIdle`.
 *
 * Chrome counts a request in flight until it finishes or fails. A `fetch()`
 * whose response and first bytes have come, and whose body the page never
 * reads or the site never ends, never finishes, and neither does a beacon
 * the site never answers: a page that holds one is never idle by Chrome's
 * measure, though it has long since drawn what it shows. So a request also
 * stops counting here once its response has come and no data for it has come
 * for `silentMs`; a beacon or a CORS preflight once it has been open
 * `briefMs`; and a POST to another Site than its document's once it has been
 * open `briefMs` with no response, as an analytics or ad service a page
 * reports to can hold its answer for good, until a response to it comes.
 * Any other request waiting for its
 * response counts until it has one, however long that takes: an app's data
 * can come from a chain of requests, each sent once the one before it has
 * ended, the first taking seconds, and a site's own API can answer a POST
 * with the page's data late.
 *
 * Its limit: a body whose data comes, or pauses, over `silentMs` after its
 * response or its last data stops counting meanwhile, so the network can
 * read as idle before that data lands. Of the GETs seen to finish, none
 * had its first data come over `silentMs` after its headers; and
 * counting from a body's first data instead would keep counting the bodies
 * a page never reads, whose data may never be reported.
 *
 * Times are milliseconds on a monotonic clock, given by the caller with each
 * event and each question, so that the count itself reads no clock.
 */

/**
 * How long none of the counted requests must have been in flight for the
 * network to be idle: Chrome's own measure for `networkIdle`, so that the gap
 * between one request's end and the next one's start, as when one script
 * loads another, is not taken for the end.
 */
export const quietMs = 500

/**
 * How long a request whose response has come may go with no data before it
 * stops counting. A body that is still being sent keeps coming in chunks
 * well within it; one the page does not read, or the site holds open, goes
 * silent, and was seen to stay so for 8 to 22 seconds, never ending.
 */
export const silentMs = 1_000

/**
 * How long a beacon or a CORS preflight counts at most, and a POST to
 * another Site with no response. A page sends a beacon to report what it
 * did and draws nothing from its answer, which some sites hold back for
 * good; a preflight's own request, which follows it, is counted in its own
 * right. A page reports to an analytics or ad service of another Site by
 * POST as well, and some hold that answer back for good too.
 */
export const briefMs = 2_000

/**
 * The Network domain's types of the requests that count `briefMs` at most:
 * a beacon, which `navigator.sendBeacon` and a link's `ping` send, and a
 * CORS preflight.
 */
const briefTypes: ReadonlySet<string> = new Set(["Ping", "Preflight"])

/** What the count reads of a request as the page's network reports it sent. */
export interface Sent {
  /** The Network domain's type of the request, such as `Fetch` or `Ping`. */
  readonly type: string | undefined
  readonly method: string
  readonly url: string
  /** The URL of the document the request is sent for. */
  readonly documentUrl: string
}

/**
 * How long a request counts with no response:
 *
 * - `brief`: a beacon or a CORS preflight, `briefMs` at most, whether
 *   answered or not, and never as a request that brings the page data;
 * - `postToOtherSite`: a POST to another Site than its document's, until
 *   `briefMs` has passed with no response. Once its response has come, within
 *   that time or after it, it counts as any other request from then on, so
 *   that data it brings the page is waited for, as it is for a body gone
 *   silent whose data comes again;
 * - `awaited`: any other, until its response comes, however long that
 *   takes. A POST to its document's own Site is one, since a site's own API
 *   can answer a POST with the page's data late.
 */
export type Kind = "brief" | "postToOtherSite" | "awaited"

/** Which `Kind` of request `request` is. */
export const kindOf = (request: Sent): Kind => {
  if (request.type !== undefined && briefTypes.has(request.type)) return "brief"
  if (request.method !== "POST") return "awaited"
  const site = siteOf(request.url)
  const documentSite = siteOf(request.documentUrl)
  return site !== undefined && documentSite !== undefined && site !== documentSite ? "postToOtherSite" : "awaited"
}

/**
 * The Site of an http(s) URL: its host's registrable domain under the Public
 * Suffix List, with the list's private suffixes, or the host itself when it
 * has none, as an IP address, `localhost` or a public suffix; nothing for
 * any other URL, as a document at `about:blank` is, whose Site is not known.
 */
const siteOf = (url: string): string | undefined => {
  const parsed = URL.parse(url)
  if (parsed === null || !/^https?:$/.test(parsed.protocol)) return undefined
  const host = parsed.hostname.replace(/\.$/, "")
  return getDomain(host, { allowPrivateDomains: true, extractHostname: false }) ?? host
}

/** A request the count holds, from its being sent until it ends. */
interface Counted {
  readonly kind: Kind
  readonly sentAt: number
  /** When its response, or its latest data, came. */
  heardAt: number | undefined
}

/**
 * A document's requests in flight, counted as `RequestCount`'s
 * documentation says. Every request id it is told of is one of the
 * document's; an event for an id it does not hold is ignored, so that a
 * caller can give it every event of the page's network.
 */
export interface RequestCount {
  /**
   * Counts `requestId` as sent at `at`, as `request`; a redirect, sent again
   * under the same id, starts it over.
   */
  readonly sent: (requestId: string, request: Sent, at: number) => void
  /** Notes that `requestId`'s response, or data for it, came at `at`. */
  readonly heard: (requestId: string, at: number) => void
  /** Ends `requestId` at `at`, as it finished or failed. */
  readonly ended: (requestId: string, at: number) => void
  /** Whether, at `now`, no request has counted for `quietMs`. */
  readonly idle: (now: number) => boolean
  /** Notes that the document loaded at `at`; a later call changes nothing. */
  readonly loaded: (at: number) => void
  /**
   * Whether the document has loaded (`loaded`) and then gone a whole
   * `quietMs` with no request counting, all of it after the load, however
   * the count reads at `now`: a document that went quiet once it loaded, and
   * whose scripts asked for more after it, did go quiet. The half second
   * runs from the load, not before it, so a request a load handler sends for
   * the page's data keeps the document from being quiet, though a frame,
   * whose requests are not counted, held the load past the document's own.
   */
  readonly quietSinceLoad: (now: number) => boolean
  /**
   * Whether, at `now`, no request but a beacon or a preflight has counted
   * for `quietMs`: none of the requests that can bring the page its data is
   * under way, nor has one just ended, after which the next of a chain of
   * them is about to be sent.
   */
  readonly dataIdle: (now: number) => boolean
}

/**
 * When `request` stops counting by its `Kind`: `briefMs` after it was sent
 * for a beacon or a preflight, whatever comes after, and for a POST to
 * another Site until its response comes; never for any other.
 */
const cappedAt = (request: Counted): number =>
  request.kind === "brief" || (request.kind === "postToOtherSite" && request.heardAt === undefined)
    ? request.sentAt + briefMs
    : Infinity

/** When `request` stops counting, though it has not ended: never, for an `awaited` one with no response yet. */
const stopsAt = (request: Counted): number =>
  Math.min(request.heardAt === undefined ? Infinity : request.heardAt + silentMs, cappedAt(request))

/** Makes the count of a document with no request yet. */
export const make = (): RequestCount => {
  const requests = new Map<string, Counted>()
  // When the last of the requests that ended stopped counting, of all and of those that can bring data.
  let lastEnded = -Infinity
  let lastDataEnded = -Infinity
  // When the document loaded, and whether it has gone quiet since.
  let loadedAt: number | undefined
  let quietOnce = false
  // Whether, at `now`, none of the requests `of` takes has counted for `quietMs`.
  const quiet = (now: number, of: (request: Counted) => boolean, ended: number) => {
    let lastStop = ended
    for (const request of requests.values()) {
      if (!of(request)) continue
      const stop = stopsAt(request)
      if (stop > now) return false
      lastStop = Math.max(lastStop, stop)
    }
    return now - lastStop >= quietMs
  }
  const idle = (now: number) => quiet(now, () => true, lastEnded)
  // Only a request sent, or data that comes for one, can end a stretch of idle, so each is weighed before it is
  // taken: quiet if, by the moment it came, the count read idle with the whole of its half second after the load.
  const weigh = (at: number) => {
    if (loadedAt !== undefined && !quietOnce) quietOnce = at - loadedAt >= quietMs && idle(at)
  }
  return {
    sent: (requestId, request, at) => {
      weigh(at)
      requests.set(requestId, { kind: kindOf(request), sentAt: at, heardAt: undefined })
    },
    heard: (requestId, at) => {
      weigh(at)
      const request = requests.get(requestId)
      // Data for a beacon or a preflight past `briefMs` changes nothing; a response to a POST to another Site that
      // comes after it counts that POST again from then on (`cappedAt`).
      if (request !== undefined && !(request.kind === "brief" && at >= request.sentAt + briefMs)) {
        request.heardAt = at
      }
    },
    ended: (requestId, at) => {
      const request = requests.get(requestId)
      if (request === undefined) return
      requests.delete(requestId)
      // One that had stopped counting before it ended stopped then.
      const stop = Math.min(at, stopsAt(request))
      lastEnded = Math.max(lastEnded, stop)
      if (request.kind !== "brief") lastDataEnded = Math.max(lastDataEnded, stop)
    },
    idle,
    loaded: (at) => {
      loadedAt ??= at
    },
    quietSinceLoad: (now) => {
      weigh(now)
      return quietOnce
    },
    dataIdle: (now) => quiet(now, (request) => request.kind !== "brief", lastDataEnded)
  }
}
