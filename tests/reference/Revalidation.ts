// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a Session's top-level navigations send that the reference's do not.
 * The harness navigates Xrio Browser's page with `Page.navigate`, as the
 * Engine does, and Xrio Browser validates such a navigation as Chrome's
 * reload does (`browser/patches/Revalidate-a-Session-s-navigations-from-DevTools.patch`);
 * it opens each of the reference's pages with `Target.createTarget`, and
 * Chrome for Testing sends a first visit's request.
 */
import type { Reading } from "./Browsers.ts"
import { flatten } from "./Compare.ts"

/**
 * Whether a stream sends the header named `name` before a request's own
 * headers: HTTP/2's pseudo-headers, and HTTP/1.1's `Host` and `Connection`,
 * or `Proxy-Connection` to a proxy.
 */
const sentFirst = (name: string) =>
  name.startsWith(":") || ["host", "connection", "proxy-connection"].includes(name.toLowerCase())

/**
 * The values Xrio Browser must send on each request of `reference`'s whose
 * destination is a document: a reload's `Cache-Control: max-age=0`, and its
 * name in the reference's header names where Chrome's reload sends it, after
 * the names a stream sends first, so after `Connection` on HTTP/1.1, and in
 * lower case after the pseudo-headers on HTTP/2. Through the upstream proxy,
 * which moves `Connection` to the end, the fixture sees it after `Host`.
 *
 * Those requests are the harness's own navigations only because no probe
 * page navigates its top-level frame itself. A navigation a page starts
 * has a document's destination too, and keeps Chrome's request, so a probe
 * page that navigated itself would be expected to carry the header here.
 */
export const expectedRevalidation = (reference: Reading): ReadonlyMap<string, unknown> => {
  const flat = flatten(reference)
  const expected = new Map<string, unknown>()
  for (const [path, value] of flat) {
    const requestPath = /^((?:requests|proxy)\..+#\d+)\.header\.sec-fetch-dest$/.exec(path)?.[1]
    if (requestPath === undefined || !Array.isArray(value) || value.length !== 1 || value[0] !== "document") continue
    const names = flat.get(`${requestPath}.names`)
    if (!Array.isArray(names)) continue
    const headerNames = names.filter((name): name is string => typeof name === "string")
    const at = headerNames.findIndex((name) => !sentFirst(name))
    const before = at === -1 ? headerNames : headerNames.slice(0, at)
    const after = at === -1 ? [] : headerNames.slice(at)
    const added = headerNames.some((name) => name.startsWith(":")) ? "cache-control" : "Cache-Control"
    expected.set(`${requestPath}.header.cache-control`, ["max-age=0"])
    expected.set(`${requestPath}.names`, [...before, added, ...after])
  }
  return expected
}
