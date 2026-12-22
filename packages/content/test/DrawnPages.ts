// SPDX-License-Identifier: AGPL-3.0-only
import { Result } from "effect"
import { drawnOrderOf, type DrawnPage, namesHashOf, ownTextOf, textsHashOf, walkedTextsOf } from "../src/Drawn.ts"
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
  const selected = (selector: string | undefined) =>
    selector === undefined ? [] : [...document.querySelectorAll(selector)]
  return {
    elements: order.length,
    names: namesHashOf(order.map((element) => element.localName)),
    undrawn: selected(selectors.undrawn).map((element) => ({
      at: order.indexOf(element),
      text: textsHashOf(walkedTextsOf(element))
    })),
    undrawnText: selected(selectors.undrawnText).map((element) => ({
      at: order.indexOf(element),
      runs: ownTextOf(element).map((text) => ({ text: (text.textContent ?? "").trim(), drawn: false }))
    }))
  }
}
