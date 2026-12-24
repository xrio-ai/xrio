// SPDX-License-Identifier: AGPL-3.0-only
import type { SearchBackendName } from "xrio-contract"
import { bing } from "./Bing.ts"
import { duckDuckGo } from "./DuckDuckGo.ts"
import type { SearchBackend } from "./SearchBackend.ts"

/**
 * The Engine's Search Backends, by name: one for each name the contract
 * lists, which the type holds, so that a Search names none the Engine lacks.
 */
export const backends: { readonly [Name in SearchBackendName]: SearchBackend & { readonly name: Name } } = {
  bing,
  duckduckgo: duckDuckGo
}

/**
 * The backends a Search takes when neither its request nor the Engine's
 * setting names one, in the order it takes them: the first, and the second
 * once, when the first's site refuses the Search, its results page twice
 * does not answer the query, its first page as the server sent it answers
 * another query, it cannot read that page as a browser builds
 * it, or the site's limits, as a refusal's `Retry-After`, hold that page
 * past the time left, so that it gets no attempt; beside the first, where
 * the second's first page is read without a browser, once the first has not
 * answered within `Searcher.nextBackendAfterMs`; and in full beside the first
 * once it has not answered in `Searcher.nextBackendInFullShare` of the
 * Search's time; the first with results answering the Search. Two, so that a
 * Search the second ends so as well ends there rather than trying each
 * backend in turn. While the first is held, after the second answered
 * Searches in a row with results in time that the first did not
 * (`Searcher.firstBackendHeldAfter`), a query whose first page both read
 * without a browser takes them the other way round.
 */
export const backendsByDefault: readonly [SearchBackendName, SearchBackendName] = ["bing", "duckduckgo"]
