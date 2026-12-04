// SPDX-License-Identifier: AGPL-3.0-only
import type { Searcher } from "@xrio-dev/engine"
import { type ActionFailed, Internal, type InvalidRequest } from "xrio-contract"

/**
 * The errors a Search answers with on every interface, as the contract's
 * `SearchGroup` lists them for the REST API.
 */
export type DeclaredSearchError = Exclude<
  Searcher.SearchError | InvalidRequest,
  Searcher.UnreadableResultsPage | ActionFailed
>

/**
 * A Search's error as an interface answers it, one of those the REST API's
 * route declares: a results page the backend could not read is the Engine's
 * own failure, `internal`, with its message, which names neither the query
 * nor the page's URL, and, for one its Fetch refused to read, that Fetch's
 * `meta`; so is an action's failure, since a results page's Fetch runs only
 * the actions its backend asks for, which are the Engine's own; any other is
 * the Fetch's error it is.
 */
export const declaredSearchError = (error: Searcher.SearchError | InvalidRequest): DeclaredSearchError => {
  switch (error._tag) {
    case "UnreadableResultsPage":
      return new Internal({ message: error.message, ...(error.meta === undefined ? {} : { meta: error.meta }) })
    case "ActionFailed":
      return new Internal({ message: error.message, ...(error.meta === undefined ? {} : { meta: error.meta }) })
    default:
      return error
  }
}
