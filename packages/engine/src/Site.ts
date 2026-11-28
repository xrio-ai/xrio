// SPDX-License-Identifier: AGPL-3.0-only
import type { HttpUrl } from "@xrio/contract"
import { Schema } from "effect"
import { getDomain } from "tldts"

/**
 * A Site: a registrable domain, such as `amazon.com`, which holds
 * `shop.amazon.com` too. The unit of the Engine's politeness limits and of
 * what it learns about sites.
 */
export const Site = Schema.String.pipe(Schema.brand("Site"))
export type Site = typeof Site.Type

/**
 * The most bytes a Site takes: a DNS name's 253, the most any host that can
 * be fetched has. The job queue keeps no Site past it, and a Batch with a
 * page whose Site would be is refused.
 */
export const maxSiteBytes = 253

/**
 * The Site of a URL: its host's registrable domain under the
 * Public Suffix List, as the URL standard defines it, with the list's private
 * suffixes, so that `alice.github.io` and `bob.github.io` are two Sites, as
 * they are to a browser. A host with no registrable domain is a Site of its
 * own: an IP address, a single-label name such as `localhost`, or a public
 * suffix itself. The host is read as a browser reads it, in lowercase and
 * punycode, without the DNS root's dot.
 */
export const of = (url: HttpUrl): Site => ofHostname(new URL(url).hostname)

/**
 * The Site of a host as written, such as `shop.amazon.com` or
 * `127.0.0.1:8080`, read as `of` reads a URL's host; nothing for what is not
 * a host, such as a name with a space, user info or a path.
 */
export const ofHost = (host: string): Site | undefined => {
  // The URL parser drops whitespace a host cannot hold, and an empty user
  // info, which would read such an input as a host.
  if (/[\s@]/.test(host)) return undefined
  const url = URL.parse(`http://${host}/`)
  const onlyHost = url !== null && url.pathname === "/" && url.search === "" && url.hash === ""
  return onlyHost ? ofHostname(url.hostname) : undefined
}

/**
 * What `name` is, read as a Site is written: the Site itself, its
 * registrable domain alone, in lowercase and punycode, with no port; or, when
 * it is not, the Site of the host it is (`ofHost`), or nothing when it is no
 * host. Every place that takes a Site by name, a pinned Mode's and a route's,
 * refuses any other, so that none covers more than it says.
 */
export const named = (
  name: string
): { readonly _tag: "Site"; readonly site: Site } | { readonly _tag: "NotASite"; readonly site: Site | undefined } => {
  const site = ofHost(name)
  return site !== undefined && site === name ? { _tag: "Site", site } : { _tag: "NotASite", site }
}

const ofHostname = (hostname: string): Site => {
  const host = hostname.replace(/\.$/, "")
  return Site.make(getDomain(host, { allowPrivateDomains: true, extractHostname: false }) ?? host)
}
