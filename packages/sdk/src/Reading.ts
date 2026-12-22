// SPDX-License-Identifier: MIT
/**
 * The contract's answers as a client reads them, so that a newer Engine does
 * not break an older client. Each schema here is made from the contract's
 * own, field for field and member for member, but where the contract can
 * grow by a value: a Verdict, a Mode, a system, a job's or a page's status, a
 * Batch's or a Crawl's reason to wait, why a Crawl skipped a page, a
 * Screenshot's media type, a health's status, a
 * Search Backend's name, how a Map found a URL and what ended it, an error's
 * type and an event's kind may each be one this client does not
 * know, which it reads as the wire's own text, marked `UnknownValue`; and a
 * job of a kind it does not know is handed on with all it carried. A value the
 * contract knows stays where the contract takes it: one it takes elsewhere,
 * as a `running` Batch's status in its `batchEnded`, or a `queued` page among
 * a Fetch's pages, is malformed, as is a value of a known kind of the wrong
 * form, and fails as the contract's schema fails it. A field this client
 * does not know is left out, as every schema of the contract leaves one out.
 * A part's cursor to the next, `next`, is read as the Engine's opaque text,
 * any that is not empty and is well formed, not by the contract's form of
 * today's cursors, which the contract says may change.
 *
 * @module
 */
import { type Brand, Schema, SchemaTransformation } from "effect"
import {
  Batch,
  BatchEvent,
  BatchPage,
  BatchPart,
  Blocked,
  BlockVerdict,
  carriesMeta,
  Crawl,
  CrawlEvent,
  CrawlFailedPage,
  CrawlLinks,
  CrawlPage,
  CrawlPart,
  CrawlSkippedPage,
  CrawlSkipReason,
  CrawlSucceededPage,
  ErrorReport,
  ErrorType,
  FailedPage,
  FailureMeta,
  FetchData,
  foundWithoutFragment,
  HealthResponse,
  HttpUrl,
  JobEnded,
  JobId,
  JobKind,
  JobStatus,
  MapData,
  MapEnd,
  MapFoundBy,
  MapMeta,
  MapUrl,
  Meta,
  Mode,
  PersonaOs,
  Playbook,
  PlaybookResetResponse,
  RequestMeta,
  ResolvedMode,
  Screenshot,
  SearchBackendName,
  SearchData,
  SearchMeta,
  SearchPageMeta,
  SearchPageVerdict,
  SearchResult,
  Sitelink,
  skippedPageProblem,
  SucceededPage,
  Verdict,
  Warning,
  withoutFragment
} from "xrio-contract"

/** Text that is none of `known`, a value a newer Engine gives, marked so that a known value is never read as one. */
const unknownBesides = (known: ReadonlyArray<string>) =>
  Schema.String.check(
    Schema.makeFilter((text: string) => known.includes(text) ? `Expected a value other than ${text}` : undefined)
  ).pipe(Schema.brand("xrio/sdk/UnknownValue"))

/**
 * Text a newer Engine gives where this client knows a set of values: one
 * outside that set, passed on as the wire has it.
 */
export type UnknownValue = string & Brand.Brand<"xrio/sdk/UnknownValue">

/** A value of the contract's set `known`, or text a newer Engine gives that is none of them. */
const openSet = <const Known extends ReadonlyArray<string>>(known: Schema.Literals<Known>) =>
  Schema.Union([known, unknownBesides(known.literals)])

/**
 * A value the contract takes in one place, `taken`, part of a set, `every`,
 * or text a newer Engine gives that is none of the whole set's: so that a
 * value of the set the contract takes elsewhere, and not here, is still
 * refused, as a Mode `auto` where a Fetch says the Mode it ran in.
 */
const openWithin = <const Taken extends ReadonlyArray<string>>(
  taken: Schema.Literals<Taken>,
  every: ReadonlyArray<string>
) => Schema.Union([taken, unknownBesides(every)])

