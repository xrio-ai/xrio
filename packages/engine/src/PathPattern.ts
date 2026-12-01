// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A path pattern, as RFC 9309 writes one for robots.txt's `Allow` and
 * `Disallow`: matched against a URL's path and query from their start, `*`
 * standing for any run of characters and a final `$` for the end. A
 * discovery's include and exclude rules are written the same way, so that one
 * matcher, which never backtracks, reads both.
 */
export interface PathPattern {
  /** The pattern's length in the form it is compared in, by which the longest match is found. */
  readonly length: number
  /** The runs of text between the pattern's `*`s, each in the form it is compared in. */
  readonly literals: ReadonlyArray<string>
  /** Whether the pattern ends in `$`, and so matches only to the path's end. */
  readonly anchored: boolean
}

/**
 * Whether a value is a path pattern the RFC's grammar reads: it starts with
 * `/`, or with `*` as the RFC's examples write, and each of its characters
 * is the grammar's `UTF8-char-noctl`: no control character from U+0000 to
 * U+001F, no space and no `#`, which starts a comment; DEL and the C1
 * controls are allowed. A lone surrogate, which has no UTF-8, is refused
 * too. After its first character is checked for the start, the value is
 * read in one scan.
 */
export const isPathPattern = (value: string): boolean => {
  if (!(value.startsWith("/") || value.startsWith("*"))) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x23 || isLowSurrogate(code)) return false
    if (isHighSurrogate(code)) {
      if (!isLowSurrogate(value.charCodeAt(index + 1))) return false
      index++
    }
  }
  return true
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/**
 * A pattern read from its value: each run of text between its `*`s, and
 * before a final `$`, made canonical, so that `*` and an ending `$` keep their
 * meaning and a `$` anywhere else is the character itself.
 */
export const parse = (value: string): PathPattern => {
  const anchored = value.endsWith("$")
  const literals = (anchored ? value.slice(0, -1) : value).split("*").map((literal) =>
    canonical(literal, "excludedAndPatternMarks")
  )
  const length = literals.reduce((sum, literal) => sum + literal.length, literals.length - 1 + Number(anchored))
  return { length, literals, anchored }
}

/**
 * A URL's path and query in the form a pattern is compared with. A caller
 * that has cut the URL's `href` at its fragment already passes the cut as
 * `beforeFragment` (`hrefWithoutFragment`), so that it is not cut again.
 */
export const pathOf = (url: URL, beforeFragment?: string): string =>
  canonical(`${url.pathname || "/"}${queryOf(url, beforeFragment)}`, "excludedAndPatternMarks")

/**
 * The URL's query with its `?`, which an empty query keeps: `/page?` is
 * another URL than `/page`, though `URL.search` reads both as empty.
 */
const queryOf = (url: URL, beforeFragment: string | undefined): string => {
  if (url.search !== "") return url.search
  return (beforeFragment ?? hrefWithoutFragment(url)).endsWith("?") ? "?" : ""
}

/**
 * A parsed URL's `href` up to its fragment, without the `#` that starts it.
 * Nothing before the fragment holds a `#` unencoded: the parser writes user
 * info, a path and a query with each `#` encoded, and a scheme, a host or a
 * port cannot hold one. So the first one starts the fragment.
 */
export const hrefWithoutFragment = ({ href }: URL): string => href.split("#", 1)[0] ?? ""

/**
 * Whether a pattern matches `path`, given as `pathOf` gives one, from its
 * start: each `*` any run of characters, and a final `$` the path's end.
 * Each run of text between the `*`s is taken at its first place after the
 * one before, which finds a match whenever there is one: each run is
 * searched for once, from where the one before it ended, and never again, so
 * no pattern makes the matcher backtrack.
 */
export const matches = ({ anchored, literals }: PathPattern, path: string): boolean => {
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

/**
 * Whether RFC 3986 allows the character nowhere in a URI unencoded: controls,
 * the space, non-ASCII and the marks `"`, `<`, `>`, `\`, `^`, `` ` ``, `{`,
 * `|` and `}`. A browser sends some of them encoded and some as written, so
 * a pattern written plainly compares them encoded, to match either.
 */
const isExcluded = (character: string): boolean => {
  const code = character.charCodeAt(0)
  return code <= 0x20 || code >= 0x7f || "\"<>\\^`{|}".includes(character)
}

/**
 * Whether the character is one of a pattern's marks: `*` and `$`, which a
 * pattern writes encoded to mean the characters themselves, and `%`, which
 * starts an escape. A pattern's text has no `*` and no final `$` left once
 * they are read as wildcards, and a `%` that starts no escape is the
 * character itself, which RFC 3986 writes `%25`.
 */
const isPatternMark = (character: string): boolean => character === "*" || character === "$" || character === "%"

/** Whether an octet is one RFC 3986 calls unreserved, which is the same URI percent-encoded or not. */
const isUnreserved = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
  code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e

/** Whether a character code is a hexadecimal digit, in either case. */
const isHexDigit = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66)

