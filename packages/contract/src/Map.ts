// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { HttpUrl, httpUrlRule, RequestId, timeoutMsField } from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { discoveryFields, maxDiscoveryUrlLength } from "./Discovery.ts"
import { Cost } from "./FetchMeta.ts"
import { described } from "./Field.ts"

/**
 * The most URLs one Map returns: 10,000. A Map answers within its request,
 * so its answer is held whole at once, by the Engine and by the client. Each
 * entry holds at most two URLs, its own and where it was found, each of at
 * most `maxDiscoveryUrlLength` characters, so an answer holds at most about
 * 160 MB of URLs however long a site's URLs are; at the length of most
 * sites' URLs, about a hundred characters, 10,000 entries are about 2.5 MB
 * of JSON.
 */
export const maxMapLimit = 10_000

/**
 * The most URLs a Map returns when its request leaves `limit` out: 1,000.
 * Written once, as `Search.ts` writes its own, so that an interface that
 * states it, as the command line's `--limit`, cannot part from it;
 * `timeoutMs`'s is in `Common.ts`, shared with every request that takes a
 * time limit.
 */
export const mapLimitByDefault = 1_000

/**
 * Where a Map looks for a Site's URLs: `sitemapsAndLinks`, the default, both;
 * `sitemaps`, the sitemaps alone, which loads no page; `links`, the links of
 * the pages it loads alone, from the start URL's on.
 */
export const MapSources = Schema.Literals(["sitemapsAndLinks", "sitemaps", "links"])
export type MapSources = typeof MapSources.Type

/** Where a Map looks for URLs when its request leaves `sources` out: both, `sitemapsAndLinks`. */
export const mapSourcesByDefault: MapSources = "sitemapsAndLinks"

/**
 * Map a Site: find the URLs of the start URL's Site that the request's rules
 * take, from the Site's sitemaps and from the links of its pages, and return
 * them without the pages' content. The sitemaps are those robots.txt names
 * and `/sitemap.xml`; a page is loaded only to read its links. Every sitemap
 * and page is read under its Site's politeness limits, and, unless the
 * request ignores it, its origin's robots.txt. A URL a sitemap lists is
 * taken as one link from the start URL, for `maxDepth`.
 *
 * A Map answers within its request. It ends when it has nothing left to
 * read, when it has listed `limit` URLs, or when its `timeoutMs` ends, and
 * answers then with the URLs it found, saying which ended it
 * (`MapData.ended`). A URL listed and then unlisted, as when its origin's
 * robots.txt read again disallows it, counts toward `limit`, so a Map that
 * ends at its limit can give fewer URLs.
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface decodes a request with `decodeMapRequest`, which refuses it.
 */
export class MapRequest extends Schema.Class<MapRequest>("MapRequest")({
  /**
   * The URL to start from: it sets the Site, the host or the path the Map
   * keeps to (`scope`), and its page is the first whose links are read. The
   * Engine refuses one longer than `maxDiscoveryUrlLength` UTF-16 code units,
   * as given or in the form an answer's `url` takes (`MapUrl`).
   */
  url: described(
    HttpUrl,
    `The URL to start from, which sets the Site the Map keeps to: ${httpUrlRule}; the Engine refuses one longer than ${maxDiscoveryUrlLength} UTF-16 code units, as given or in the form an answer's url takes`
  ),
  ...discoveryFields,
  /**
   * Where to look for URLs: the sitemaps, the pages' links, or both, which
   * is the default.
   */
  sources: described(
    MapSources,
    "Where to look for URLs: sitemapsAndLinks, both; sitemaps, the Site's sitemaps alone, loading no page; links, the links of the pages loaded, from the start URL's on. A URL a sitemap lists counts as one link from the start URL, for maxDepth",
    { default: mapSourcesByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(mapSourcesByDefault)),
    Schema.withConstructorDefault(Effect.succeed(mapSourcesByDefault))
  ),
  /**
   * The most URLs to return, from 1 to `maxMapLimit`, 1,000 by default. The
   * Map ends once it has listed that many, as `MapData.ended` says.
   */
  limit: described(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxMapLimit })),
    `The most URLs to return, from 1 to ${maxMapLimit}; the Map ends once it has listed that many, as ended says`,
    { default: mapLimitByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(mapLimitByDefault)),
    Schema.withConstructorDefault(Effect.succeed(mapLimitByDefault))
  ),
  /**
   * How long the Map may take, in milliseconds, from 1,000 to 300,000,
   * 60,000 by default, every sitemap and page included. A Map still running
   * then ends, and answers with the URLs it found by then.
   */
  timeoutMs: timeoutMsField(
    "How long the Map may take, in milliseconds, every sitemap and page included; then it answers with the URLs found by then"
  )
}) {}