/** The one value the contract's `literal` takes, or text a newer Engine gives that is not it. */
const openLiteral = <const Literal extends string>(literal: Schema.Literal<Literal>) =>
  Schema.Union([literal, unknownBesides([literal.literal])])

/** An error's type on the wire, as a client reads one. */
export const ReadErrorType = openSet(ErrorType)

/** A Session's part of a result's `meta`, its system open. */
const ReadSession = Schema.Struct({ ...Meta.fields.session.fields, os: openSet(PersonaOs) })

/** A result's `meta` (`Meta`), as a client reads it. */
const ReadMeta = Schema.Struct({
  ...Meta.fields,
  verdict: openSet(Verdict),
  mode: openWithin(ResolvedMode, Mode.literals),
  session: ReadSession,
  warnings: Schema.optionalKey(Schema.Array(openSet(Warning)))
})

/** An error's `meta` (`FailureMeta`), as a client reads it. */
export const ReadFailureMeta = Schema.Struct({
  ...FailureMeta.fields,
  mode: openWithin(ResolvedMode, Mode.literals),
  session: Schema.optionalKey(ReadSession)
})

/** A page's content (`FetchData`), as a client reads it, its Screenshot's media type open. */
const ReadFetchData = Schema.Struct({
  ...FetchData.fields,
  screenshot: Schema.optionalKey(
    Schema.Struct({ ...Screenshot.fields, mediaType: openLiteral(Screenshot.fields.mediaType) })
  )
})

/** An error as the REST API reports it (`ErrorReport`), as a client reads it: its type open. */
const ReadErrorReport = Schema.Struct({ ...ErrorReport.fields, type: ReadErrorType })

const isErrorType = Schema.is(ErrorType)

/**
 * Refuses a `meta` beside an error of a type the contract knows that never
 * carries one, as the contract's own check does (`metaOnlyAfterAttempts`),
 * so that such an error is malformed and not one this client does not know:
 * an error of a type it does not know may carry one.
 */
const metaOnlyWhereCarried = () =>
  Schema.makeFilter((body: { readonly error: { readonly type: string }; readonly meta?: unknown }) =>
    body.meta === undefined || !isErrorType(body.error.type) || carriesMeta(body.error.type)
      ? undefined
      : `Expected no meta beside a ${body.error.type} error, which a Fetch ends with only before any attempt began`
  )

/** The response of a request that ended with an error (`ErrorBody`), as a client reads it. */
export const ReadErrorBody = Schema.Struct({ error: ReadErrorReport, meta: Schema.optionalKey(ReadFailureMeta) })
  .check(metaOnlyWhereCarried())
export type ReadErrorBody = typeof ReadErrorBody.Type

/**
 * A Block's details (`Blocked`), as a client reads them: its Verdict open,
 * and the refused page's content as a client reads a page's, so that a
 * Block that holds a value this client does not know is told from one that
 * is malformed.
 */
export const ReadBlockedDetails = Schema.Struct({
  verdict: openWithin(BlockVerdict, Verdict.literals),
  status: Blocked.fields.status,
  attempts: Blocked.fields.attempts,
  page: Schema.optionalKey(ReadFetchData)
})

/** The answer to a health request (`HealthResponse`), as a client reads it. */
export const ReadHealthResponse = Schema.Struct({
  data: Schema.Struct({ status: openLiteral(HealthResponse.fields.data.fields.status) }),
  meta: RequestMeta
})
export type ReadHealthResponse = typeof ReadHealthResponse.Type

/** A Fetch's result (`FetchResponse`), as a client reads it. */
export const ReadFetchResponse = Schema.Struct({ data: ReadFetchData, meta: ReadMeta })
export type ReadFetchResponse = typeof ReadFetchResponse.Type

/** Every status the contract gives a page, of a Batch or of a Fetch of several URLs. */
const pageStatuses = BatchPage.members.flatMap((member) => {
  const { status } = member.fields
  return "literals" in status ? [...status.literals] : [status.literal]
})

