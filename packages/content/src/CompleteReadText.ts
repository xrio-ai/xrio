// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The inputs of the Engine's score that decides whether `auto` may return a
 * complete read early that are read from a page's text: from its document's
 * served markup, from the HTML of each read of its DOM, and from each read's
 * Markdown and its 5-word runs, by the names the score's trees read them by.
 * The Engine computes the rest, from the page's requests and the document's
 * headers, and puts the two together.
 *
 * They are computed here, where a page is read, so that a Content worker
 * computes them of a large page beside its render, and the Engine's thread,
 * which every Fetch shares, is given numbers alone (`Content.readDocumentInputs`,
 * `Content.readMarkInputs`). Each is computed exactly as the score was
 * fitted on it, to the last unit, by the text rules of `CompleteReadPage`.
 */
import { Option, Schema } from "effect"
import { Transferable } from "effect/workers"
import {
  bytesAsRead,
  caseless,
  lengthOf,
  lengthsOf,
  type Markup,
  prefixOf,
  readMarkup,
  space,
  textAsRead,
  trim,
  trimStart
} from "./CompleteReadPage.ts"
import { comparableWordsOf } from "./Words.ts"

/** The score's inputs, by name; one that could not be computed is absent. */
export type Inputs = Record<string, number>

/**
 * A read's runs: each run of 5 words one after another in its Markdown,
 * read as the completeness check compares texts (`comparableWordsOf`), the
 * words apart by one space.
 */
export type Runs = ReadonlySet<string>

const runsOf = (markdown: string): Runs => {
  const words = comparableWordsOf(markdown)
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
 * A document's body as the Engine read it: the bytes the server sent, or the
 * text the browser decoded them to, as the driver streams a document's body.
 * The bytes go to a worker with their own memory, which they take with them.
 */
export const DocumentBody = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Served"), bytes: Transferable.Uint8Array }),
  Schema.Struct({ _tag: Schema.Literal("Decoded"), text: Schema.String })
])
export type DocumentBody =
  | { readonly _tag: "Served"; readonly bytes: Uint8Array }
  | { readonly _tag: "Decoded"; readonly text: string }

/** Inputs as they cross from a worker: numbers by name. */
const InputValues = Schema.Record(Schema.String, Schema.Number)

/**
 * The inputs at the main document's body end read from its text
 * (`documentTextInputs`), with what the Engine keeps of its context: the
 * length of its markup, as a DOM read's inputs set themselves against it, how
 * many runs its read has, and how many characters its markup has as read, in
 * code points, as a second look's HTML read sets itself against it
 * (`lookInputsRead`).
 */
export const DocumentInputsRead = Schema.Struct({
  inputs: InputValues,
  length: Schema.Number,
  runs: Schema.Number,
  characters: Schema.Number
})
export type DocumentInputsRead = typeof DocumentInputsRead.Type

/**
 * A DOM read whose inputs are to be read from its text (`markInputsRead`):
 * the DOM's HTML and its read's Markdown; the Markdown of the read before it,
 * none for the document's; and the document's read's Markdown and its
 * markup's length.
 */
export const MarkInputsAsked = Schema.Struct({
  html: Schema.String,
  markdown: Schema.String,
  previous: Schema.optionalKey(Schema.String),
  document: Schema.Struct({ markdown: Schema.String, length: Schema.Number })
})
export type MarkInputsAsked = typeof MarkInputsAsked.Type

/** The inputs at a DOM read read from its text (`markTextInputs`), and how many runs its read has. */
export const MarkInputsRead = Schema.Struct({ inputs: InputValues, runs: Schema.Number })
export type MarkInputsRead = typeof MarkInputsRead.Type

/**
 * A second look's read of a page's HTML, whose inputs are to be read from its
 * text (`lookInputsRead`): the HTML, and its read's Markdown, read as `http`
 * Mode reads a document, with the shown text its main content left out.
 */
export const LookInputsAsked = Schema.Struct({ html: Schema.String, markdown: Schema.String })
export type LookInputsAsked = typeof LookInputsAsked.Type

