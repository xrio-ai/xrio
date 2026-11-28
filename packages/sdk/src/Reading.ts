// SPDX-License-Identifier: MIT
/**
 * The contract's answers as a client reads them, so that a newer Engine does
 * not break an older client. Each schema here is made from the contract's
 * own, field for field and member for member, but where the contract can
 * grow by a value: a Verdict, a Mode, a system, a job's or a page's status, a
 * Batch's reason to wait, a Screenshot's media type, a health's status, an
 * error's type and an event's kind may each be one this client does not
 * know, which it reads as the wire's own text, marked `UnknownValue`. A value the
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
import {
  Batch,
  BatchEvent,
  BatchPage,
  Blocked,
  BlockVerdict,
  carriesMeta,
  ErrorReport,
  ErrorType,
  FailedPage,
  FailureMeta,
  FetchData,
  HealthResponse,
  HttpUrl,
  JobStatus,
  Meta,
  Mode,
  PersonaOs,
  Playbook,
  PlaybookResetResponse,
  RequestMeta,
  ResolvedMode,
  Screenshot,
  SucceededPage,
  Verdict
} from "@xrio/contract"
import { type Brand, Schema, SchemaTransformation } from "effect"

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
  session: ReadSession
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

/** A page whose status this client does not know, as a client hands it on: its URL, that status, and all it carried. */
const OtherPage = Schema.Struct({
  url: HttpUrl,
  status: unknownBesides(pageStatuses),
  payload: Schema.Record(Schema.String, Schema.Unknown)
})

/**
 * A page whose status this client does not know, from a newer Engine, read
 * from the page as the wire has it, and written back so: handed on with its
 * URL, its status and the whole of what it carried, so that it fails neither
 * the answer nor the event it came in.
 */
const ReadOtherPage = Schema.StructWithRest(Schema.Struct({ url: Schema.String, status: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown)
]).pipe(
  Schema.decodeTo(
    OtherPage,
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
 * A cursor to a part of a Batch's pages, as a client reads one and sends
 * one: the Engine's opaque text, any that is not empty and is well formed,
 * which a URL can carry, not by the contract's form of today's cursors.
 */
export const ReadBatchCursor = Schema.NonEmptyString.check(wellFormed())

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

/** Whether `page`, a page of a Batch as the Effect client reads it, succeeded: with its content, typed. */
export const isSucceededPage = (page: ReadBatchPage): page is ReadSucceededPage =>
  page.status === "succeeded" && "data" in page

/** Whether `page`, a page of a Batch as the Effect client reads it, failed: with its error, typed. */
export const isFailedPage = (page: ReadBatchPage): page is ReadFailedPage => page.status === "failed" && "error" in page

/**
 * The answer to a read of a part of a Batch's pages (`BatchPartResponse`),
 * as a client reads it: its pages, each read openly, and the cursor to the
 * part after it while more remain. The number of pages a part holds is the
 * Engine's to bound, and is not checked here, as a newer Engine may hold
 * more in one.
 */
export const ReadBatchPartResponse = Schema.Struct({
  data: Schema.Struct({
    pages: Schema.NonEmptyArray(ReadBatchPage),
    // The cursor to the next part, to be handed back unchanged.
    next: Schema.optionalKey(ReadBatchCursor)
  }),
  meta: RequestMeta
})
export type ReadBatchPartResponse = typeof ReadBatchPartResponse.Type

/** A Fetch of several URLs' result (`FetchUrlsResponse`), as a client reads it. */
export const ReadFetchUrlsResponse = Schema.Struct({
  data: Schema.Struct({ pages: Schema.NonEmptyArray(ReadEndedPage) }),
  meta: RequestMeta
})
export type ReadFetchUrlsResponse = typeof ReadFetchUrlsResponse.Type

/** The answer to a request about a Batch (`BatchResponse`), as a client reads it: its status open. */
export const ReadBatchResponse = Schema.Struct({
  data: Schema.Struct({ ...Batch.fields, status: openSet(JobStatus) }),
  meta: RequestMeta
})
export type ReadBatchResponse = typeof ReadBatchResponse.Type

/** The contract's kinds of a Batch's events, each as its schema, in the order the contract gives them. */
const [PageEnded, BatchEnded, BatchWaiting, BatchResumed] = BatchEvent.members

/** A Batch's event of a kind this client does not know, as a client hands it on: its kind, its sequence and all it carried. */
const OtherEvent = Schema.Struct({
  type: unknownBesides(BatchEvent.members.map((member) => member.fields.type.literal)),
  sequence: Schema.Natural,
  payload: Schema.Record(Schema.String, Schema.Unknown)
})

/**
 * A Batch's event of a kind this client does not know, from a newer Engine,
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
 * A step of a Batch's progress (`BatchEvent`), as a client reads it: each
 * kind the contract has, open where it can grow, its `batchEnded` of the
 * statuses a Batch ends with alone, and any other kind handed on.
 */
const ReadBatchEvent = Schema.Union([
  Schema.Struct({ ...PageEnded.fields, page: ReadEndedPage }),
  Schema.Struct({ ...BatchEnded.fields, status: openWithin(BatchEnded.fields.status, JobStatus.literals) }),
  Schema.Struct({ ...BatchWaiting.fields, reason: openLiteral(BatchWaiting.fields.reason) }),
  BatchResumed,
  ReadOtherEvent
])

/** A Batch's event as its stream carries it (`BatchEventResponse`), as a client reads it. */
export const ReadBatchEventResponse = Schema.Struct({ data: ReadBatchEvent, meta: RequestMeta })
export type ReadBatchEventResponse = typeof ReadBatchEventResponse.Type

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