/** A page that succeeded, as a client reads it. */
const ReadSucceededPage = Schema.Struct({ ...SucceededPage.fields, data: ReadFetchData, meta: ReadMeta })

/** A page that failed, with its error as a client reads it. */
const ReadFailedPage = Schema.Struct({ url: HttpUrl, status: FailedPage.fields.status, ...ReadErrorBody.fields })
  .check(metaOnlyWhereCarried())

// `otherPage` and the three like it below, `ReadOtherPart`,
// `ReadOtherJob` and `ReadOtherEvent`, are each written out, not made by one
// helper: a helper generic over the fields it reads, tried with its wire as
// the struct of those fields and as that struct's encoded form, could not
// show the compiler, without a cast, that what its decode builds is the
// encoded form of the schema it decodes to; and a part checks its pages and
// its cursor where they are, and writes them back from what it carried, which
// the other three need not do.
/**
 * A page whose status this client does not know, of none of `known`, the
 * statuses of a kind's pages, from a newer Engine, read from the page as the
 * wire has it, and written back so: handed on with its URL, its status and
 * the whole of what it carried, so that it fails neither the answer nor the
 * event it came in.
 */
const otherPage = (known: ReadonlyArray<string>) =>
  Schema.StructWithRest(Schema.Struct({ url: Schema.String, status: Schema.String }), [
    Schema.Record(Schema.String, Schema.Unknown)
  ]).pipe(
    Schema.decodeTo(
      Schema.Struct({
        url: HttpUrl,
        status: unknownBesides(known),
        payload: Schema.Record(Schema.String, Schema.Unknown)
      }),
      SchemaTransformation.transform({
        decode: (page): { url: string; status: string; payload: Readonly<Record<string, unknown>> } => ({
          url: page.url,
          status: page.status,
          payload: page
        }),
        encode: (page) => ({ ...page.payload, url: page.url, status: page.status })
      })
    )
  )

/** A page of a Batch, or of a Fetch of several URLs, whose status this client does not know (`otherPage`). */
const ReadOtherPage = otherPage(pageStatuses)

/**
 * A page that ended (`EndedPage`), of a Fetch of several URLs or of a
 * `pageEnded` event, as a client reads one: one that succeeded or failed, or
 * one of a status this client does not know. A page that has not ended, as
 * a `queued` one, is malformed there.
 */
const ReadEndedPage = Schema.Union([ReadSucceededPage, ReadFailedPage, ReadOtherPage])

/** Refuses text that holds half of a character, which no URL can carry. */
const wellFormed = () =>
  Schema.makeFilter((text: string) => text.isWellFormed() ? undefined : "Expected text that is well formed")

/**
 * A cursor to a part of a job's pages, as a client reads one and sends
 * one: the Engine's opaque text, any that is not empty and is well formed,
 * which a URL can carry, not by the contract's form of today's cursors.
 */
export const ReadJobCursor = Schema.NonEmptyString.check(wellFormed())

/** A page of a Batch that has not ended, as the contract has it: queued, running, or cancelled before it ended. */
const [NotEndedPage] = BatchPage.members

/**
 * A page of a Batch, as a read of its pages gives one (`BatchPage`), as a
 * client reads it: one that has not ended, one that succeeded or failed, or
 * one of a status this client does not know, handed on with all it carried.
 */
export const ReadBatchPage = Schema.Union([NotEndedPage, ...ReadEndedPage.members])
export type ReadBatchPage = typeof ReadBatchPage.Type

/** A page that succeeded, as the Effect client reads it, with its content. */
export type ReadSucceededPage = typeof ReadSucceededPage.Type

/** A page that failed, as the Effect client reads it, with its error. */
export type ReadFailedPage = typeof ReadFailedPage.Type

/** A page that succeeded, as JSON carries it, as the Promise client gives it. */
export type SucceededPageResult = typeof ReadSucceededPage.Encoded

/** A page that failed, as JSON carries it, as the Promise client gives it. */
export type FailedPageResult = typeof ReadFailedPage.Encoded

