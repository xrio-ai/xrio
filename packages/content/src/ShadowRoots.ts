// SPDX-License-Identifier: AGPL-3.0-only
import { appendAll, isElement, isHtmlInTree, replaceWithAll } from "./Parsing.ts"

/** The slot a host's child asks for: its `slot` attribute, or the default slot. */
const slotOf = (node: Node): string => isElement(node) ? (node.getAttribute("slot") ?? "") : ""

/**
 * Replaces a shadow root's host's children with what a browser shows there:
 * the shadow root's content, each `<slot>` filled with the host's children
 * assigned to it, or with its own fallback content when none are. Its
 * `<base>`s and HTML `<title>`s go: a browser takes the page's base URL and
 * title only from the page's own tree, and shows neither.
 */
const flatten = (template: HTMLTemplateElement): void => {
  const host = template.parentElement
  template.remove()
  if (host === null) return
  const shadow = template.content
  for (const element of shadow.querySelectorAll("base, title")) {
    if (isHtmlInTree(element)) element.remove()
  }
  const light = [...host.childNodes]
  const assigned = new Set<Node>()
  // The first slot with a name takes every child that asks for that name.
  // Only HTML's `<slot>` is one: a browser assigns nothing to an SVG or
  // MathML element of that name.
  for (const slot of [...shadow.querySelectorAll("slot")].filter(isHtmlInTree)) {
    const name = slot.getAttribute("name") ?? ""
    const children = light.filter((node) => !assigned.has(node) && slotOf(node) === name)
    for (const child of children) assigned.add(child)
    replaceWithAll(slot, children.length > 0 ? children : slot.childNodes)
  }
  // Children assigned to no slot are not shown, so they go, as in a browser.
  host.replaceChildren()
  appendAll(host, shadow.childNodes)
}

/**
 * Puts the content of every declarative shadow root (`<template
 * shadowrootmode>`, the form in which browsers serialize shadow roots and
 * servers can send them) where a browser shows it, so that pages built from
 * web components keep their text. A shadow root inside another one is reached
 * once its host has come out of the outer template. Returns whether the page
 * had any.
 */
export const flattenShadowRoots = (document: Document): boolean => {
  // Only HTML's `<template>` holds a shadow root: a browser attaches one to no
  // SVG or MathML element of that name.
  const find = () =>
    [...document.querySelectorAll<HTMLTemplateElement>("template[shadowrootmode]")].filter(isHtmlInTree)
  let found = false
  for (let templates = find(); templates.length > 0; templates = find()) {
    found = true
    for (const template of templates) flatten(template)
  }
  return found
}