/**
 * Which characters a canonical form writes percent-encoded, the one way two
 * forms differ:
 *
 * - `excludedAndPatternMarks`: the form robots.txt and a discovery's rules
 *   compare in. The characters RFC 3986 allows nowhere unencoded
 *   (`isExcluded`), and a pattern's marks, `*`, `$` and a `%` that starts no
 *   escape, are written encoded. So every `%` of the form starts a whole
 *   escape of two uppercase digits, of no unreserved octet, made from one
 *   character or one escape of the text.
 * - `none`: the form a discovery's key writes a URL's path and query in.
 *   No character is encoded that the text did not encode, but for the hex
 *   digit a `%` that starts no escape needs encoded (`canonical`), so that
 *   two targets a server may route apart, as `|` and `%7C`, `*` and `%2A`,
 *   or a bare `%` and `%25`, stay two.
 */
export type EncodedCharacters = "excludedAndPatternMarks" | "none"

/** Whether a form writes the character encoded, for each set. */
const encodedBy: Record<EncodedCharacters, (character: string) => boolean> = {
  excludedAndPatternMarks: (character) => isExcluded(character) || isPatternMark(character),
  none: () => false
}

/**
 * Where a form is after a `%` it kept bare: right after it, after it and
 * one hex digit written plain, or neither. In the second place, a hex digit
 * written plain would make an escape of that `%`.
 */
type AfterBarePercent = "none" | "percent" | "percentAndHexDigit"

/**
 * Text in its canonical form, in RFC 3986's normal form (section 6.2.2): an
 * encoded unreserved octet decoded, and every other escape's hex in
 * uppercase. Each character `encoded` names is percent-encoded as UTF-8;
 * any other character is kept as written, a reserved one, as `'`, `:` or
 * `/`, among them, since RFC 3986 makes it another URI when it is encoded.
 *
 * A `%` that starts no escape is kept as written unless `encoded` names it;
 * when it is kept, it would start an escape if two hex digits were written
 * after it, as decoding `%%41%42` would write `%AB`. So the second of two
 * hex digits right after it is written encoded, whether the text wrote it
 * plain or encoded: `%%41%42` and `%A%42` are both `%A%42`, and `%%41pple`
 * is `%Apple`.
 *
 * The form of a form is itself, and two texts have one form exactly when a
 * server that reads escapes as RFC 3986 does reads them as one, once the
 * characters `encoded` names are read as their escapes: each escape as its
 * octet, an unreserved one as the character, each other `%` as a mark of
 * its own, and every other character apart from its escape.
 */
export const canonical = (text: string, encoded: EncodedCharacters): string => {
  const encodes = encodedBy[encoded]
  // Its parts joined once, so that the form is one flat string: one built by
  // `+=` a character at a time is kept as a tree of them, which held 16 MB
  // for a 500 KiB pattern.
  const parts: Array<string> = []
  let after: AfterBarePercent = "none"
  // Writes a character that is no `%`, unencoded unless it would end an escape of a `%` kept bare.
  const writePlain = (character: string) => {
    const code = character.charCodeAt(0)
    if (after === "percentAndHexDigit" && isHexDigit(code)) {
      parts.push(`%${code.toString(16).toUpperCase()}`)
      after = "none"
    } else {
      parts.push(character)
      after = after === "percent" && isHexDigit(code) ? "percentAndHexDigit" : "none"
    }
  }
  for (let index = 0; index < text.length; index++) {
    const character = text[index] ?? ""
    if (character === "%" && isHexDigit(text.charCodeAt(index + 1)) && isHexDigit(text.charCodeAt(index + 2))) {
      const hex = text.slice(index + 1, index + 3)
      const octet = Number.parseInt(hex, 16)
      if (isUnreserved(octet)) {
        writePlain(String.fromCharCode(octet))
      } else {
        parts.push(`%${hex.toUpperCase()}`)
        after = "none"
      }
      index += 2
    } else if (encodes(character)) {
      const whole = String.fromCodePoint(text.codePointAt(index) ?? 0)
      for (const octet of utf8.encode(whole)) parts.push(`%${octet.toString(16).toUpperCase().padStart(2, "0")}`)
      after = "none"
      index += whole.length - 1
    } else if (character === "%") {
      parts.push(character)
      after = "percent"
    } else {
      writePlain(character)
    }
  }
  return parts.join("")
}

// Encodes a lone surrogate as U+FFFD, as a URL does.
const utf8 = new TextEncoder()