/**
 * Whether `page`, a page of a job as the Effect client reads it, a Batch's or
 * a Crawl's, succeeded: with its content, typed.
 */
export const isSucceededPage = (page: ReadJobPage): page is ReadSucceededPage =>
  page.status === "succeeded" && "data" in page

/**
 * Whether `page`, a page of a job as the Effect client reads it, a Batch's or
 * a Crawl's, failed: with its error, typed.
 */
export const isFailedPage = (page: ReadJobPage): page is ReadFailedPage => page.status === "failed" && "error" in page

/** A part of a Batch's pages (`BatchPart`), as a client reads it: its pages, each read openly, and its cursor. */
const ReadBatchPart = Schema.Struct({
  kind: BatchPart.fields.kind,
  pages: Schema.NonEmptyArray(ReadBatchPage),
  // The cursor to the next part, to be handed back unchanged.
  next: Schema.optionalKey(ReadJobCursor)
})

/** Every status the contract gives a page of a Crawl. */
const crawlPageStatuses = CrawlPage.members.flatMap((member) => {
  const { status } = member.fields
  return "literals" in status ? [...status.literals] : [status.literal]
})

/** A page of a Crawl whose status this client does not know (`otherPage`), its depth in what it carried. */
const ReadOtherCrawlPage = otherPage(crawlPageStatuses)

/**
 * A page's URL in a Crawl, as a client reads it: an `HttpUrl`, as a Fetch's
 * URLs are read, and not held to the longest URL today's Engine takes, which
 * is the Engine's to bound.
 */
const crawlPageUrl = { url: HttpUrl }

/** A page of a Crawl that has not ended, as a client reads it: queued, running, or cancelled before it ended. */
const ReadNotEndedCrawlPage = Schema.Struct({ ...CrawlPage.members[0].fields, ...crawlPageUrl }).check(
  foundWithoutFragment
)

/** A page of a Crawl that was fetched (`CrawlSucceededPage`), as a client reads it: its content and its `meta` open. */
const ReadCrawlSucceededPage = Schema.Struct({
  ...CrawlSucceededPage.fields,
  ...crawlPageUrl,
  data: ReadFetchData,
  meta: ReadMeta
}).check(foundWithoutFragment)

/** A page of a Crawl that failed (`CrawlFailedPage`), with its error as a client reads it. */
const ReadCrawlFailedPage = Schema.Struct({
  ...CrawlFailedPage.fields,
  ...crawlPageUrl,
  ...ReadErrorBody.fields
}).check(metaOnlyWhereCarried(), foundWithoutFragment)

const isCrawlSkipReason = Schema.is(CrawlSkipReason)

/**
 * A page of a Crawl it did not keep (`CrawlSkippedPage`), as a client reads
 * it: why open, its `meta` open, and where it led an `HttpUrl` without its
 * fragment. A reason the contract knows keeps the contract's rule of which
 * fields come with it (`skippedPageProblem`); one it does not know, as a
 * newer Engine may skip a page for, is read with or without them.
 */
const ReadCrawlSkippedPage = Schema.Struct({
  ...CrawlSkippedPage.fields,
  ...crawlPageUrl,
  reason: openSet(CrawlSkipReason),
  redirectedTo: Schema.optionalKey(HttpUrl.check(withoutFragment)),
  links: Schema.optionalKey(CrawlLinks),
  meta: Schema.optionalKey(ReadFailureMeta)
}).check(
  foundWithoutFragment,
  Schema.makeFilter((page) => isCrawlSkipReason(page.reason) ? skippedPageProblem(page) : undefined)
)

/**
 * A page of a Crawl that ended (`CrawlEndedPage`), of a `crawlPageEnded`
 * event, as a client reads one: fetched, failed or skipped, or of a status
 * this client does not know, handed on with all it carried.
 */
