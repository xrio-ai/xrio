// SPDX-License-Identifier: AGPL-3.0-only
import { isWebUrl } from "./Parsing.ts"

/**
 * The pages a page links to: absolute http and https URLs, each once, in the
 * order they first appear. A fragment only points into a page, so it is left
 * out, and links that differ only by their fragment count as one.
 */
export const linksOf = (document: Document, base: URL): Array<string> => {
  const links = new Set<string>()
  for (const anchor of document.querySelectorAll("a[href], area[href]")) {
    const url = URL.parse((anchor.getAttribute("href") ?? "").trim(), base)
    if (url === null || !isWebUrl(url)) continue
    url.hash = ""
    links.add(url.href)
  }
  return [...links]
}
