// SPDX-License-Identifier: AGPL-3.0-only

// A comment in CSS, which a browser reads as nothing.
const cssComment = /\/\*[\s\S]*?\*\//g

/**
 * The value an inline style, the text of an element's `style` attribute,
 * gives `property`, in lower case, as a browser takes it: its comments read
 * as nothing, and of its declarations of `property` that give a value, the
 * last, unless an earlier one is `!important` and that one is not. A
 * declaration with no value is one a browser drops. Undefined when the
 * style gives none.
 */
export const styleValueOf = (style: string, property: string): string | undefined => {
  let value: string | undefined
  let important = false
  for (const declaration of style.replace(cssComment, " ").split(";")) {
    const colon = declaration.indexOf(":")
    if (colon === -1 || declaration.slice(0, colon).trim().toLowerCase() !== property) continue
    const written = declaration.slice(colon + 1).trim().toLowerCase()
    const isImportant = /!\s*important$/.test(written)
    const given = written.replace(/!\s*important$/, "").trim()
    if (given === "" || (important && !isImportant)) continue
    value = given
    important = isImportant
  }
  return value
}
