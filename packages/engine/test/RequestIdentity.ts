// SPDX-License-Identifier: AGPL-3.0-only
import type { Received } from "./Servers.ts"

/** The request headers that tell which device and browser sent a request, by their names in lower case. */
const deviceHeaders = ["user-agent", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"] as const

/** The value of `request`'s header `name`, given in lower case, or `(none)`. */
export const headerOf = (request: Received, name: string) =>
  request.headers.find((line) => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? "(none)"

/** The device headers of `request`, each as `name: value`, in the order of `deviceHeaders`. */
export const deviceOf = (request: Received) => deviceHeaders.map((name) => `${name}: ${headerOf(request, name)}`)

/**
 * What `request` shows of who sent it: its device headers and its
 * `Accept-Language`, so that a test compares both in one assertion, and a
 * failure shows every difference at once.
 */
export const identityOf = (request: Received) => ({
  device: deviceOf(request),
  languages: headerOf(request, "accept-language")
})

/** The requests in `received` for `path`, leaving out the browser's own, such as for its favicon. */
export const requestsFor = (received: ReadonlyArray<Received>, path: string) =>
  received.filter(({ line }) => line.startsWith(`GET ${path} `))