/**
 * Decodes a Map as an interface receives it. A request that names a field a
 * Map does not take, as a misspelled option, fails with `InvalidRequest`
 * rather than running without it. The message names the first problem and
 * quotes none of the request's values, neither its URL nor its rules: it
 * names a field a Map takes, and says of any other that the request holds a
 * field the contract does not know, never its name, which is the caller's
 * text and can hold the URL or a rule in any form.
 */
export const decodeMapRequest = Effect.fn("MapRequest.decode")(
  requestDecoder(MapRequest, new Set(Object.keys(MapRequest.fields)))
)

/**
 * How a Map found a URL first: `start`, the start URL itself; `redirect`, a
 * URL a page it loaded redirected to; `sitemap`, a URL a sitemap lists;
 * `link`, a URL a page it loaded links to.
 */
export const MapFoundBy = Schema.Literals(["start", "redirect", "sitemap", "link"])
export type MapFoundBy = typeof MapFoundBy.Type

/**
 * The most characters of an entry's `lastModified`: 64, a W3C Datetime of a
 * day, a time, an offset and a fraction of a second of up to 38 digits,
 * more than any clock gives. Its form is ASCII, so its characters and its
 * UTF-16 code units are one count. A sitemap's `lastmod` longer than this
 * gives its entry no `lastModified`, and the entry's URL is still given: the
 * bound keeps what a sitemap writes there from growing an answer without
 * bound, and a date is not cut to it, which would give one the sitemap did
 * not write.
 */
export const maxLastModifiedLength = 64

/**
 * A date as sitemaps.org's `lastmod` writes it, in one of the W3C Datetime
 * forms: a year, a month, a day, or a day with a time to the minute, the
 * second or a fraction of it in any number of digits, and its offset from
 * UTC. The pattern gives the form, and a check after it takes only a date
 * and a time that exist: a month from 01 to 12, a day the month has in that
 * year, an hour to 23, a minute and a second to 59, and an offset's hours to
 * 23 and its minutes to 59. It is at most `maxLastModifiedLength` characters,
 * so that what a sitemap writes there adds a bounded number to an answer's
 * size. The document holds the length, and the field's description says the
 * form and that the date exists in words; it holds neither the pattern nor
 * the check.
 */
const w3cDatetimeForm =
  /^([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]+)?)?(?:Z|[+-]([0-9]{2}):([0-9]{2})))?)?)?$/

/** Whether the parts a `w3cDatetimeForm` match gives name a date and a time that exist. */
const existsAt = (match: RegExpExecArray): boolean => {
  const [, year, month, day, hour, minute, second, offsetHours, offsetMinutes] = match.map((part) =>
    part === undefined ? undefined : Number(part)
  )
  if (month !== undefined && (month < 1 || month > 12)) return false
  if (year !== undefined && month !== undefined && day !== undefined) {
    // The Gregorian calendar's leap years, for every year of four digits, as ISO 8601 counts them.
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    const daysInMonth = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31
    if (day < 1 || day > daysInMonth) return false
  }
  return [[hour, 23], [minute, 59], [second, 59], [offsetHours, 23], [offsetMinutes, 59]].every(([value, most]) =>
    value === undefined || most === undefined || value <= most
  )
}

const w3cDatetime = Schema.String.check(
  Schema.isMaxLength(maxLastModifiedLength),
  Schema.isPattern(w3cDatetimeForm, {
    message: "Expected a date in a W3C Datetime form, as a sitemap's lastmod writes it"
  }),
  Schema.makeFilter((date: string) => {
    const match = w3cDatetimeForm.exec(date)
    return match !== null && existsAt(match) ? undefined : "Expected a date and a time that exist"
  })
)

