// SPDX-License-Identifier: AGPL-3.0-only
import { jsonLength } from "./JsonLength.ts"
import { isWebUrl } from "./Parsing.ts"

/**
 * The pages a page links to: absolute http and https URLs, each once, in the
 * order they first appear. A fragment only points into a page, so it is left
 * out, and links that differ only by their fragment count as one. Undefined
 * once they would be longer than `maxLength` characters as JSON, found as
 * each is added.
 */
export const linksOf = (
  document: Document,
  base: URL,
  maxLength: number = Number.POSITIVE_INFINITY
): Array<string> | undefined => {
  const links = new Set<string>()
  // The brackets of the array, then each link with its comma.
  let length = 2
  for (const anchor of document.querySelectorAll("a[href], area[href]")) {
    const url = URL.parse((anchor.getAttribute("href") ?? "").trim(), base)
    if (url === null || !isWebUrl(url)) continue
    url.hash = ""
    if (links.has(url.href)) continue
    links.add(url.href)
    length += jsonLength(url.href) + (links.size > 1 ? 1 : 0)
    if (length > maxLength) return undefined
  }
  return [...links]
}