const ReadCrawlEndedPage = Schema.Union([
  ReadCrawlSucceededPage,
  ReadCrawlFailedPage,
  ReadCrawlSkippedPage,
  ReadOtherCrawlPage
])

/**
 * A page of a Crawl, as a read of its pages gives one (`CrawlPage`), as a
 * client reads it: one that has not ended, one that ended, or one of a status
 * this client does not know, handed on with all it carried.
 */
export const ReadCrawlPage = Schema.Union([ReadNotEndedCrawlPage, ...ReadCrawlEndedPage.members])
export type ReadCrawlPage = typeof ReadCrawlPage.Type

/** A part of a Crawl's pages (`CrawlPart`), as a client reads it: its pages, each read openly, and its cursor. */
const ReadCrawlPart = Schema.Struct({
  kind: CrawlPart.fields.kind,
  pages: Schema.NonEmptyArray(ReadCrawlPage),
  next: Schema.optionalKey(ReadJobCursor)
})

/**
 * A page of a job of either kind this client knows, as a read of a job's
 * pages gives one: a Crawl's, which carries its depth, or a Batch's. As JSON
 * carries it, a Crawl's is tried first, so that its depth and its links are
 * written back with it.
 */
export const ReadJobPage = Schema.Union([ReadCrawlPage, ReadBatchPage])
export type ReadJobPage = typeof ReadJobPage.Type

/**
 * A part of the pages of a job of a kind this client does not know, as a
 * client hands it on: its kind, its pages, each read by what its status
 * says, its cursor to the next part, and the whole of what it carried, each
 * page's own fields among it.
 */
const OtherPart = Schema.Struct({
  kind: unknownBesides(JobKind.literals),
  pages: ReadBatchPart.fields.pages,
  next: ReadBatchPart.fields.next,
  payload: Schema.Record(Schema.String, Schema.Unknown)
})

/** Whether a value is a part's pages as the wire carries them, as a Batch's are read, its fields left as they are. */
const isWirePages = Schema.is(Schema.toEncoded(ReadBatchPart.fields.pages))

/** Whether a value is a part's cursor as the wire carries it. */
const isWireCursor = Schema.is(Schema.toEncoded(ReadJobCursor))

/**
 * A part of the pages of a job of a kind this client does not know, from a
 * newer Engine, read from the part as the wire has it, and written back so:
 * its pages and its cursor read as a Batch's are, so that a client goes on
 * through its parts, a part with no pages, or a cursor that is empty, being
 * malformed whatever its kind, and the whole of it handed on. Its pages and
 * its cursor are checked where they are, not read into new values, which
 * would leave out each page's own fields, so that the payload keeps them.
 */