/** Whether the code unit or octet `code` is a hex digit, `0` to `9`, `A` to `F` or `a` to `f`. */
const isHexDigit = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66)

/** Whether the octet `octet` is one RFC 3986 calls unreserved: a letter, a digit, `-`, `.`, `_` or `~`. */
const isUnreserved = (octet: number): boolean =>
  isHexDigit(octet) || (octet >= 0x41 && octet <= 0x5a) || (octet >= 0x61 && octet <= 0x7a) ||
  octet === 0x2d || octet === 0x2e || octet === 0x5f || octet === 0x7e

/**
 * Whether `url` is in the form the Engine's discovery keeps a URL by, its
 * key, as far as a URL's text shows it: written as the URL parser writes it,
 * so that every reader takes the same host; with no fragment; with each
 * percent-encoded octet's two hex digits in upper case; and with no octet
 * RFC 3986 calls unreserved encoded, but for a hex digit right after a `%`
 * that starts no escape and one hex digit, which decoding would make an
 * escape of that `%`, as `%42` in `%A%42`. Two spellings of one URL that a
 * site may route apart, as `/` and `%2F`, are two keys, so no more of the
 * form shows in the text. Each escape is judged by the two characters
 * before it, so the check reads the URL a fixed number of times.
 */
const isKeyForm = (url: string): boolean => {
  if (url.includes("#") || !URL.canParse(url) || new URL(url).href !== url) return false
  for (const escape of url.matchAll(/%([0-9A-Fa-f]{2})/g)) {
    const [, digits = ""] = escape
    if (digits !== digits.toUpperCase()) return false
    const octet = Number.parseInt(digits, 16)
    if (!isUnreserved(octet)) continue
    const at = escape.index
    // A `%`, one hex digit and this escape's `%`: a `%` that starts no escape.
    const afterBarePercent = url[at - 2] === "%" && isHexDigit(url.charCodeAt(at - 1))
    if (!(afterBarePercent && isHexDigit(octet))) return false
  }
  return true
}

/**
 * A URL as an answer gives it: in the one form the Map keeps each URL by
 * (`isKeyForm`), so that it lists each URL once however a Site spells it,
 * and of at most `maxDiscoveryUrlLength` characters, the longest the Map
 * takes. Written as the URL parser writes it, it is ASCII, so its
 * characters and its UTF-16 code units are one count.
 */
const KeyUrl = HttpUrl.check(
  Schema.isMaxLength(maxDiscoveryUrlLength),
  Schema.makeFilter((url: string) =>
    isKeyForm(url)
      ? undefined
      : "Expected a URL as the Map keeps it: as a URL parser writes it, without a fragment, each escape in upper case and no unreserved character encoded, but a hex digit right after a % that starts no escape and one hex digit"
  )
)

/** What the document says of a URL an answer gives, beside each field that holds one. */
const keyUrlRule =
  `as a URL parser writes it, without its fragment, with each percent-encoded octet in upper case and an encoded letter, digit, -, ., _ or ~ decoded, but a hex digit right after a % that starts no escape and one hex digit, which stays encoded, as %42 in %A%42; of at most ${maxDiscoveryUrlLength} characters`

/**
 * One URL a Map found, with what it knows of it without loading it. An entry
 * found by a redirect, a sitemap or a link says where (`foundIn`), and the
 * start URL's says nowhere.
 */
