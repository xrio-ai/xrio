// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import {
  BatchEvent,
  BatchPage,
  BatchPart,
  BatchResponse,
  Blocked,
  BlockVerdict,
  ErrorBody,
  ErrorType,
  FailedPage,
  FailureMeta,
  FetchData,
  FetchResponse,
  FetchUrlsResponse,
  HealthResponse,
  JobEnded,
  JobEvent,
  JobEventResponse,
  JobKind,
  JobPartResponse,
  JobResponse,
  JobStatus,
  Meta,
  metaOnlyAfterAttempts,
  Mode,
  PersonaOs,
  RequestMeta,
  ResolvedMode,
  Screenshot,
  SucceededPage,
  Verdict
} from "@xrio/contract"
import { Exit, Schema } from "effect"
import {
  ReadBatchEventResponse,
  ReadBatchPartResponse,
  ReadBatchResponse,
  ReadBlockedDetails,
  ReadErrorBody,
  ReadFailureMeta,
  ReadFetchResponse,
  ReadFetchUrlsResponse,
  ReadHealthResponse,
  ReadJobResponse
} from "../src/Reading.ts"

/** Whether every answer `strict` takes, as JSON carries it, `read` takes too: so that reading openly refuses nothing the contract gives. */
const readsAll = <S extends Schema.Top & { readonly EncodingServices: never }>(
  strict: S,
  read: Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never }
) => {
  const encode = Schema.encodeSync(strict)
  const decode = Schema.decodeUnknownExit(read)
  const encodeRead = Schema.encodeUnknownSync(read)
  return (value: S["Type"]) => {
    const json: unknown = JSON.parse(JSON.stringify(encode(value)))
    const exit = decode(json)
    assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(exit.cause) : "")
    // Field for field: what it reads, written back, is what the contract gave.
    if (Exit.isSuccess(exit)) assert.deepStrictEqual(JSON.parse(JSON.stringify(encodeRead(exit.value))), json)
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null

/** `json` with the value at `path`, through objects' fields and arrays' places, made `value`. */
const withAt = (json: unknown, path: ReadonlyArray<string | number>, value: string): unknown => {
  const [head, ...rest] = path
  if (head === undefined) return value
  if (Array.isArray(json)) {
    return json.map((each: unknown, place) => place === head ? withAt(each, rest, value) : each)
  }
  return isRecord(json) ? { ...json, [head]: withAt(json[head], rest, value) } : json
}

/**
 * Text to put where the contract takes the values `taken` of a set,
 * `every`: one of the set it does not take there, or text that is none of
 * the set's, as a newer Engine may give.
 */
const textsAt = (every: ReadonlyArray<string>, taken: ReadonlyArray<string>) => {
  const other = Schema.String.check(
    Schema.makeFilter((text: string) => every.includes(text) ? "Expected text outside the set" : undefined)
  )
  const refused = every.filter((value) => !taken.includes(value))
  return refused.length === 0 ? other : Schema.Union([Schema.Literals(refused), other])
}

/**
 * Whether, at `path` in an answer `strict` gives, as JSON carries it,
 * `read` refuses each value of the set `every` that the contract does not
 * take there, as not one of a newer Engine's, `taken` being those it takes,
 * and takes any text that is none of the set's, writing it back as the wire
 * had it.
 */
const opensAt = <S extends Schema.Top & { readonly EncodingServices: never }>(
  strict: S,
  read: Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never },
  path: ReadonlyArray<string | number>,
  every: ReadonlyArray<string>,
  taken: ReadonlyArray<string>
) => {
  const encode = Schema.encodeSync(strict)
  const decode = Schema.decodeUnknownExit(read)
  const encodeRead = Schema.encodeUnknownSync(read)
  return (value: S["Type"], text: string) => {
    const json = withAt(JSON.parse(JSON.stringify(encode(value))), path, text)
    const exit = decode(json)
    if (every.includes(text) && !taken.includes(text)) {
      assert.isTrue(Exit.isFailure(exit), `Expected ${text} refused at ${path.join(".")}`)
      return
    }
    assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(exit.cause) : "")
    if (Exit.isSuccess(exit)) assert.deepStrictEqual(JSON.parse(JSON.stringify(encodeRead(exit.value))), json)
  }
}

/** Every status the contract gives a page. */
const pageStatuses = BatchPage.members.flatMap((member) => {
  const { status } = member.fields
  return "literals" in status ? status.literals : [status.literal]
})

/** A page's URL, one of a few: text made at random is almost never a URL, and its page would be discarded. */
const PageUrl = Schema.Literals(["https://example.com/", "http://127.0.0.1:8080/a?b=c"]).pipe(Schema.brand("HttpUrl"))

