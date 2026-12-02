// SPDX-License-Identifier: MIT
/**
 * The requests both clients take, as JSON, as their callers write them: the
 * contract's requests in their encoded form, which a client checks with the
 * contract's decoder and sends as written.
 *
 * @module
 */
import type * as Contract from "@xrio/contract"

/** A Fetch of one URL's request, as JSON. */
export type FetchRequest = typeof Contract.FetchRequest.Encoded
/** A Fetch of several URLs' request, as JSON. */
export type FetchUrlsRequest = typeof Contract.FetchUrlsRequest.Encoded
/** A Search's request, as JSON. */
export type SearchRequest = typeof Contract.SearchRequest.Encoded
/** A Map's request, as JSON. */
export type MapRequest = typeof Contract.MapRequest.Encoded
/** A Batch's request, as JSON. */
export type BatchRequest = typeof Contract.BatchRequest.Encoded
/** A Crawl's request, as JSON. */
export type CrawlRequest = typeof Contract.CrawlRequest.Encoded