export const MapUrl = Schema.Struct({
  /** The URL, in the one form the Map keeps each URL by (`KeyUrl`). */
  url: described(KeyUrl, `The URL, once however the Site spells it: ${keyUrlRule}`),
  /** How the Map found it first. */
  foundBy: described(
    MapFoundBy,
    "How the Map found it first: start, the start URL; redirect, where a page redirected; sitemap, listed in a sitemap; link, linked from a page"
  ),
  /**
   * Where the Map found it first, in the form `url` takes: the URL that
   * redirected to it, the sitemap that lists it or the page that links to
   * it. Present exactly when `foundBy` is not `start`.
   */
  foundIn: Schema.optionalKey(
    described(
      KeyUrl,
      `Where the Map found it first: the URL that redirected to it, the sitemap that lists it or the page that links to it, ${keyUrlRule}; present exactly when foundBy is not start`
    )
  ),
  /**
   * When the page last changed, as a sitemap that lists it says, in the form
   * the sitemap writes it, when that is a W3C Datetime form, a date and a
   * time that exist, and at most `maxLastModifiedLength` characters;
   * otherwise none.
   */
  lastModified: Schema.optionalKey(
    described(
      w3cDatetime,
      `When the page last changed, as a sitemap that lists it says, in the form the sitemap writes it: a W3C Datetime of a year, a month or a day, as 2026, 2026-11 or 2026-11-30, or of a day and a time to the minute, the second or a fraction of a second, then Z or an offset from UTC, as 2026-11-30T09:15Z or 2026-11-30T09:15:00.5+00:00; a date and a time that exist; at most ${maxLastModifiedLength} characters. A sitemap's lastmod in another form, or longer, gives no lastModified, and the entry is still given`
    )
  )
}).check(
  Schema.makeFilter((entry) =>
    (entry.foundBy === "start") === (entry.foundIn === undefined)
      ? undefined
      : "Expected where the URL was found exactly when it was not the start URL"
  )
)
export type MapUrl = typeof MapUrl.Type

/**
 * What ended a Map: `complete`, nothing left to read that the rules take;
 * `limit`, it listed `limit` URLs; `timeout`, its time ended first. A URL
 * listed and then unlisted, as when its origin's robots.txt read again
 * disallows it, counts toward the limit, so a Map that `limit` ended can
 * give fewer URLs.
 */
export const MapEnd = Schema.Literals(["complete", "limit", "timeout"])
export type MapEnd = typeof MapEnd.Type

/** What a Map found: the URLs, and what ended it. */
export const MapData = Schema.Struct({
  /**
   * The URLs, each once, in the order of their text, as JavaScript compares
   * strings, by UTF-16 code units, which for these URLs, all ASCII, is the
   * order of their bytes: so that two Maps of a Site that found the same
   * URLs list them alike, and a Site's paths are listed together. Each URL
   * comes after the one before it, so none is listed twice.
   */
  urls: described(
    Schema.Array(MapUrl).check(
      Schema.isMaxLength(maxMapLimit),
      Schema.makeFilter((entries: ReadonlyArray<MapUrl>) =>
        entries.every((entry, index) => index === 0 || (entries[index - 1]?.url ?? "") < entry.url)
          ? undefined
          : "Expected the URLs each once, in the order of their text"
      )
    ),
    "The URLs, each once, in the order of their text by its bytes; none when the Map found none"
  ),
  ended: described(
    MapEnd,
    "What ended the Map: complete, nothing left to read that the rules take; limit, it listed limit URLs; timeout, its time ended first. A URL listed and then unlisted, as when its origin's robots.txt read again disallows it, counts toward the limit, so a Map that limit ended can give fewer URLs"
  )
})
export type MapData = typeof MapData.Type

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How a Map's URLs were obtained. */
export const MapMeta = Schema.Struct({
  requestId: RequestId,
  /** How many sitemaps the Map read, a sitemap index among them. */
  sitemaps: described(NonNegativeInt, "How many sitemaps the Map read, sitemap indexes among them"),
  /** How many pages the Map loaded to read their links. */
  pages: described(NonNegativeInt, "How many pages the Map loaded to read their links"),
  timingsMs: described(
    Schema.Struct({
      total: described(Schema.Finite, "How long the Map took, in milliseconds, until its result was made")
    }),
    "How long the Map took"
  ),
  /**
   * What the Map cost, as a Fetch's `cost` counts it, over every read of a
   * sitemap, a robots.txt or a page that ended before it answered, every
   * attempt included, a page's Fetch that a redirect its rules refused ended
   * among them. A read its time or its limit stopped, which ends after it
   * answers, is not counted.
   */
  cost: described(
    Cost,
    "What the Map cost, every read of a sitemap, robots.txt or page that ended before it answered counted, a page's Fetch that a redirect its rules refused ended among them; a read its time or its limit stopped is not"
  )
})
export type MapMeta = typeof MapMeta.Type

/** The result of a Map: what it found in `data`, and how in `meta`. */
export const MapResponse = Schema.Struct({
  data: described(MapData, "The URLs, and what ended the Map"),
  meta: described(MapMeta, "How the URLs were obtained")
})
export type MapResponse = typeof MapResponse.Type
