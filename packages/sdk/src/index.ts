// SPDX-License-Identifier: MIT
/**
 * The TypeScript client of an Xrio Engine, for programs without Effect:
 * `createClient` makes a client whose calls are Promises of the REST API's
 * results, typed by the contract as a client reads it, open to a newer
 * Engine. Programs with Effect use the client of `@xrio/sdk/effect` instead.
 *
 * @module
 */
export {
  type BatchEvent,
  type BatchPageResult,
  type BatchPartResult,
  type BatchRequest,
  type BatchResult,
  type CallOptions,
  type Client,
  type CrawlPageResult,
  type CrawlRequest,
  type CrawlResult,
  createClient,
  type FailedPageResult,
  type FetchRequest,
  type FetchResult,
  type FetchUrlsRequest,
  type FetchUrlsResult,
  type HealthResult,
  isBatch,
  isCrawl,
  isFailedPage,
  isSucceededPage,
  type JobPageResult,
  type JobResult,
  type MapAnswer,
  type MapRequest,
  type PlaybookResetResult,
  type PlaybookResult,
  type Rejection,
  type SearchAnswer,
  type SearchRequest,
  type SucceededPageResult
} from "./Client.ts"
export { EngineUnreachable, InvalidOptions, KeyUnavailable, UnexpectedResponse, XrioApiError } from "./ClientError.ts"
export type { Options } from "./Options.ts"
export type { UnknownValue } from "./Reading.ts"
