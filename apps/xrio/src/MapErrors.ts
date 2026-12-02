// SPDX-License-Identifier: AGPL-3.0-only
import { type ActionFailed, Internal, type InvalidRequest, NavigationFailed } from "@xrio/contract"
import type { Mapper } from "@xrio/engine"

/**
 * The errors a Map answers with on every interface, as the contract's
 * `MapGroup` lists them for the REST API.
 */
export type DeclaredMapError =
  | Exclude<Mapper.MapError | InvalidRequest, { readonly _tag: "RobotsTxtUnreachable" } | ActionFailed>
  | NavigationFailed

/**
 * The reason of the `navigation_failed` a Map ends with while the robots.txt
 * of its start URL's origin cannot be read, as the contract's
 * `NavigationFailed.reason` names it.
 */
const robotsTxtUnreachable = "ROBOTS_TXT_UNREACHABLE"

/**
 * A Map's error as an interface answers it, one of those the REST API's
 * route declares: a robots.txt of its start URL's origin that cannot be
 * read is `navigation_failed`, retryable, as RFC 9309 has a crawler wait
 * until it can be read, its message naming the origin alone, which holds
 * none of the start URL's path, query or credentials; an action's failure,
 * which a page a Map loads for its links takes no action to meet, would be
 * the Engine's own, `internal`; any other is the error it is, a start
 * page's Fetch's among them.
 */
export const declaredMapError = (error: Mapper.MapError | InvalidRequest): DeclaredMapError => {
  switch (error._tag) {
    case "RobotsTxtUnreachable":
      return new NavigationFailed({
        message: `The robots.txt of ${error.origin} could not be read (${error.reason}), so nothing of it was loaded`,
        reason: robotsTxtUnreachable
      })
    case "ActionFailed":
      return new Internal({ message: error.message, ...(error.meta === undefined ? {} : { meta: error.meta }) })
    default:
      return error
  }
}