/**
 * What a second look reads of its HTML read's text (`lookInputsRead`): how
 * many runs its read has, and how many characters its HTML has as read, in
 * code points.
 */
export const LookInputsRead = Schema.Struct({ runs: Schema.Number, characters: Schema.Number })
export type LookInputsRead = typeof LookInputsRead.Type

/** The moments a DOM read's inputs are read at. */
export const Mark = Schema.Literals(["1000", "2000"])
export type Mark = typeof Mark.Type

/** What a DOM read's inputs set against the document's: the document's markup's length, its read's runs, its main content's. */
export interface DocumentContext {
  /** The document's length in UTF-8 bytes, as its inputs read it. */
  readonly length: number
  readonly runs: Runs
  readonly main: string
  readonly mainRuns: Runs
  readonly heading: number | undefined
}

/**
 * What the inputs read of a read's Markdown, `given`: the Markdown as read,
 * its runs, its main content and the main content's runs.
 */
const markdownOf = (given: string) => {
  const markdown = textAsRead(given)
  const main = mainOf(markdown)
  return { markdown, runs: runsOf(markdown), main, mainRuns: runsOf(main) }
}

/**
 * The context of a document whose markup is `length` UTF-8 bytes long, as
 * its inputs read it, and whose read's Markdown is `markdown`, as a DOM
 * read's inputs set themselves against it (`markTextInputs`): the same
 * `documentTextInputs` gives.
 */
export const documentContextOf = (markdown: string, length: number): DocumentContext => {
  const { main, mainRuns, runs } = markdownOf(markdown)
  return { length, runs, main, mainRuns, heading: headingOf(main) }
}

/**
 * The inputs at the main document's body end that are read from its text:
 * from its body, `body`, and its read's Markdown with the left-out text,
 * `markdown`; what a DOM read's inputs set against the document's
 * (`markTextInputs`); and its markup's characters as read, in code points,
 * which a second look's HTML read sets against it (`lookInputsRead`).
 */
export const documentTextInputs = (
  body: DocumentBody,
  given: string
): { readonly inputs: Inputs; readonly context: DocumentContext; readonly characters: number } => {
  const served = body._tag === "Served" ? body.bytes : utf8.encode(body.text)
  const html = bytesAsRead(served)
  const markup = readMarkup(html)
  const { codePoints: characters, utf8: htmlLength } = lengthsOf(html)
  const { main, mainRuns, markdown, runs } = markdownOf(given)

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
  const lines = main.split("\n")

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
    s_d_chars: lengthOf(markdown),
    s_d_main_chars: lengthOf(main),
    s_d_other_chars: lengthOf(markdown) - lengthOf(main),
    s_d_headings: lines.filter((line) => line.startsWith("#")).length,
    s_d_list_items: lines.filter((line) => startsWithAny(trimStart(line), ["- ", "* ", "1. "])).length,
    s_d_links: occurrencesOf(main, "]("),
    s_d_words: comparableWordsOf(markdown).length,
    s_d_runs: runs.size,
    s_d_over_text: per(lengthOf(markdown), markup.textLength),
    ...prefixed("t_doc", structureOf(markdown)),
    ...prefixed("p_doc", placeholdersOf(markup))
  }
  return {
    inputs,
    context: { length: htmlLength, runs, main, mainRuns, heading: headingOf(main) },
    characters
  }
}

/**
 * A DOM read, as `markTextInputs` reads it: the DOM's HTML; its read's
 * Markdown with the left-out text; the runs of the read before it, the
 * document's or the last DOM read's; and the document's context.
 */
export interface MarkText {
  readonly html: string
  readonly markdown: string
  readonly previousRuns: Runs
  readonly document: DocumentContext
}

/**
 * The inputs at the DOM read about `mark` ms after the body end that are
 * read from its text, and its read's runs, which the next DOM read sets
 * itself against.
 */
