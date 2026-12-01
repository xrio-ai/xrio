// SPDX-License-Identifier: AGPL-3.0-only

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
interface Rule {
  readonly allow: boolean
  /** The pattern's length in the form it is compared in, by which the longest match is found. */
  readonly length: number
  /** The runs of text between the pattern's `*`s, each in the form it is compared in. */
  readonly literals: ReadonlyArray<string>
  /** Whether the pattern ends in `$`, and so matches only to the path's end. */
  readonly anchored: boolean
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
      if (value !== "" && !isPathPattern(value)) continue
      inStart = false
      // An empty pattern matches nothing: `Disallow:` alone allows every path.
      if (!obeyed || value === "") continue
      const allow = key === "allow"
      rules.set(`${allow} ${value}`, ruleOf(allow, value))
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
  const path = canonical(`${url.pathname || "/"}${queryOf(url)}`)
  if (path === "/robots.txt") return true
  for (const rule of robots.rules) {
    if (matches(rule, path)) return rule.allow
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

/**
 * Whether a rule's value is a path pattern the RFC's grammar reads: it
 * starts with `/`, or with `*` as the RFC's examples write, and holds no
 * blank, a tab or a space. `readableLines` has left out every line with a
 * control character other than the tab, so a blank is the one character
 * left that the grammar's `UTF8-char-noctl` excludes; it allows DEL and the
 * C1 controls.
 */
const isPathPattern = (value: string): boolean =>
  (value.startsWith("/") || value.startsWith("*")) && !value.includes(" ") && !value.includes("\t")

/**
 * A rule read from its value: each run of text between its `*`s, and before
 * a final `$`, made canonical, so that `*` and an ending `$` keep their
 * meaning and a `$` anywhere else is the character itself.
 */
const ruleOf = (allow: boolean, value: string): Rule => {
  const anchored = value.endsWith("$")
  const literals = (anchored ? value.slice(0, -1) : value).split("*").map(canonical)
  const length = literals.reduce((sum, literal) => sum + literal.length, literals.length - 1 + Number(anchored))
  return { allow, length, literals, anchored }
}

/**
 * The URL's query with its `?`, which an empty query keeps: `/page?` is
 * another URL than `/page`, though `URL.search` reads both as empty.
 */
const queryOf = (url: URL): string => {
  if (url.search !== "") return url.search
  // Neither a path nor a query holds a `#` unencoded, so the first one starts the fragment.
  const beforeFragment = url.href.split("#")[0] ?? ""
  return beforeFragment.endsWith("?") ? "?" : ""
}

/**
 * Whether a rule matches `path` from its start: each `*` any run of
 * characters, and a final `$` the path's end. Each run of text between the
 * `*`s is taken at its first place after the one before, which finds a
 * match whenever there is one: each run is searched for once, from where the
 * one before it ended, and never again, so no pattern a site writes makes
 * the matcher backtrack.
 */
const matches = ({ anchored, literals }: Rule, path: string): boolean => {
  const first = literals[0] ?? ""
  if (literals.length === 1) return anchored ? path === first : path.startsWith(first)
  if (!path.startsWith(first)) return false
  let at = first.length
  const last = literals.length - 1
  for (let index = 1; index < last; index++) {
    const literal = literals[index] ?? ""
    const found = path.indexOf(literal, at)
    if (found === -1) return false
    at = found + literal.length
  }
  const end = literals[last] ?? ""
  return anchored ? path.length - end.length >= at && path.endsWith(end) : path.includes(end, at)
}

/** The longest pattern first, and at equal length `Allow` first. */
const bySpecificity = (a: Rule, b: Rule): number => b.length - a.length || Number(b.allow) - Number(a.allow)

/**
 * Whether a path or a pattern compares the character percent-encoded,
 * whichever way it was written: controls, the space, non-ASCII and the
 * marks RFC 3986 allows nowhere in a URI unencoded, `"`, `<`, `>`, `\`, `^`,
 * `` ` ``, `{`, `|` and `}`, so that a pattern a site wrote plainly matches
 * the URL a browser sends, which may encode them; and
 * `*` and `$`, which a pattern writes encoded to mean the characters
 * themselves. Any other reserved character, as `'`, `:` or `/`, compares as
 * written, since RFC 3986 makes it another URI when it is encoded. A
 * pattern's text has no `*` and no final `$` left once they are read as
 * wildcards. A `%` that starts no escape is the character itself, which RFC
 * 3986 writes `%25`; kept bare, it could start an escape with what follows
 * once that is decoded, and so compare as a character it is not.
 */
const comparesEncoded = (character: string): boolean => {
  const code = character.charCodeAt(0)
  return code <= 0x20 || code >= 0x7f || "\"<>\\^`{|}*$%".includes(character)
}

/** Whether an octet is one RFC 3986 calls unreserved, which compares as itself when percent-encoded. */
const isUnreserved = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
  code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e

const isHexDigit = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66)

/**
 * Text in the form the RFC compares: the characters `comparesEncoded`
 * names percent-encoded as UTF-8, a `%` that starts no escape among them;
 * an encoded unreserved octet decoded; and every other encoding's hex in
 * uppercase. So every `%` of the result starts a whole escape of two
 * uppercase digits, made from one character or one escape of the text, never
 * by a `%` and an octet decoded after it, and the form of a form is itself.
 */
const canonical = (text: string): string => {
  // Its parts joined once, so that the form is one flat string: one built by
  // `+=` a character at a time is kept as a tree of them, which held 16 MB
  // for a 500 KiB pattern.
  const parts: Array<string> = []
  for (let index = 0; index < text.length; index++) {
    const character = text[index] ?? ""
    if (character === "%" && isHexDigit(text.charCodeAt(index + 1)) && isHexDigit(text.charCodeAt(index + 2))) {
      const hex = text.slice(index + 1, index + 3)
      const octet = Number.parseInt(hex, 16)
      parts.push(isUnreserved(octet) ? String.fromCharCode(octet) : `%${hex.toUpperCase()}`)
      index += 2
    } else if (comparesEncoded(character)) {
      const whole = String.fromCodePoint(text.codePointAt(index) ?? 0)
      for (const octet of utf8.encode(whole)) parts.push(`%${octet.toString(16).toUpperCase().padStart(2, "0")}`)
      index += whole.length - 1
    } else {
      parts.push(character)
    }
  }
  return parts.join("")
}

// Encodes a lone surrogate as U+FFFD, as a URL does.
const utf8 = new TextEncoder()
