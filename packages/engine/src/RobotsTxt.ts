// SPDX-License-Identifier: AGPL-3.0-only
import * as PathPattern from "./PathPattern.ts"

/**
 * A site's robots.txt, read as RFC 9309 reads it, for the group the Engine
 * obeys: the `*` group. A Session presents itself as a browser and names no
 * product token a site could address, so the rules a site writes for every
 * crawler are the ones that apply to it. Map and Crawl obey these rules by
 * default; Fetch and Search act on URLs a person or agent chose, and do not.
 * Only `parse` makes one with rules, since `allows` relies on the order it
 * keeps them in; `allowsAll` has none.
 */
export interface RobotsTxt {
  /**
   * The `*` groups' rules, every such group combined into one as the RFC
   * says: longest first, and at equal length `Allow` before `Disallow`, so
   * the first that matches a path is the one that decides it.
   */
  readonly rules: ReadonlyArray<Rule>
  /** The `Sitemap` lines' values, as written and in order, whatever group they sit in. */
  readonly sitemaps: ReadonlyArray<string>
}

/** One `Allow` or `Disallow` line of a group, read once for every URL it is matched against. */
interface Rule extends PathPattern.PathPattern {
  readonly allow: boolean
}

/**
 * The robots.txt of an origin whose file is unavailable, as a 4xx answer
 * says: it has no rules, so `allows` allows every path, as the RFC lets a
 * crawler load any.
 */
export const allowsAll: RobotsTxt = { rules: [], sitemaps: [] }

/**
 * The most bytes of a robots.txt read: 500 KiB, the least the RFC asks a
 * crawler to parse. The rest is ignored, so that a site's file costs a
 * bounded time to read, and to match a URL of bounded length against.
 */
export const maxBytes = 500 * 1024

/**
 * Reads a robots.txt's body: its first `maxBytes` as UTF-8, a line the
 * limit cuts left out, since a pattern cut short would match other paths
 * than the site wrote. `cut` says the file may go on past the bytes given,
 * so that a last line with no line break may be one cut short: by default,
 * when they are more than `maxBytes`; a reader that reads no more than
 * `maxBytes` gives it unless it knows it read the whole file. Never fails: a
 * line the RFC's grammar cannot read, as a line of malformed UTF-8 or with a
 * control character but the tab, a `User-agent` line that names no product
 * token alone or a rule whose value is no path pattern, is skipped and
 * changes no group, and the lines it can read are used, as the RFC asks. A
 * path pattern may start with `*`, as the RFC's own examples write one. No
 * regular expression reads the file, since one could backtrack: each line is
 * read by a few scans, each over it once, so that the time a file costs
 * grows with its length alone.
 */
export const parse = (body: Uint8Array, cut: boolean = body.byteLength > maxBytes): RobotsTxt => {
  const lines = readableLines(body.subarray(0, maxBytes), cut)
  const rules = new Map<string, Rule>()
  const sitemaps: Array<string> = []
  // A group starts at its first `User-agent` line and takes the ones that
  // follow it until a rule; a `User-agent` line after a rule starts the next.
  let inStart = false
  let obeyed = false
  for (const line of lines) {
    const record = recordOf(line)
    if (record === undefined) continue
    const { key, value } = record
    if (key === "user-agent") {
      if (value !== "*" && !isProductToken(value)) continue
      if (!inStart) obeyed = false
      inStart = true
      if (value === "*") obeyed = true
    } else if (key === "allow" || key === "disallow") {
      if (value !== "" && !PathPattern.isPathPattern(value)) continue
      inStart = false
      // An empty pattern matches nothing: `Disallow:` alone allows every path.
      if (!obeyed || value === "") continue
      const allow = key === "allow"
      rules.set(`${allow} ${value}`, { allow, ...PathPattern.parse(value) })
    } else if (key === "sitemap") {
      // A string of its own, so that a short value does not keep its whole line, which a slice of it would.
      if (value !== "") sitemaps.push(lineDecoder.decode(utf8.encode(value)))
    }
  }
  return { rules: [...rules.values()].toSorted(bySpecificity), sitemaps }
}

/**
 * Whether the robots.txt lets a crawler load `url`, which is on the origin
 * it came from. The rule whose pattern matches the URL's path and query with
 * the most octets decides, an `Allow` winning a tie; with none, the URL is
 * allowed. `/robots.txt` itself is always allowed.
 */
export const allows = (robots: RobotsTxt, url: URL): boolean => {
  const path = PathPattern.pathOf(url)
  if (path === "/robots.txt") return true
  for (const rule of robots.rules) {
    if (PathPattern.matches(rule, path)) return rule.allow
  }
  return true
}

