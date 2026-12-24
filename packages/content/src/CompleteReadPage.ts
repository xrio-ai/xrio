// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How the Engine's score that decides whether `auto` may return a complete
 * read early reads a page's HTML and text, for the inputs Content computes of
 * it (`CompleteReadText`): a linear tokenizer that counts what the score's
 * inputs need of the markup, and the text rules those inputs are defined by.
 *
 * The score's trees split on the last unit of a count, so each rule here is
 * held to the definition the score was fitted on, not to the HTML standard's
 * parsing, and not to JavaScript's own text functions where they differ from
 * it:
 *
 * - a length is in code points, never in UTF-16 code units;
 * - white space is `space` below, wider than JavaScript's `\s` and `trim`;
 * - a word character is a letter, a digit or `_`;
 * - a match without regard to case also takes the dotless ı and the dotted İ
 *   for i, the Kelvin sign for k and the long ſ for s (`caseless`);
 * - character references are decoded as `unescape` says.
 *
 * The tokenizer reads a tag as `<`, its name, and anything up to the first
 * `>` outside quotes. It takes no `/>` as closing an element, as the HTML
 * standard takes none on an element that is not void. An end tag closes the
 * nearest open element of its name among the last 399 open, and the elements
 * it closes with it. A `script`, `style`, `textarea`, `title`, `xmp`,
 * `noembed`, `noframes` or `iframe` element's content runs to its end tag,
 * read as text.
 */
import { decodeHTML } from "entities"

/**
 * White space, as a regular expression's class without its brackets:
 * Unicode's White_Space characters with the four information separators
 * U+001C to U+001F. Unlike JavaScript's `\s`, U+0085 is one and U+FEFF is
 * not.
 */
export const space = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000"

/** Whether the UTF-16 code unit `code` is white space, as `space` has it. */
const isSpace = (code: number): boolean =>
  (code >= 0x09 && code <= 0x0d) || (code >= 0x1c && code <= 0x20) || code === 0x85 || code === 0xa0 ||
  code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 ||
  code === 0x202f || code === 0x205f || code === 0x3000

/** `text` without the white space at its start. */
export const trimStart = (text: string): string => {
  let start = 0
  while (start < text.length && isSpace(text.charCodeAt(start))) start++
  return text.slice(start)
}

/** `text` without the white space at its start and its end. */
export const trim = (text: string): string => {
  let end = text.length
  while (end > 0 && isSpace(text.charCodeAt(end - 1))) end--
  let start = 0
  while (start < end && isSpace(text.charCodeAt(start))) start++
  return text.slice(start, end)
}

/** How many words `text` holds, a word being a run of what is not white space. */
export const wordCountOf = (text: string): number => {
  let count = 0
  let inWord = false
  for (let index = 0; index < text.length; index++) {
    const spaced = isSpace(text.charCodeAt(index))
    if (!spaced && !inWord) count++
    inWord = !spaced
  }
  return count
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/** The length of `text` in code points, a lone surrogate one of them. */
export const lengthOf = (text: string): number => {
  let length = text.length
  for (let index = 0; index + 1 < text.length; index++) {
    if (isHighSurrogate(text.charCodeAt(index)) && isLowSurrogate(text.charCodeAt(index + 1))) {
      length--
      index++
    }
  }
  return length
}

/** The first `count` code points of `text`, or all of it when it has no more. */
export const prefixOf = (text: string, count: number): string => {
  if (text.length <= count) return text
  let index = 0
  for (let taken = 0; taken < count && index < text.length; taken++) {
    index += isHighSurrogate(text.charCodeAt(index)) && isLowSurrogate(text.charCodeAt(index + 1)) ? 2 : 1
  }
  return text.slice(0, index)
}

/**
 * The length of well-formed `text` in UTF-8 bytes and in code points, in
 * one pass, so that the second count costs a long text no second scan.
 */
export const lengthsOf = (text: string): { readonly utf8: number; readonly codePoints: number } => {
  let utf8 = 0
  let pairs = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x80) utf8 += 1
    else if (code < 0x800) utf8 += 2
    else if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
      utf8 += 4
      pairs++
      index++
    } else utf8 += 3
  }
  return { utf8, codePoints: text.length - pairs }
}