/** A Fetch of several URLs' result, of up to three of the contract's pages, each of a URL `PageUrl` gives. */
const FewPagesResponse = Schema.Struct({
  data: Schema.Struct({
    pages: Schema.NonEmptyArray(
      Schema.Union([
        Schema.Struct({ ...SucceededPage.fields, url: PageUrl }),
        Schema.Struct({ ...FailedPage.fields, url: PageUrl }).check(metaOnlyAfterAttempts())
      ])
    ).check(Schema.isMaxLength(3))
  }),
  meta: RequestMeta
})

/** A part of a Batch's pages, of up to three of the contract's pages of every kind, each of a URL `PageUrl` gives. */
const FewPagesPart = Schema.Struct({
  data: Schema.Struct({
    kind: BatchPart.fields.kind,
    pages: Schema.NonEmptyArray(
      Schema.Union([
        Schema.Struct({ ...BatchPage.members[0].fields, url: PageUrl }),
        Schema.Struct({ ...SucceededPage.fields, url: PageUrl }),
        Schema.Struct({ ...FailedPage.fields, url: PageUrl }).check(metaOnlyAfterAttempts())
      ])
    ).check(Schema.isMaxLength(3)),
    next: BatchPart.fields.next
  }),
  meta: RequestMeta
})

/** The statuses of a page that has ended. */
const endedStatuses = ["succeeded", "failed"]

const [, BatchEnded, BatchWaiting] = BatchEvent.members
const BatchEndedResponse = Schema.Struct({ data: BatchEnded, meta: RequestMeta })
const BatchWaitingResponse = Schema.Struct({ data: BatchWaiting, meta: RequestMeta })
const JobEndedResponse = Schema.Struct({ data: JobEnded, meta: RequestMeta })

/** Every kind of a job's event the contract has: a Batch's, and the end of a job of any other kind. */
const eventKinds = JobEvent.members.map((member) => member.fields.type.literal)

/** A Fetch's result with a Screenshot, of the contract's own fields. */
const ScreenshotResponse = Schema.Struct({
  data: Schema.Struct({ ...FetchData.fields, screenshot: Screenshot }),
  meta: Meta
})
const BlockedDetails = Schema.Struct({
  verdict: BlockVerdict,
  status: Blocked.fields.status,
  attempts: Blocked.fields.attempts
})

/**
 * A property that, at `path` in every answer `strict` gives, `read` reads
 * the set `every` openly, taking only `taken` of it there (`opensAt`).
 */
const itOpens = (
  name: string,
  strict: Schema.Top & { readonly EncodingServices: never },
  read: Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never },
  path: ReadonlyArray<string | number>,
  every: ReadonlyArray<string>,
  taken: ReadonlyArray<string>,
  runs: number
) => {
  const check = opensAt(strict, read, path, every, taken)
  it.prop(name, [strict, textsAt(every, taken)], ([value, text]) => check(value, text), { arbitrary: { runs } })
}

