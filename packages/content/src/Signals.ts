// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import { notContentNames } from "./Cleaning.ts"
import { descendantsOf, isElement, isText } from "./Parsing.ts"

/**
 * What a page shows, measured for judging its Verdict. Each measure is general:
 * none recognizes a particular site or anti-bot vendor.
 */
export const PageSignals = Schema.Struct({
  /** The words of text the whole page shows, in any language. */
  words: Schema.Int,
  /**
   * Whether an element is named for a CAPTCHA, as `captchaSelector` names
   * one: an id, class or name, or the address of a frame or of an element
   * with one of those, containing "captcha". Hidden form fields do not
   * count. Read from the HTML alone, so an element nobody sees counts too.
   */
  captcha: Schema.Boolean,
  /**
   * After how many seconds a `<meta http-equiv="refresh">` reloads the page or
   * leaves it, when the page has one: `Infinity` for a delay of more digits
   * than a number holds, which never comes.
   */
  refreshAfter: Schema.UndefinedOr(Schema.Number),
  /** Whether the page has a password field, as a sign-in form has. */
  passwordField: Schema.Boolean,
  /**
   * How many links the page shows: `<a>` and `<area>` elements with an
   * `href`. A site's own page leads on to the rest of the site; a page served
   * in its place rarely leads anywhere.
   */
  links: Schema.Int,
  /**
   * Whether the page's title or text says it is checking its visitor: that
   * it verifies the visitor is a person, or checks the browser.
   */
  namesACheck: Schema.Boolean,
  /**
   * Whether the page's title or text says its visitor's access was refused:
   * denied, blocked, restricted or forbidden, or held back for unusual or
   * automated traffic.
   */
  namesARefusal: Schema.Boolean
})
export type PageSignals = typeof PageSignals.Type

// Words as the language of the text marks them: languages such as Chinese,
// Japanese and Thai put no spaces between words.
const segmenter = new Intl.Segmenter("und", { granularity: "word" })

// Elements whose content a page never shows, which cleaning removes, and
// `<noscript>`, which a browser that runs scripts never shows. A page whose
// words are all in `<noscript>` often says only to turn JavaScript on, or is
// a site's refusal, so it is judged to show none rather than to be the site's
// own page; this holds in every Mode, `http` included, where the Formats
// keep `<noscript>`.
const unshown: ReadonlySet<string> = new Set([...notContentNames, "noscript"])

/**
 * The nodes under `root` that a page shows, in document order: each node is
 * looked at once, and an element whose content the page never shows is
 * skipped with all under it, so that the walk grows with the page's size,
 * whatever its depth.
 */
const shownUnder = (root: Node): Array<Node> =>
  descendantsOf(root, (node) => isElement(node) && unshown.has(node.localName))

const wordsIn = (root: Node): number => {
  let words = 0
  for (const text of shownUnder(root).filter(isText)) {
    for (const segment of segmenter.segment(text.data)) {
      if (segment.isWordLike === true) words += 1
    }
  }
  return words
}

/**
 * The elements named for a CAPTCHA, as a CSS selector: an id, class or name
 * containing "captcha", in any case, or the address of a frame, or of an
 * element with an id, class or name, containing it; but not a hidden form
 * field. `PageSignals.captcha` reads a page's HTML with it, and a browser can
 * be asked with it where it draws them.
 */
export const captchaSelector =
  ":is([id*=captcha i], [class*=captcha i], [name*=captcha i], iframe[src*=captcha i], :is([id], [class], [name])[src*=captcha i])" +
  ":not(input[type=hidden i])"

// What a page served in place of a site's says of itself, in the words such
// pages use. Each phrase is general: none names a site or a vendor, and each
// is the plain way to say what the page does. English only, for now: a page in
// another language names neither.
const checkPhrases = new RegExp(
  "\\b(?:" + [
    "not a (?:ro)?bot",
    "(?:you are|you're)(?: a)? human",
    "human verification",
    "security verification",
    "security check",
    "checking (?:your|the) browser",
    "enable javascript and cookies"
  ].join("|") + ")\\b"
)
const refusalPhrases = new RegExp(
  "\\b(?:" + [
    "access (?:to (?:this|the) (?:page|site|website) )?(?:is |was |has been )?denied",
    "(?:you have|you've|has) been blocked",
    "request (?:was )?blocked",
    "unusual (?:activity|traffic)",
    "automated (?:traffic|access|requests|queries)",
    "access (?:has been )?restricted",
    "is restricted",
    "forbidden"
  ].join("|") + ")\\b"
)

/**
 * The text of `texts`, the text nodes a page shows, its title included, as
 * one line in lower case, with typographic apostrophes as the ASCII one the
 * phrases above are written with.
 */
const statedTextOf = (texts: ReadonlyArray<Text>): string =>
  texts
    .map((node) => node.data)
    .join(" ")
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[\u2018\u2019]/g, "'")
    .replaceAll(/\s+/g, " ")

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

const refreshAfterOf = (elements: ReadonlyArray<Element>): number | undefined => {
  const metas = elements.filter((element) =>
    element.localName === "meta" && element.hasAttribute("http-equiv") && element.hasAttribute("content")
  )
  for (const meta of metas) {
    if (meta.getAttribute("http-equiv")?.trim().toLowerCase() !== "refresh") continue
    const delay = refreshDelayOf(meta.getAttribute("content") ?? "")
    if (delay !== undefined) return delay
  }
  return undefined
}

/**
 * The signals of a parsed page, left as it is: what is inside its scripts,
 * styles, templates and `<noscript>` does not count, so that the same
 * document can then be cleaned for the Formats without being parsed again.
 * Its URLs are as the page wrote them, so the page's own address cannot name
 * a CAPTCHA.
 */
export const signalsOf = (document: Document): PageSignals => {
  const shown = shownUnder(document)
  const elements = shown.filter(isElement)
  const text = statedTextOf(shown.filter(isText))
  // The selector is compiled once, for the whole document: linkedom's
  // `matches` would compile it again for every element.
  const named = new Set(document.querySelectorAll(captchaSelector))
  return {
    // Not `document.body`: in linkedom it adds a `<body>` to a page of frames.
    words: wordsIn(document.querySelector("body") ?? document.documentElement),
    captcha: elements.some((element) => named.has(element)),
    refreshAfter: refreshAfterOf(elements),
    // An input's type is matched in any case, but with nothing around it: a
    // browser makes `type=" password "` a text field.
    passwordField: elements.some((element) =>
      element.localName === "input" && element.getAttribute("type")?.toLowerCase() === "password"
    ),
    links:
      elements.filter((element) =>
        (element.localName === "a" || element.localName === "area") && element.hasAttribute("href")
      ).length,
    namesACheck: checkPhrases.test(text),
    namesARefusal: refusalPhrases.test(text)
  }
}
