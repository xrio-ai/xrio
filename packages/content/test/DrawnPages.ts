// SPDX-License-Identifier: AGPL-3.0-only
import { Result } from "effect"
import { drawnOrderOf, type DrawnPage, namesHashOf } from "../src/Drawn.ts"
import { parseDocument } from "../src/Parsing.ts"

/**
 * What a browser would say it drew of `html`, a page with no shadow roots,
 * as it would walk it: nothing of the elements `undrawn` selects, and none
 * of the text right inside those `undrawnText` selects.
 */
export const drawnAs = (
  html: string,
  selectors: { readonly undrawn?: string; readonly undrawnText?: string }
): DrawnPage => {
  const document = Result.getOrThrow(parseDocument(html, { scripting: true }))
  const order = drawnOrderOf(document)
  const at = (selector: string | undefined) =>
    selector === undefined ? [] : [...document.querySelectorAll(selector)].map((element) => order.indexOf(element))
  return {
    elements: order.length,
    names: namesHashOf(order.map((element) => element.localName)),
    undrawn: at(selectors.undrawn),
    undrawnText: at(selectors.undrawnText)
  }
}
