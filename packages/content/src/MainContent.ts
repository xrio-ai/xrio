// SPDX-License-Identifier: AGPL-3.0-only
import { Readability } from "@mozilla/readability"
import { absolutizeUrls, unwrapNoscript } from "./Cleaning.ts"
import { childrenOf, collapseWhiteSpace, isElement } from "./Parsing.ts"

/** A page's main content, and the title Readability found for it. */
export interface MainContent {
  readonly element: Element
  readonly title: string | undefined
}

// Marks the page's own `<h1>`s, which Readability turns into `<h2>`s. It
// carries attributes over when it changes a tag (`_setNodeTag` in
// Readability.js), so the mark finds them again exactly.
const topHeadingMark = "data-xrio-top-heading"

/** Gives an element another tag, keeping its attributes, except the mark, and its children. */
const retag = (element: Element, tag: string): void => {
  const replacement = element.ownerDocument.createElement(tag)
  for (const attribute of element.attributes) {
    if (attribute.name !== topHeadingMark) replacement.setAttribute(attribute.name, attribute.value)
  }
  replacement.append(...childrenOf(element))
  element.replaceWith(replacement)
}

/**
 * Whether an element is an image and nothing else, as Readability tells one
 * (`_isSingleImage` in Readability.js): an `<img>`, or an element without
 * text whose single child is such an element.
 */
const isSingleImage = (element: Element): boolean => {
  for (let node: Element | undefined = element; node !== undefined; node = node.children[0]) {
    if (node.localName === "img") return true
    if (node.children.length !== 1 || (node.textContent ?? "").trim() !== "") return false
  }
  return false
}

/**
 * Finds a page's main content with Readability, or returns undefined when it
 * finds none. Readability rearranges the document it reads, so `document`
 * must be a copy of the cleaned page, taken while it still has `<noscript>`,
 * from which Readability recovers lazily loaded images.
 *
 * Readability removes every `<noscript>`, after putting the image of one that
 * holds a single image in place of the image just before it, meant as a
 * lazily loaded image's placeholder (`_unwrapNoscriptImages` in
 * Readability.js). That suits a page whose scripts ran, which shows no
 * `<noscript>`. In a page whose scripts did not run, `<noscript>` shows its
 * content, so every one but those holding a single image is unwrapped first.
 * A lone image in `<noscript>`, often a counting pixel, then stays out of the
 * main content unless an image comes just before it.
 *
 * Readability turns every `<h1>` into an `<h2>`, expecting its title to be
 * shown apart from the content. The content here is all a reader gets, so the
 * page's own `<h1>`s become `<h1>` again. Readability also writes the URLs of
 * lazily loaded images as the page wrote them, so they are made absolute.
 */
export const mainContentOf = (
  document: Document,
  base: URL,
  options: { readonly scriptsRan: boolean }
): MainContent | undefined => {
  if (!options.scriptsRan) unwrapNoscript(document, isSingleImage)
  for (const heading of document.querySelectorAll("h1")) heading.setAttribute(topHeadingMark, "")
  const article = new Readability<Node>(document, { serializer: (node) => node }).parse()
  const content = article?.content
  if (content === null || content === undefined || !isElement(content)) return undefined
  for (const heading of content.querySelectorAll(`[${topHeadingMark}]`)) retag(heading, "h1")
  absolutizeUrls(content, base)
  const title = collapseWhiteSpace(article?.title ?? "")
  return { element: content, title: title === "" ? undefined : title }
}

const tokensOf = (text: string): Array<string> => text.toLowerCase().split(/\W+/).filter((token) => token !== "")

/**
 * How much of `heading` the title already says: the share of the heading's
 * text, by length, made of words the title also has. Readability's own
 * measure (`_textSimilarity` in Readability.js).
 */
const coverage = (title: string, heading: string): number => {
  const titleTokens = new Set(tokensOf(title))
  const headingTokens = tokensOf(heading)
  if (titleTokens.size === 0 || headingTokens.length === 0) return 0
  const unmatched = headingTokens.filter((token) => !titleTokens.has(token))
  return 1 - unmatched.join(" ").length / headingTokens.join(" ").length
}

/**
 * The heading Readability takes out of the content for repeating its title:
 * the first `<h1>` or `<h2>` of which the title says more than three quarters
 * (`_headerDuplicatesTitle` in Readability.js). `document` is the page before
 * Readability changed it. Undefined when the page has no such heading.
 */
export const removedHeadingOf = (document: Document, title: string): string | undefined => {
  for (const heading of document.querySelectorAll("h1, h2")) {
    const text = collapseWhiteSpace(heading.textContent ?? "")
    if (text !== "" && coverage(title, text) > 0.75) return text
  }
  return undefined
}
