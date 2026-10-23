// SPDX-License-Identifier: AGPL-3.0-only
import { descendantsOf, isText } from "./Parsing.ts"

/**
 * What a page shows, measured for judging its Verdict. Each measure is general:
 * none recognizes a particular site or anti-bot vendor.
 */
export interface PageSignals {
  /** The words of text the whole page shows, in any language. */
  readonly words: number
  /**
   * Whether a visible element is named for a CAPTCHA: an id, class or name, or
   * a frame's address, containing "captcha". Hidden form fields do not count.
   */
  readonly captcha: boolean
  /**
   * After how many seconds a `<meta http-equiv="refresh">` reloads the page or
   * leaves it, when the page has one.
   */
  readonly refreshAfter: number | undefined
  /** Whether the page has a password field, as a sign-in form has. */
  readonly passwordField: boolean
}

// Words as the language of the text marks them: languages such as Chinese,
// Japanese and Thai put no spaces between words.
const segmenter = new Intl.Segmenter("und", { granularity: "word" })

const wordsIn = (root: Node): number => {
  let words = 0
  for (const node of descendantsOf(root)) {
    if (!isText(node)) continue
    for (const segment of segmenter.segment(node.data)) {
      if (segment.isWordLike === true) words += 1
    }
  }
  return words
}

const namesCaptcha = (document: Document): boolean =>
  [...document.querySelectorAll("[id], [class], [name], iframe[src]")].some((element) =>
    !(element.localName === "input" && element.getAttribute("type")?.toLowerCase() === "hidden") &&
    ["id", "class", "name", "src"].some((name) => /captcha/i.test(element.getAttribute(name) ?? ""))
  )

const asciiWhiteSpace = new Set(["\t", "\n", "\f", "\r", " "])

/**
 * The delay of a refresh, read as the HTML standard reads the content of
 * `<meta http-equiv="refresh">` and the `Refresh` header: whole seconds, then
 * any digits and points, which are ignored, then the end, `;`, `,` or white
 * space before a URL. Anything else means there is no refresh: undefined.
 */
export const refreshDelayOf = (content: string): number | undefined => {
  let position = 0
  while (asciiWhiteSpace.has(content.charAt(position))) position += 1
  const digits = /^\d*/.exec(content.slice(position))?.[0] ?? ""
  position += digits.length
  if (digits === "" && content.charAt(position) !== ".") return undefined
  position += /^[\d.]*/.exec(content.slice(position))?.[0].length ?? 0
  const next = content.charAt(position)
  if (next !== "" && next !== ";" && next !== "," && !asciiWhiteSpace.has(next)) return undefined
  return digits === "" ? 0 : Number(digits)
}

const refreshAfterOf = (document: Document): number | undefined => {
  for (const meta of document.querySelectorAll("meta[http-equiv][content]")) {
    if (meta.getAttribute("http-equiv")?.trim().toLowerCase() !== "refresh") continue
    const delay = refreshDelayOf(meta.getAttribute("content") ?? "")
    if (delay !== undefined) return delay
  }
  return undefined
}

/**
 * The signals of a parsed page from which scripts, styles, templates and
 * `<noscript>` are gone. Its URLs are as the page wrote them, so the page's
 * own address cannot name a CAPTCHA.
 */
export const signalsOf = (document: Document): PageSignals => ({
  // Not `document.body`: in linkedom it adds a `<body>` to a page of frames.
  words: wordsIn(document.querySelector("body") ?? document.documentElement),
  captcha: namesCaptcha(document),
  refreshAfter: refreshAfterOf(document),
  // An input's type is matched in any case, but with nothing around it: a
  // browser makes `type=" password "` a text field.
  passwordField: [...document.querySelectorAll("input[type]")].some((input) =>
    input.getAttribute("type")?.toLowerCase() === "password"
  )
})