export const markTextInputs = (
  mark: Mark,
  read: MarkText
): { readonly inputs: Inputs; readonly runs: Runs } => {
  const { document, previousRuns } = read
  const html = textAsRead(read.html)
  const { main, mainRuns, markdown, runs } = markdownOf(read.markdown)
  const inDocument = countIn(document.runs, runs)
  const mainInDocumentMain = countIn(document.mainRuns, mainRuns)
  const m = `m${mark}`
  const inputs: Inputs = {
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
    [`k${mark}_doc_main_in_main`]: per(mainInDocumentMain, document.mainRuns.size),
    [`k${mark}_main_in_doc_main`]: per(mainInDocumentMain, mainRuns.size),
    [`k${mark}_doc_main_in_all`]: per(countIn(document.mainRuns, runs), document.mainRuns.size),
    [`k${mark}_same_heading`]: Number(document.heading !== undefined && document.heading === headingOf(main)),
    [`k${mark}_main_ratio`]: per(lengthOf(main), lengthOf(document.main)),
    // The model at 2,000 ms reads no empty root, and neither reads a DOM read's table rows.
    ...prefixed(`p${mark}`, placeholdersOf(readMarkup(html)), mark === "2000" ? ["empty_root"] : []),
    ...prefixed(`t${mark}`, structureOf(markdown), ["table_rows"])
  }
  return { inputs, runs }
}

/**
 * `documentTextInputs` of `body` and `markdown`, as numbers alone, as a
 * worker gives them: the context a DOM read sets itself against is made
 * again of the document's Markdown (`markInputsRead`).
 */
export const documentInputsRead = (body: DocumentBody, markdown: string): DocumentInputsRead => {
  const { characters, context, inputs } = documentTextInputs(body, markdown)
  return { inputs, length: context.length, runs: context.runs.size, characters }
}

/**
 * What a second look reads of its HTML read's text, `asked`: the runs of
 * its read's Markdown, as a document's read's are counted
 * (`documentInputsRead`), and its HTML's code points as read, as a
 * document's markup's are, so that the two set against each other alike.
 */
export const lookInputsRead = (asked: LookInputsAsked): LookInputsRead => ({
  runs: runsOf(textAsRead(asked.markdown)).size,
  characters: lengthOf(textAsRead(asked.html))
})

/**
 * The Markdown of a browser's read of a page and of an early read of the same
 * page, its served document read as `http` Mode reads a body, to set against
 * each other (`coverageRead`).
 */
export const CoverageAsked = Schema.Struct({ browser: Schema.String, early: Schema.String })
export type CoverageAsked = typeof CoverageAsked.Type

/**
 * How much of a browser's read an early read holds: the share of the
 * browser's read's runs that are runs of the early read too, from 0 to 1,
 * none when the browser's read has no runs.
 */
export const CoverageRead = Schema.Struct({ coverage: Schema.optionalKey(Schema.Number) })
export type CoverageRead = typeof CoverageRead.Type

/**
 * How much of the browser's read `asked` gives its early read holds, each
 * read's runs counted as a document's read's are (`documentInputsRead`), so
 * that it is the share the early answers' score was measured against.
 */
export const coverageRead = (asked: CoverageAsked): CoverageRead => {
  const browser = runsOf(textAsRead(asked.browser))
  if (browser.size === 0) return {}
  return { coverage: countIn(browser, runsOf(textAsRead(asked.early))) / browser.size }
}

/**
 * `markTextInputs` of the DOM read `asked`, as numbers alone, as a worker
 * gives them: its document's context made again of the document's Markdown
 * and markup's length, as `documentTextInputs` made it, and the runs of the
 * read before it of that read's Markdown, as it made them.
 */
export const markInputsRead = (mark: Mark, asked: MarkInputsAsked): MarkInputsRead => {
  const document = documentContextOf(asked.document.markdown, asked.document.length)
  const previousRuns = asked.previous === undefined ? document.runs : markdownOf(asked.previous).runs
  const { inputs, runs } = markTextInputs(mark, { html: asked.html, markdown: asked.markdown, previousRuns, document })
  return { inputs, runs: runs.size }
}