// A line break written as `\r\n` or a lone `\r`.
const carriageReturn = /\r\n?/g

/**
 * Text as the score's inputs read it: well formed, a lone surrogate a
 * replacement character, as UTF-8 writes it, and each line break a line
 * feed, `\r\n` and a lone `\r` alike.
 */
export const textAsRead = (text: string): string => text.toWellFormed().replace(carriageReturn, "\n")

// UTF-8 with a replacement character for each malformed sequence, and a byte
// order mark kept as the character it is.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true })

/** Bytes as the score's inputs read them: as UTF-8, then as `textAsRead` reads text. */
export const bytesAsRead = (bytes: Uint8Array): string => utf8.decode(bytes).replace(carriageReturn, "\n")

// The letters a match without regard to case also takes for i, k and s,
// beside their two cases: those Unicode's case mappings lead to them.
const alsoFor: Readonly<Record<string, string>> = { i: "\u0130\u0131", k: "\u212a", s: "\u017f" }

/**
 * A regular expression's source that matches `literal` without regard to
 * case, each ASCII letter as both its cases and, for i, k and s, the letters
 * Unicode's case mappings lead to them (`alsoFor`). Every other character
 * matches itself.
 */
export const caseless = (literal: string): string =>
  Array.from(literal.toLowerCase(), (character) =>
    character >= "a" && character <= "z"
      ? `[${character}${character.toUpperCase()}${alsoFor[character] ?? ""}]`
      : character.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")).join("")

// A character reference: decimal, hexadecimal, or named, a name being up to
// 32 code points of what can follow `&` in one, with an optional `;`.
const reference = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu

// The characters the HTML standard reads a reference to 0x80 to 0x9F as,
// those of windows-1252; the five it leaves undefined stand for themselves.
const windows1252: ReadonlyMap<number, number> = new Map([
  [0x80, 0x20ac],
  [0x82, 0x201a],
  [0x83, 0x0192],
  [0x84, 0x201e],
  [0x85, 0x2026],
  [0x86, 0x2020],
  [0x87, 0x2021],
  [0x88, 0x02c6],
  [0x89, 0x2030],
  [0x8a, 0x0160],
  [0x8b, 0x2039],
  [0x8c, 0x0152],
  [0x8e, 0x017d],
  [0x91, 0x2018],
  [0x92, 0x2019],
  [0x93, 0x201c],
  [0x94, 0x201d],
  [0x95, 0x2022],
  [0x96, 0x2013],
  [0x97, 0x2014],
  [0x98, 0x02dc],
  [0x99, 0x2122],
  [0x9a, 0x0161],
  [0x9b, 0x203a],
  [0x9c, 0x0153],
  [0x9e, 0x017e],
  [0x9f, 0x0178]
])

/**
 * The text a numeric reference to `point` stands for: a replacement
 * character for 0, a surrogate, or a number past Unicode's last code point;
 * windows-1252's character for 0x80 to 0x9F; nothing for another control
 * character but white space, or a noncharacter; otherwise the code point.
 */
const referencedText = (point: number): string => {
  if (point === 0) return "\ufffd"
  if (point === 0x0d) return "\r"
  if (point >= 0x80 && point <= 0x9f) return String.fromCodePoint(windows1252.get(point) ?? point)
  if ((point >= 0xd800 && point <= 0xdfff) || point > 0x10ffff) return "\ufffd"
  const control = (point >= 0x01 && point <= 0x08) || point === 0x0b || (point >= 0x0e && point <= 0x1f) ||
    point === 0x7f
  const noncharacter = (point >= 0xfdd0 && point <= 0xfdef) || (point & 0xfffe) === 0xfffe
  return control || noncharacter ? "" : String.fromCodePoint(point)
}

// The longest decimal reference the inputs read: one with more digits ends
// the page's tokens where it stands, as no page holds one but by mistake.
const mostDecimalDigits = 4_300

/**
 * `text` with each character reference decoded: a named one by the HTML
 * standard's table, whole or, without its `;`, as the longest name it starts
 * with that the standard allows without one; a numeric one as
 * `referencedText` says. Nothing when it holds a decimal reference longer
 * than `mostDecimalDigits`.
 */
const unescape = (text: string): string | undefined => {
  if (!text.includes("&")) return text
  let refused = false
  const decoded = text.replace(reference, (whole: string, body: string) => {
    if (!body.startsWith("#")) return decodeHTML(whole)
    const hexadecimal = body[1] === "x" || body[1] === "X"
    const digits = body.slice(hexadecimal ? 2 : 1).replace(/;$/, "")
    if (!hexadecimal && digits.length > mostDecimalDigits) refused = true
    return referencedText(Number.parseInt(digits, hexadecimal ? 16 : 10))
  })
  return refused ? undefined : decoded
}

/** `value` without the quotes, `"` and `'`, at its start and its end. */
const withoutQuotes = (value: string): string => {
  let end = value.length
  while (end > 0 && (value[end - 1] === "\"" || value[end - 1] === "'")) end--
  let start = 0
  while (start < end && (value[start] === "\"" || value[start] === "'")) start++
  return value.slice(start, end)
}

const containers = new Set([
  "div",
  "section",
  "main",
  "article",
  "ul",
  "ol",
  "tbody",
  "table",
  "aside",
  "span",
  "p",
  "li"
])
// Elements whose text no reader is shown.
const textless = new Set(["script", "style", "noscript", "template", "svg", "head", "title"])
const voidElements = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr"
])
const rawText = ["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "iframe"] as const
// The end tag of each element whose content runs to it, without regard to case.
const rawTextEnds: ReadonlyMap<string, RegExp> = new Map(
  rawText.map((name) => [name, new RegExp(`</${caseless(name)}[${space}]*>`, "g")])
)
// The names a page's scripts keep its state under, for a framework to read.
const stateNames = [
  "__NEXT_DATA__",
  "self.__next_f",
  "__NUXT__",
  "__INITIAL_STATE__",
  "__PRELOADED_STATE__",
  "__APOLLO_STATE__",
  "__remixContext",
  "__INITIAL_DATA__",
  "ytInitialData",
  "__REDUX",
  "__sveltekit",
  "astro-island",
  "q:container",
  "__RELAY"
]
const anyOf = (words: ReadonlyArray<string>): RegExp => new RegExp(words.map(caseless).join("|"))
// A class or id that names a placeholder a page shows while it loads.
const loadingName = anyOf(["skeleton", "shimmer", "placeholder", "loading", "spinner", "loader", "lazy"])
const skeletonName = anyOf(["skeleton", "shimmer", "placeholder", "ghost", "loading", "spinner", "loader"])
// A class or id, as a word, of an element a framework renders the page into.
const rootName = /(?<![\p{L}\p{N}_])(?:root|app|__next|__nuxt|main|content)(?![\p{L}\p{N}_])/u
const attribute = new RegExp(`([^${space}=/>"']+)(?:[${space}]*=[${space}]*("[^"]*"|'[^']*'|[^${space}>]+))?`, "gu")
const nameCharacter = /[\p{L}\p{N}_:.-]/u

/**
 * How many code units the code point at `index` of `text` takes when it can
 * continue a tag's name, a letter, a digit, `_`, `:`, `.` or `-`, and 0 when
 * it cannot, or `text` ends there.
 */
const continuesName = (text: string, index: number): number => {
  if (index >= text.length) return 0
  const code = text.charCodeAt(index)
  if (code < 0x80) {
    const ascii = (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
      code === 0x5f || code === 0x3a || code === 0x2e || code === 0x2d
    return ascii ? 1 : 0
  }
  const point = text.codePointAt(index) ?? code
  return nameCharacter.test(String.fromCodePoint(point)) ? (point > 0xffff ? 2 : 1) : 0
}

const isAsciiLetter = (code: number): boolean => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)

/** A token of the markup: a tag, with its name and the text of its attributes, or anything else `<` starts. */
interface Token {
  readonly start: number
  readonly end: number
  readonly tag?: { readonly name: string; readonly closing: boolean; readonly attributes: string }
}

/**
 * Where a comment or a CDATA section whose content starts at `from` ends:
 * after its first `terminator`, or, when it has none, at the end of the
 * markup, before the line feed that ends it, if one does.
 */
const sectionEnd = (html: string, from: number, terminator: string): number => {
  const found = html.indexOf(terminator, from)
  if (found !== -1) return found + terminator.length
  return html.length - 1 >= from && html.endsWith("\n") ? html.length - 1 : html.length
}

/** The token at `start`, where `html` has a `<`, or none when `<` starts none there. */
const tokenAt = (html: string, start: number): Token | undefined => {
  if (html.startsWith("<!--", start)) return { start, end: sectionEnd(html, start + 4, "-->") }
  if (html.startsWith("<![CDATA[", start)) return { start, end: sectionEnd(html, start + 9, "]]>") }
  const next = html[start + 1]
  if (next === "!" || next === "?") {
    const close = html.indexOf(">", start + 2)
    return { start, end: close === -1 ? html.length : close + 1 }
  }
  const closing = next === "/"
  const nameStart = start + (closing ? 2 : 1)
  if (!isAsciiLetter(html.charCodeAt(nameStart))) return undefined
  let nameEnd = nameStart + 1
  for (let step = continuesName(html, nameEnd); step > 0; step = continuesName(html, nameEnd)) nameEnd += step
  // The attributes run to the first `>` outside quotes; a quote never closed
  // leaves the tag unended, and `<` starts no token there.
  for (let at = nameEnd; at < html.length;) {
    const character = html[at]
    if (character === ">") {
      const name = html.slice(nameStart, nameEnd).toLowerCase()
      return { start, end: at + 1, tag: { name, closing, attributes: html.slice(nameEnd, at) } }
    }
    if (character === "\"" || character === "'") {
      const close = html.indexOf(character, at + 1)
      if (close === -1) return undefined
      at = close + 1
    } else at++
  }
  return undefined
}

/** The first token of `html` at or after `from`, or none. */
const nextToken = (html: string, from: number): Token | undefined => {
  for (let start = html.indexOf("<", from); start !== -1; start = html.indexOf("<", start + 1)) {
    const token = tokenAt(html, start)
    if (token !== undefined) return token
  }
  return undefined
}

/** A tag's attributes, by lowercase name, the last of a repeated one kept; nothing when a value cannot be decoded. */
const attributesOf = (text: string): ReadonlyMap<string, string> | undefined => {
  const attributes = new Map<string, string>()
  for (const [, name = "", written] of text.matchAll(attribute)) {
    const value = written === undefined || written === "" ? "" : unescape(withoutQuotes(written))
    if (value === undefined) return undefined
    attributes.set(name.toLowerCase(), value)
  }
  return attributes
}

/**
 * What the score's inputs count of a page's HTML. A text's length is in code
 * points; the text counted is that a reader is shown, outside `script`,
 * `style`, `noscript`, `template`, `svg`, `head` and `title`.
 */
export interface Markup {
  /** Start tags. */
  readonly tags: number
  readonly divs: number
  /** The shown text's length, each text without its white space at either end. */
  readonly textLength: number
  /** The shown text's words, runs of what is not white space. */
  readonly textWords: number
  /** Containers (`div`, `section`, `main`, `li` and the like) closed with no element or text in them. */
  readonly empty: number
  /** Of them, those with a class or an id. */
  readonly emptyNamed: number
  /** Of them, those whose class or id names an element a framework renders the page into. */
  readonly emptyRoots: number
  /** Elements with `aria-busy="true"`. */
  readonly busy: number
  /** Elements whose class or id names a loading placeholder, `lazy` among the names. */
  readonly loadingNamed: number
  /** Elements whose class or id names a skeleton or another loading placeholder, `ghost` among the names. */
  readonly skeletons: number
  /** Elements with `loading="lazy"`. */
  readonly lazyLoading: number
  /** Elements with `data-src`, `data-lazy` or `data-srcset`. */
  readonly deferredSources: number
  readonly inlineScripts: number
  readonly inlineScriptLength: number
  readonly externalScripts: number
  readonly moduleScripts: number
  /** External scripts with `async` or `defer`. */
  readonly asyncScripts: number
  /** The length of inline JSON scripts, JSON-LD and a framework's `__NEXT_DATA__` among them. */
  readonly jsonScriptLength: number
  readonly linkedDataLength: number
  readonly styleLength: number
  /** The length of `noscript`'s text, each text without its white space at either end. */
  readonly noscriptLength: number
  readonly templates: number
  readonly links: number
  /** `h1` to `h4`. */
  readonly headings: number
  readonly images: number
  /** Images with no `src`, or an empty one. */
  readonly imagesWithoutSource: number
  /** Images whose `src` is a `data:` URL. */
  readonly imagesWithDataSource: number
  readonly iframes: number
  readonly forms: number
  readonly buttons: number
  readonly mains: number
  readonly articles: number
  /** `ul` and `ol` elements. */
  readonly lists: number
  /** Of them, those closed with no `li` directly counted in them. */
  readonly emptyLists: number
  /** Inline JSON scripts but JSON-LD, each whole. */
  readonly jsonTexts: ReadonlyArray<string>
  /** Inline scripts that name a framework's state (`stateNames`) or a `window.__` global, each whole. */
  readonly stateTexts: ReadonlyArray<string>
  /** Inline JSON-LD scripts, each whole. */
  readonly linkedDataTexts: ReadonlyArray<string>
}

interface OpenElement {
  readonly name: string
  // Whether an element or text has been seen in it.
  filled: boolean
  // Its class and id, apart by a space, white space at either end trimmed.
  readonly names: string
}

/**
 * The counts of `html`, read in one pass. A tag whose attributes hold a
 * value that cannot be decoded (`unescape`) ends the pass there, the counts
 * so far kept.
 */
export const readMarkup = (html: string): Markup => {
  const counts = {
    tags: 0,
    divs: 0,
    textLength: 0,
    textWords: 0,
    empty: 0,
    emptyNamed: 0,
    emptyRoots: 0,
    busy: 0,
    loadingNamed: 0,
    skeletons: 0,
    lazyLoading: 0,
    deferredSources: 0,
    inlineScripts: 0,
    inlineScriptLength: 0,
    externalScripts: 0,
    moduleScripts: 0,
    asyncScripts: 0,
    jsonScriptLength: 0,
    linkedDataLength: 0,
    styleLength: 0,
    noscriptLength: 0,
    templates: 0,
    links: 0,
    headings: 0,
    images: 0,
    imagesWithoutSource: 0,
    imagesWithDataSource: 0,
    iframes: 0,
    forms: 0,
    buttons: 0,
    mains: 0,
    articles: 0,
    lists: 0,
    emptyLists: 0
  }
  const jsonTexts: Array<string> = []
  const stateTexts: Array<string> = []
  const linkedDataTexts: Array<string> = []
  const open: Array<OpenElement> = []
  // The `li` counted in each `ul` or `ol` still open, innermost last.
  const listItems: Array<number> = []
  let styles = 0
  let textlessDepth = 0
  let noscriptDepth = 0
  let script: { readonly type: string; readonly id: string; readonly external: boolean; text: string } | undefined

  const startTag = (name: string, attributes: ReadonlyMap<string, string>) => {
    const className = attributes.get("class") ?? ""
    const id = attributes.get("id") ?? ""
    const names = `${className} ${id}`
    if (name === "img") {
      const source = attributes.get("src") ?? ""
      if (source === "") counts.imagesWithoutSource++
      else if (source.startsWith("data:")) counts.imagesWithDataSource++
    }
    if (skeletonName.test(names)) counts.skeletons++
    if (name === "ul" || name === "ol") {
      listItems.push(0)
      counts.lists++
    } else if (name === "li" && listItems.length > 0) listItems[listItems.length - 1]!++
    counts.tags++
    if (name === "div") counts.divs++
    if (name === "style") styles++
    const parent = open.at(-1)
    if (parent !== undefined) parent.filled = true
    if (attributes.get("aria-busy") === "true") counts.busy++
    if (loadingName.test(names)) counts.loadingNamed++
    if (attributes.get("loading") === "lazy") counts.lazyLoading++
    if (attributes.has("data-src") || attributes.has("data-lazy") || attributes.has("data-srcset")) {
      counts.deferredSources++
    }
    if (name === "a") counts.links++
    else if (name === "h1" || name === "h2" || name === "h3" || name === "h4") counts.headings++
    else if (name === "img") counts.images++
    else if (name === "iframe") counts.iframes++
    else if (name === "form") counts.forms++
    else if (name === "button") counts.buttons++
    else if (name === "main") counts.mains++
    else if (name === "article") counts.articles++
    else if (name === "template") counts.templates++
    if (name === "script") {
      const type = (attributes.get("type") ?? "").toLowerCase()
      const external = attributes.has("src")
      if (external) {
        counts.externalScripts++
        if (attributes.has("async") || attributes.has("defer")) counts.asyncScripts++
      }
      if (type === "module") counts.moduleScripts++
      script = { type, id, external, text: "" }
    }
    if (name === "noscript") noscriptDepth++
    if (textless.has(name)) textlessDepth++
    if (!voidElements.has(name)) open.push({ name, filled: false, names: trim(names) })
  }

  const endScript = (
    ended: { readonly type: string; readonly id: string; readonly external: boolean; text: string }
  ) => {
    if (ended.external) return
    const { type, text } = ended
    if (type === "application/json" || type === "application/ld+json" || ended.id === "__NEXT_DATA__") {
      counts.jsonScriptLength += lengthOf(text)
      if (type === "application/ld+json") {
        counts.linkedDataLength += lengthOf(text)
        linkedDataTexts.push(text)
      } else jsonTexts.push(text)
    } else if (type === "" || type === "text/javascript" || type === "module" || type === "application/javascript") {
      counts.inlineScripts++
      counts.inlineScriptLength += lengthOf(text)
      if (stateNames.some((state) => text.includes(state)) || text.includes("window.__")) stateTexts.push(text)
    }
  }

  const endTag = (name: string) => {
    if ((name === "ul" || name === "ol") && listItems.length > 0 && listItems.pop() === 0) counts.emptyLists++
    if (name === "script" && script !== undefined) {
      endScript(script)
      script = undefined
    }
    if (textless.has(name) && textlessDepth > 0) textlessDepth--
    if (name === "noscript" && noscriptDepth > 0) noscriptDepth--
    const nearest = open.findLastIndex((element, index) => index > open.length - 400 && element.name === name)
    if (nearest === -1) return
    for (const element of open.slice(nearest)) {
      if (element.filled || !containers.has(element.name)) continue
      counts.empty++
      if (element.names !== "") counts.emptyNamed++
      if (rootName.test(element.names)) counts.emptyRoots++
    }
    open.length = nearest
  }

  const text = (read: string) => {
    if (script !== undefined) {
      script.text += read
      return
    }
    const trimmed = trim(read)
    const parent = open.at(-1)
    if (parent !== undefined && trimmed !== "") parent.filled = true
    if (styles > 0 && parent?.name === "style") {
      counts.styleLength += lengthOf(read)
      return
    }
    if (noscriptDepth > 0) {
      counts.noscriptLength += lengthOf(trimmed)
      return
    }
    if (textlessDepth > 0 || trimmed === "") return
    counts.textLength += lengthOf(trimmed)
    counts.textWords += wordCountOf(trimmed)
  }

  const markup = (): Markup => ({ ...counts, jsonTexts, stateTexts, linkedDataTexts })
  /** Reads `written` as text, its references decoded; false when one cannot be, which ends the pass. */
  const decodedText = (written: string): boolean => {
    const decoded = unescape(written)
    if (decoded === undefined) return false
    text(decoded)
    return true
  }

  for (let at = 0; at < html.length;) {
    const token = nextToken(html, at)
    if (token === undefined) {
      decodedText(html.slice(at))
      break
    }
    if (token.start > at && !decodedText(html.slice(at, token.start))) break
    at = token.end
    const tag = token.tag
    if (tag === undefined) continue
    if (tag.closing) {
      endTag(tag.name)
      continue
    }
    const attributes = attributesOf(tag.attributes)
    if (attributes === undefined) break
    startTag(tag.name, attributes)
    const end = rawTextEnds.get(tag.name)
    if (end === undefined) continue
    end.lastIndex = at
    const found = end.exec(html)
    const content = html.slice(at, found?.index ?? html.length)
    if (tag.name === "script" || tag.name === "style") text(content)
    else if (!decodedText(content)) break
    if (found === null) break
    endTag(tag.name)
    at = found.index + found[0].length
  }
  return markup()
}