const ReadOtherPart = Schema.StructWithRest(
  Schema.Struct({
    kind: Schema.String,
    pages: Schema.declare(isWirePages),
    next: Schema.optionalKey(Schema.declare(isWireCursor))
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
).pipe(
  Schema.decodeTo(
    OtherPart,
    SchemaTransformation.transform({
      decode: (part): typeof OtherPart.Encoded => ({
        kind: part.kind,
        pages: part.pages,
        ...(part.next === undefined ? {} : { next: part.next }),
        payload: part
      }),
      // Its pages as they came, their own fields among them, which reading them as a Batch's left out.
      encode: (part) => {
        const { next, pages } = part.payload
        return {
          ...part.payload,
          kind: part.kind,
          pages: isWirePages(pages) ? pages : part.pages,
          ...(isWireCursor(next) ? { next } : part.next === undefined ? {} : { next: part.next })
        }
      }
    })
  )
)

/**
 * The answer to a read of a part of a job's pages (`JobPartResponse`), as a
 * client reads it: a Batch's or a Crawl's, its pages, each read openly, and
 * the cursor to the part after it while more remain; or one of a job of a kind this client
 * does not know, handed on with all it carried, its pages and its cursor read
 * as a Batch's are. The number of pages a part holds is the Engine's to
 * bound, and is not checked here, as a newer Engine may hold more in one.
 */
export const ReadJobPartResponse = Schema.Struct({
  data: Schema.Union([ReadBatchPart, ReadCrawlPart, ReadOtherPart]),
  meta: RequestMeta
})
export type ReadJobPartResponse = typeof ReadJobPartResponse.Type

/** A Fetch of several URLs' result (`FetchUrlsResponse`), as a client reads it. */
export const ReadFetchUrlsResponse = Schema.Struct({
  data: Schema.Struct({ pages: Schema.NonEmptyArray(ReadEndedPage) }),
  meta: RequestMeta
})
export type ReadFetchUrlsResponse = typeof ReadFetchUrlsResponse.Type

/** A Batch (`Batch`), as a client reads it: its status open. */
const ReadBatch = Schema.Struct({ ...Batch.fields, status: openSet(JobStatus) })

/** The answer to a Batch's submission (`BatchResponse`), as a client reads it: its status open. */
export const ReadBatchResponse = Schema.Struct({ data: ReadBatch, meta: RequestMeta })
export type ReadBatchResponse = typeof ReadBatchResponse.Type

/** A Crawl (`Crawl`), as a client reads it: its status open. */
const ReadCrawl = Schema.Struct({
  ...Crawl.fields,
  status: openSet(JobStatus),
  // The most pages a Crawl takes is the Engine's to bound, as a newer Engine may take more.
  limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

/** The answer to a Crawl's submission (`CrawlResponse`), as a client reads it: its status open. */
export const ReadCrawlResponse = Schema.Struct({ data: ReadCrawl, meta: RequestMeta })
export type ReadCrawlResponse = typeof ReadCrawlResponse.Type

/** A job of a kind this client does not know, as a client hands it on: its kind, its id, and all it carried. */
const OtherJob = Schema.Struct({
  kind: unknownBesides(JobKind.literals),
  id: JobId,
  payload: Schema.Record(Schema.String, Schema.Unknown)
})

/**
 * A job of a kind this client does not know, from a newer Engine, read from
 * the job as the wire has it, and written back so: handed on with its kind,
 * its id and the whole of what it carried, its status among it, so that it
 * fails neither the read nor the cancel it came in.
 */
const ReadOtherJob = Schema.StructWithRest(Schema.Struct({ kind: Schema.String, id: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown)
]).pipe(
  Schema.decodeTo(
    OtherJob,
    SchemaTransformation.transform({
      decode: (job): { kind: string; id: string; payload: Readonly<Record<string, unknown>> } => ({
        kind: job.kind,
        id: job.id,
        payload: job
      }),
      encode: (job) => ({ ...job.payload, kind: job.kind, id: job.id })
    })
  )
)

/**
 * A job, as a read of it or its cancel gives one (`Job`), as a client reads
 * it: each kind the contract has, open where it can grow, or one of a kind
 * this client does not know, handed on with all it carried.
 */
export const ReadJob = Schema.Union([ReadBatch, ReadCrawl, ReadOtherJob])
export type ReadJob = typeof ReadJob.Type

/** The answer to a read of a job or to its cancel (`JobResponse`), as a client reads it. */
export const ReadJobResponse = Schema.Struct({ data: ReadJob, meta: RequestMeta })
export type ReadJobResponse = typeof ReadJobResponse.Type

/** A Batch, as the Effect client reads it. */
export type ReadBatch = typeof ReadBatch.Type

/** Whether `job`, a job as the Effect client reads it, is a Batch: with its pages' counts, typed. */
export const isBatch = (job: ReadJob): job is ReadBatch => job.kind === "batch"

/** A Crawl, as the Effect client reads it. */
export type ReadCrawl = typeof ReadCrawl.Type

/** Whether `job`, a job as the Effect client reads it, is a Crawl: with its pages' counts and its limit, typed. */
export const isCrawl = (job: ReadJob): job is ReadCrawl => job.kind === "crawl"

/** The contract's kinds of a Batch's events, each as its schema, in the order the contract gives them. */
const [PageEnded, BatchEnded, BatchWaiting, BatchResumed] = BatchEvent.members

/** The contract's kinds of a Crawl's events but its end, a `jobEnded`, in the order the contract gives them. */
const [CrawlPageEnded, CrawlWaiting, CrawlResumed] = CrawlEvent.members

/** Every kind of event the contract gives: a Batch's, a Crawl's, and the end of a job of any kind but a Batch. */
const eventTypes = [
  ...BatchEvent.members.map((member) => member.fields.type.literal),
  ...CrawlEvent.members.map((member) => member.fields.type.literal),
  JobEnded.fields.type.literal
]

/** A job's event of a kind this client does not know, as a client hands it on: its kind, its sequence and all it carried. */
const OtherEvent = Schema.Struct({
  type: unknownBesides(eventTypes),
  sequence: Schema.Natural,
  payload: Schema.Record(Schema.String, Schema.Unknown)
})

/**
 * A job's event of a kind this client does not know, from a newer Engine,
 * read from the event as the wire has it, and written back so: so that a
 * follower can read what it knows of it, or pass it on, and the stream goes
 * on.
 */
const ReadOtherEvent = Schema.StructWithRest(Schema.Struct({ type: Schema.String, sequence: Schema.Number }), [
  Schema.Record(Schema.String, Schema.Unknown)
]).pipe(
  Schema.decodeTo(
    OtherEvent,
    SchemaTransformation.transform({
      decode: (event): { type: string; sequence: number; payload: Readonly<Record<string, unknown>> } => ({
        type: event.type,
        sequence: event.sequence,
        payload: event
      }),
      encode: (event) => ({ ...event.payload, type: event.type, sequence: event.sequence })
    })
  )
)

/**
 * A step of a job's progress (`JobEvent`), as a client reads it: each kind
 * the contract has, a Batch's and a Crawl's, open where it can grow, a
 * Batch's `batchEnded` and the
 * `jobEnded` of a job of any other kind each of the statuses a job ends with
 * alone, and any other kind handed on.
 */
const ReadJobEvent = Schema.Union([
  Schema.Struct({ ...PageEnded.fields, page: ReadEndedPage }),
  Schema.Struct({ ...BatchEnded.fields, status: openWithin(BatchEnded.fields.status, JobStatus.literals) }),
  Schema.Struct({ ...BatchWaiting.fields, reason: openLiteral(BatchWaiting.fields.reason) }),
  BatchResumed,
  Schema.Struct({ ...CrawlPageEnded.fields, page: ReadCrawlEndedPage }),
  Schema.Struct({ ...CrawlWaiting.fields, reason: openLiteral(CrawlWaiting.fields.reason) }),
  CrawlResumed,
  Schema.Struct({ ...JobEnded.fields, status: openWithin(JobEnded.fields.status, JobStatus.literals) }),
  ReadOtherEvent
])

/** A job's event as its stream carries it (`JobEventResponse`), as a client reads it. */
export const ReadJobEventResponse = Schema.Struct({ data: ReadJobEvent, meta: RequestMeta })
export type ReadJobEventResponse = typeof ReadJobEventResponse.Type

/**
 * The answer to a read of a Site's Playbook (`PlaybookResponse`), as a
 * client reads it: the Mode its settings pin it to open, and a Mode a newer
 * Engine keeps a record of left out, as every field this client does not
 * know is.
 */
export const ReadPlaybookResponse = Schema.Struct({
  data: Schema.Struct({ ...Playbook.fields, pinnedMode: Schema.optionalKey(openWithin(ResolvedMode, Mode.literals)) }),
  meta: RequestMeta
})
export type ReadPlaybookResponse = typeof ReadPlaybookResponse.Type

/** The answer to a reset of a Site's Playbook (`PlaybookResetResponse`), as a client reads it: as the contract has it. */
export const ReadPlaybookResetResponse = PlaybookResetResponse
export type ReadPlaybookResetResponse = typeof ReadPlaybookResetResponse.Type

/**
 * How a results page was read (`SearchPageMeta`), as a client reads it: its
 * Verdict, its Mode and its Session's system open.
 */
const ReadSearchPageMeta = Schema.Struct({
  ...SearchPageMeta.fields,
  verdict: openWithin(SearchPageVerdict, Verdict.literals),
  mode: openWithin(ResolvedMode, Mode.literals),
  session: ReadSession
})

/**
 * A link a result shows under its own (`Sitelink`), as a client reads it:
 * its URL an `HttpUrl`, as a Fetch's are read (`ReadSearchResult`).
 */
const ReadSitelink = Schema.Struct({ ...Sitelink.fields, url: HttpUrl })

/**
 * One result of a Search (`SearchResult`), as a client reads it: its URL,
 * and each sitelink's, an `HttpUrl`, as a Fetch's URLs are read, and not
 * held to the form this runtime's URL parser writes, which the Engine holds
 * it to with its own parser: two runtimes' parsers can write one URL two
 * ways, as hosts in another script by different Unicode tables, and the
 * client's would then refuse the whole answer for it.
 */
const ReadSearchResult = Schema.Struct({
  ...SearchResult.fields,
  url: HttpUrl,
  sitelinks: Schema.optionalKey(Schema.NonEmptyArray(ReadSitelink))
})

/**
 * A Search's answer (`SearchResponse`), as a client reads it: the backend
 * that answered open, as are its pages' Verdicts, Modes and systems; each
 * result's URL read as a Fetch's are (`ReadSearchResult`); a result's field,
 * or an extra of the page, this client does not know left out, as every
 * field it does not know is; and as many results and pages as the Engine
 * gives, which are the Engine's to bound, as a newer Engine may give more.
 */
export const ReadSearchResponse = Schema.Struct({
  data: Schema.Struct({ ...SearchData.fields, results: Schema.Array(ReadSearchResult) }),
  meta: Schema.Struct({
    ...SearchMeta.fields,
    backend: openSet(SearchBackendName),
    pages: Schema.NonEmptyArray(ReadSearchPageMeta)
  })
})
export type ReadSearchResponse = typeof ReadSearchResponse.Type

/**
 * One URL a Map found (`MapUrl`), as a client reads it: its URL, and where
 * it was found, each an `HttpUrl`, as a Fetch's URLs are read, and not held
 * to the one form the Engine keeps a URL by, which its own URL parser
 * writes: two runtimes' parsers can write one URL two ways, and the
 * client's would then refuse the whole answer for it. How it was found is
 * open. A way the contract knows keeps its rule, where it was found given
 * exactly when it is not `start`, as the contract's `MapUrl` holds it; a
 * way it does not know, as a newer Engine may find a URL, is read with or
 * without where.
 */
const ReadMapUrl = Schema.Struct({
  ...MapUrl.fields,
  url: HttpUrl,
  foundBy: openSet(MapFoundBy),
  foundIn: Schema.optionalKey(HttpUrl)
}).check(
  Schema.makeFilter((entry) =>
    !MapFoundBy.literals.some((known) => known === entry.foundBy)
      || (entry.foundBy === "start") === (entry.foundIn === undefined)
      ? undefined
      : "Expected where the URL was found exactly when it was not the start URL"
  )
)

/**
 * A Map's answer (`MapResponse`), as a client reads it: each URL as
 * `ReadMapUrl` reads it; what ended the Map open; a field of a URL's entry,
 * or of the answer, this client does not know left out, as every field it
 * does not know is; and as many URLs, in the order the Engine gives them,
 * which are the Engine's to bound and order, as a newer Engine may give more.
 */
export const ReadMapResponse = Schema.Struct({
  data: Schema.Struct({ ...MapData.fields, urls: Schema.Array(ReadMapUrl), ended: openSet(MapEnd) }),
  meta: MapMeta
})
export type ReadMapResponse = typeof ReadMapResponse.Type