/**
 * The file's lines that the RFC's grammar allows, decoded, in order. A line
 * that holds malformed UTF-8, or a control character other than the tab,
 * which the grammar has nowhere in a line, its comments included, is left
 * out whole: decoded, a malformed byte would become U+FFFD, and a rule read
 * past a control would say what the site did not write. DEL and the C1
 * controls are characters the grammar allows, and are kept. A byte order
 * mark is taken off the file's start alone. When `cut`, the last line, which
 * the limit cut, is left out too. Each byte is read a bounded number of
 * times: by the check, as the start of a sequence and as a continuation of
 * at most the three bytes before it, since a malformed sequence's bytes are
 * read again as the next possible start; and once more by the decoder, for
 * a line that is kept.
 */
const readableLines = (bytes: Uint8Array, cut: boolean): Array<string> => {
  const lines: Array<string> = []
  const byteOrderMark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  let start = byteOrderMark ? 3 : 0
  let readable = true
  let index = start
  while (index < bytes.length) {
    const byte = bytes[index] ?? 0
    if (byte === 0x0a || byte === 0x0d) {
      if (readable) lines.push(lineDecoder.decode(bytes.subarray(start, index)))
      // Neither byte is ever part of a longer UTF-8 sequence, so a line ends at either.
      index += byte === 0x0d && bytes[index + 1] === 0x0a ? 2 : 1
      start = index
      readable = true
      continue
    }
    const length = sequenceLength(bytes, index)
    if (length === 0 || (byte < 0x20 && byte !== 0x09)) {
      readable = false
      index += 1
    } else {
      index += length
    }
  }
  if (!cut && readable && start < bytes.length) lines.push(lineDecoder.decode(bytes.subarray(start)))
  return lines
}

// Decodes a line readableLines found well formed, leaving a byte order mark inside the file as the character it is.
const lineDecoder = new TextDecoder("utf-8", { ignoreBOM: true })
const utf8 = new TextEncoder()

/**
 * The length of the UTF-8 sequence that starts at `index`, as RFC 3629
 * writes one, the grammar's `UTF8-char`; 0 when it is malformed: a lone
 * continuation byte, a sequence cut short, an overlong form, a surrogate or
 * a code point past U+10FFFF.
 */
const sequenceLength = (bytes: Uint8Array, index: number): number => {
  const lead = bytes[index] ?? 0
  if (lead < 0x80) return 1
  // The sequence's length, and the range its second byte must fall in, which rules out the forms RFC 3629 does.
  const [length, low, high] = lead >= 0xc2 && lead <= 0xdf
    ? [2, 0x80, 0xbf]
    : lead === 0xe0
    ? [3, 0xa0, 0xbf]
    : lead === 0xed
    ? [3, 0x80, 0x9f]
    : lead >= 0xe1 && lead <= 0xef
    ? [3, 0x80, 0xbf]
    : lead === 0xf0
    ? [4, 0x90, 0xbf]
    : lead >= 0xf1 && lead <= 0xf3
    ? [4, 0x80, 0xbf]
    : lead === 0xf4
    ? [4, 0x80, 0x8f]
    : [0, 0, 0]
  const second = bytes[index + 1] ?? 0
  if (length === 0 || second < low || second > high) return 0
  for (let next = index + 2; next < index + length; next++) {
    const byte = bytes[next] ?? 0
    if (byte < 0x80 || byte > 0xbf) return 0
  }
  return length
}

/**
 * The lowercase key and the value of a `key: value` line, its comment and
 * the blanks around each taken off: spaces and tabs alone, the only blanks
 * the RFC's grammar has, since any other, a no-break space among them, is
 * part of a pattern.
 */
const recordOf = (line: string): { readonly key: string; readonly value: string } | undefined => {
  const hash = line.indexOf("#")
  const content = hash === -1 ? line : line.slice(0, hash)
  const colon = content.indexOf(":")
  if (colon === -1) return undefined
  return { key: trimBlanks(content.slice(0, colon)).toLowerCase(), value: trimBlanks(content.slice(colon + 1)) }
}

const isBlank = (code: number): boolean => code === 0x20 || code === 0x09

/** The text without the spaces and tabs at its ends, each end read once, inward. */
const trimBlanks = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && isBlank(text.charCodeAt(start))) start++
  while (end > start && isBlank(text.charCodeAt(end - 1))) end--
  return text.slice(start, end)
}

/** Whether the value is a crawler's name as the RFC's grammar writes one: letters, underscores and hyphens. */
const isProductToken = (value: string): boolean => {
  if (value === "") return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    if (!letter && code !== 0x5f && code !== 0x2d) return false
  }
  return true
}

/** The longest pattern first, and at equal length `Allow` first. */
const bySpecificity = (a: Rule, b: Rule): number => b.length - a.length || Number(b.allow) - Number(a.allow)