describe("A client's reading of a set the contract can grow", () => {
  itOpens(
    "takes a result's Verdict outside the contract's",
    FetchResponse,
    ReadFetchResponse,
    ["meta", "verdict"],
    Verdict.literals,
    Verdict.literals,
    30
  )
  itOpens(
    "takes a result's Mode outside the contract's, and refuses `auto` there",
    FetchResponse,
    ReadFetchResponse,
    ["meta", "mode"],
    Mode.literals,
    ResolvedMode.literals,
    30
  )
  itOpens(
    "takes a Session's system outside the contract's",
    FetchResponse,
    ReadFetchResponse,
    ["meta", "session", "os"],
    PersonaOs.literals,
    PersonaOs.literals,
    30
  )
  itOpens(
    "takes an error's type outside the contract's",
    ErrorBody,
    ReadErrorBody,
    ["error", "type"],
    ErrorType.literals,
    ErrorType.literals,
    50
  )
  itOpens(
    "takes a Block's Verdict outside the contract's, and refuses one that is no Block's",
    BlockedDetails,
    ReadBlockedDetails,
    ["verdict"],
    Verdict.literals,
    BlockVerdict.literals,
    100
  )
  itOpens(
    "takes a Batch's status outside the contract's",
    BatchResponse,
    ReadBatchResponse,
    ["data", "status"],
    JobStatus.literals,
    JobStatus.literals,
    100
  )
  itOpens(
    "takes the status a Batch ends with outside the contract's, and refuses one no Batch ends with",
    BatchEndedResponse,
    ReadBatchEventResponse,
    ["data", "status"],
    JobStatus.literals,
    BatchEnded.fields.status.literals,
    100
  )
  itOpens(
    "takes the status a job of a kind other than Batch ends with outside the contract's, and refuses one no job ends with",
    JobEndedResponse,
    ReadBatchEventResponse,
    ["data", "status"],
    JobStatus.literals,
    JobEnded.fields.status.literals,
    100
  )
  itOpens(
    "takes a job's kind outside the contract's, handed on with all it carried, in a read or a cancel",
    JobResponse,
    ReadJobResponse,
    ["data", "kind"],
    JobKind.literals,
    JobKind.literals,
    100
  )
  itOpens(
    "takes a job's kind outside the contract's in a part of its pages, which reads its pages as ever",
    FewPagesPart,
    ReadBatchPartResponse,
    ["data", "kind"],
    JobKind.literals,
    JobKind.literals,
    20
  )
  itOpens(
    "takes an ended page's status outside the contract's, and refuses one of a page that has not ended",
    FewPagesResponse,
    ReadFetchUrlsResponse,
    ["data", "pages", 0, "status"],
    pageStatuses,
    endedStatuses,
    20
  )
  itOpens(
    "takes an error's Mode outside the contract's, and refuses `auto` there",
    FailureMeta,
    ReadFailureMeta,
    ["mode"],
    Mode.literals,
    ResolvedMode.literals,
    50
  )
  itOpens(
    "takes a Screenshot's media type outside the contract's",
    ScreenshotResponse,
    ReadFetchResponse,
    ["data", "screenshot", "mediaType"],
    [Screenshot.fields.mediaType.literal],
    [Screenshot.fields.mediaType.literal],
    30
  )
  itOpens(
    "takes a health's status outside the contract's",
    HealthResponse,
    ReadHealthResponse,
    ["data", "status"],
    [HealthResponse.fields.data.fields.status.literal],
    [HealthResponse.fields.data.fields.status.literal],
    100
  )
  itOpens(
    "takes a Batch's reason to wait outside the contract's",
    BatchWaitingResponse,
    ReadBatchEventResponse,
    ["data", "reason"],
    [BatchWaiting.fields.reason.literal],
    [BatchWaiting.fields.reason.literal],
    100
  )
  itOpens(
    "takes an event's kind outside the contract's, handed on with all it carried",
    JobEventResponse,
    ReadBatchEventResponse,
    ["data", "type"],
    eventKinds,
    eventKinds,
    100
  )
  itOpens(
    "takes a Batch's page's status outside the contract's, in a part of its pages",
    FewPagesPart,
    ReadBatchPartResponse,
    ["data", "pages", 0, "status"],
    pageStatuses,
    pageStatuses,
    20
  )
})

describe("A client's reading of the contract's answers", () => {
  it.prop(
    "reads every Fetch's result the contract gives",
    [FetchResponse],
    ([value]) => readsAll(FetchResponse, ReadFetchResponse)(value),
    { arbitrary: { runs: 50 } }
  )
  it.prop(
    "reads every answer to a health request",
    [HealthResponse],
    ([value]) => readsAll(HealthResponse, ReadHealthResponse)(value)
  )
  it.prop("reads every Batch", [BatchResponse], ([value]) => readsAll(BatchResponse, ReadBatchResponse)(value), {
    arbitrary: { runs: 100 }
  })
  it.prop(
    "reads every job the contract gives, read or cancelled",
    [JobResponse],
    ([value]) => readsAll(JobResponse, ReadJobResponse)(value),
    { arbitrary: { runs: 100 } }
  )
  it.prop(
    "reads every event of a job",
    [JobEventResponse],
    ([value]) => readsAll(JobEventResponse, ReadBatchEventResponse)(value),
    { arbitrary: { runs: 100 } }
  )
  it.prop(
    "reads every Fetch of several URLs' result",
    [FewPagesResponse],
    ([value]) => readsAll(FetchUrlsResponse, ReadFetchUrlsResponse)(value),
    { arbitrary: { runs: 20 } }
  )
  it("refuses a `meta` beside an error that never carries one, alone or on a page, as the contract does", () => {
    const error = { type: "forbidden_target", message: "m", retryable: false, details: { url: "http://10.0.0.1/" } }
    const meta = { mode: "http", attempts: 1, timingsMs: { total: 1 }, cost: { bytes: 0, browserMs: 0 } }
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(ReadErrorBody)({ error, meta })))
    const page = { url: "https://example.com/", status: "failed", error, meta }
    const answer = { data: { pages: [page] }, meta: { requestId: "r1" } }
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(ReadFetchUrlsResponse)(answer)))
    // Beside an error of a type this client does not know, it may be a newer Engine's.
    assert.isTrue(
      Exit.isSuccess(Schema.decodeUnknownExit(ReadErrorBody)({ error: { ...error, type: "quota_exceeded" }, meta }))
    )
  })
  it.prop(
    "reads every part of a job's pages",
    [FewPagesPart],
    ([value]) => readsAll(JobPartResponse, ReadBatchPartResponse)(value),
    { arbitrary: { runs: 30 } }
  )
  it.prop("reads every error's body", [ErrorBody], ([value]) => readsAll(ErrorBody, ReadErrorBody)(value), {
    arbitrary: { runs: 100 }
  })
})
