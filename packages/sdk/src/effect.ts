// SPDX-License-Identifier: MIT
/**
 * The Effect client of an Xrio Engine: `XrioClient`, a service whose calls
 * are Effects of the REST API's results, as a client reads them, and fail
 * with the contract's errors, or with an `UnknownError` for one from a newer
 * Engine; the requests it takes, as JSON; the schemas it reads the
 * Engine's answers with, open where the contract can grow, whose types its
 * results have; and the contract's error classes, so that a program needs
 * this package alone.
 *
 * @module
 */
export {
  ActionFailed,
  Blocked,
  EngineOutdated,
  ForbiddenTarget,
  Internal,
  InvalidRequest,
  NavigationFailed,
  NotFound,
  RateLimited,
  Timeout,
  Unauthorized,
  XrioError
} from "xrio-contract"
export {
  type ClientError,
  EngineUnreachable,
  InvalidOptions,
  KeyUnavailable,
  UnexpectedResponse,
  UnknownError
} from "./ClientError.ts"
export {
  isBatch,
  isCrawl,
  isFailedPage,
  isSucceededPage,
  type ReadBatch,
  ReadBatchPage,
  ReadBatchResponse,
  type ReadCrawl,
  ReadCrawlPage,
  ReadCrawlResponse,
  ReadErrorBody,
  type ReadFailedPage,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  type ReadJob,
  ReadJobEventResponse,
  ReadJobPage,
  ReadJobPartResponse,
  ReadJobResponse,
  ReadMapResponse,
  ReadPlaybookResetResponse,
  ReadPlaybookResponse,
  ReadSearchResponse,
  type ReadSucceededPage,
  type UnknownValue
} from "./Reading.ts"
export type {
  BatchRequest,
  CrawlRequest,
  FetchRequest,
  FetchUrlsRequest,
  MapRequest,
  SearchRequest
} from "./Requests.ts"
export * as XrioClient from "./XrioClient.ts"
