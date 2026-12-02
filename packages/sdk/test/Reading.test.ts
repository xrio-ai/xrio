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
  MapEnd,
  MapFoundBy,
  MapMeta,
  Meta,
  metaOnlyAfterAttempts,
  Mode,
  PersonaOs,
  RequestMeta,
  ResolvedMode,
  Screenshot,
  SearchBackendName,
  SearchData,
  SearchMeta,
  SearchPageMeta,
  SearchPageVerdict,
  SearchResponse,
  SearchResult,
  Sitelink,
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
  ReadJobResponse,
  ReadMapResponse,
  ReadSearchResponse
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

/** A sitemap's date in one of two of the forms it writes, so that the property draws valid ones without searching. */
const FewDates = Schema.optionalKey(Schema.Literals(["2026", "2026-11-30T09:15:00.5+00:00"]))

/**
 * A Map's answer of one to three of the contract's URLs, each and where it
 * was found one `PageUrl` gives, where it was found given exactly when it was
 * not the start URL, as the contract holds it.
 */
const FewUrlsResponse = Schema.Struct({
  data: Schema.Struct({
    urls: Schema.NonEmptyArray(
      Schema.Union([
        Schema.Struct({ url: PageUrl, foundBy: Schema.Literal("start"), lastModified: FewDates }),
        Schema.Struct({
          url: PageUrl,
          foundBy: Schema.Literals(MapFoundBy.literals.filter((foundBy) => foundBy !== "start")),
          foundIn: PageUrl,
          lastModified: FewDates
        })
      ])
    ).check(Schema.isMaxLength(3)),
    ended: MapEnd
  }),
  meta: MapMeta
})

/** Whether a client reads a Map's answer whose one URL, `https://example.com/a`, has the fields `entry` adds. */
const readsMapEntry = (entry: Readonly<Record<string, string>>) =>
  Exit.isSuccess(
    Schema.decodeUnknownExit(ReadMapResponse)({
      data: { urls: [{ url: "https://example.com/a", ...entry }], ended: "complete" },
      meta: { requestId: "r1", sitemaps: 0, pages: 1, timingsMs: { total: 12 }, cost: { bytes: 100, browserMs: 0 } }
    })
  )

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

/**
 * A Search's answer of up to three of the contract's results and pages,
 * each result's and sitelink's URL one `PageUrl` gives, both in the form a
 * URL parser writes, as the contract holds them.
 */
const FewResultsResponse = Schema.Struct({
  data: Schema.Struct({
    ...SearchData.fields,
    results: Schema.Array(
      Schema.Struct({
        ...SearchResult.fields,
        url: PageUrl,
        sitelinks: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ ...Sitelink.fields, url: PageUrl })))
      })
    ).check(Schema.isMaxLength(3))
  }),
  meta: Schema.Struct({
    ...SearchMeta.fields,
    pages: Schema.NonEmptyArray(SearchPageMeta).check(Schema.isMaxLength(3))
  })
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
    "takes a Search Backend's name outside the contract's",
    FewResultsResponse,
    ReadSearchResponse,
    ["meta", "backend"],
    SearchBackendName.literals,
    SearchBackendName.literals,
    30
  )
  itOpens(
    "takes a results page's Verdict outside the contract's, and refuses one a Search never answers from",
    FewResultsResponse,
    ReadSearchResponse,
    ["meta", "pages", 0, "verdict"],
    Verdict.literals,
    SearchPageVerdict.literals,
    30
  )
  itOpens(
    "takes a results page's Mode outside the contract's, and refuses `auto` there",
    FewResultsResponse,
    ReadSearchResponse,
    ["meta", "pages", 0, "mode"],
    Mode.literals,
    ResolvedMode.literals,
    30
  )
  itOpens(
    "takes a results page's Session's system outside the contract's",
    FewResultsResponse,
    ReadSearchResponse,
    ["meta", "pages", 0, "session", "os"],
    PersonaOs.literals,
    PersonaOs.literals,
    30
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
  itOpens(
    "takes how a Map found a URL outside the contract's",
    FewUrlsResponse,
    ReadMapResponse,
    ["data", "urls", 0, "foundBy"],
    MapFoundBy.literals,
    MapFoundBy.literals,
    30
  )
  itOpens(
    "takes what ended a Map outside the contract's",
    FewUrlsResponse,
    ReadMapResponse,
    ["data", "ended"],
    MapEnd.literals,
    MapEnd.literals,
    30
  )
  it.prop(
    "reads a Map's answer, field for field",
    [FewUrlsResponse],
    ([value]) => readsAll(FewUrlsResponse, ReadMapResponse)(value),
    { arbitrary: { runs: 50 } }
  )
  it("reads a Map's http URLs in a form another URL parser may write, as a Fetch's", () => {
    // Neither is written as this runtime's parser writes it, which the contract holds the Engine's own answer to.
    const answer = {
      data: {
        urls: [{ url: "https://EXAMPLE.com", foundBy: "link", foundIn: "https://example.com:443/about" }],
        ended: "complete"
      },
      meta: { requestId: "r1", sitemaps: 0, pages: 1, timingsMs: { total: 12 }, cost: { bytes: 100, browserMs: 0 } }
    }
    const read = Schema.decodeUnknownExit(ReadMapResponse)(answer)
    assert.isTrue(Exit.isSuccess(read), Exit.isFailure(read) ? String(read.cause) : "")
    if (Exit.isSuccess(read)) {
      assert.deepStrictEqual(JSON.parse(JSON.stringify(Schema.encodeUnknownSync(ReadMapResponse)(read.value))), answer)
    }
    const notHttp = { ...answer, data: { ...answer.data, urls: [{ url: "ftp://example.com/", foundBy: "start" }] } }
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(ReadMapResponse)(notHttp)))
  })
  it("holds a way of finding a URL it knows to where it was found, as the contract does, and reads another either way", () => {
    const where = { foundIn: "https://example.com/s.xml" }
    for (const foundBy of MapFoundBy.literals) {
      assert.strictEqual(readsMapEntry({ foundBy }), foundBy === "start", foundBy)
      assert.strictEqual(readsMapEntry({ foundBy, ...where }), foundBy !== "start", foundBy)
    }
    assert.isTrue(readsMapEntry({ foundBy: "feed" }))
    assert.isTrue(readsMapEntry({ foundBy: "feed", ...where }))
  })
  it.prop(
    "reads every Search's answer",
    [FewResultsResponse],
    ([value]) => readsAll(SearchResponse, ReadSearchResponse)(value),
    { arbitrary: { runs: 50 } }
  )
  it("reads a result's and a sitelink's http URL in a form another URL parser may write, as a Fetch's", () => {
    // Neither is written as this runtime's parser writes it, which the contract holds the Engine's own answer to: a
    // host in upper case with no `/` after it, and a default port. An older or newer runtime's parser may write a
    // URL so, and one result of it would otherwise lose the client the whole answer.
    const answer = {
      data: {
        results: [{
          position: 1,
          url: "https://EXAMPLE.com",
          title: "Example",
          sitelinks: [{ title: "About", url: "https://example.com:443/about" }]
        }],
        peopleAlsoAsk: [],
        relatedSearches: []
      },
      meta: {
        requestId: "r1",
        backend: "bing",
        pages: [{ status: 200, verdict: "ok", mode: "headless", session: { id: "s1", os: "windows" }, attempts: 1 }],
        timingsMs: { total: 12 },
        cost: { bytes: 100, browserMs: 0 }
      }
    }
    const read = Schema.decodeUnknownExit(ReadSearchResponse)(answer)
    assert.isTrue(Exit.isSuccess(read), Exit.isFailure(read) ? String(read.cause) : "")
    if (Exit.isSuccess(read)) {
      const written: unknown = JSON.parse(JSON.stringify(Schema.encodeUnknownSync(ReadSearchResponse)(read.value)))
      assert.deepStrictEqual(written, answer)
    }
    // A URL that is no http or https URL is still refused, as a Fetch's is.
    const notHttp = {
      ...answer,
      data: { ...answer.data, results: [{ ...answer.data.results[0], url: "ftp://example.com/" }] }
    }
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(ReadSearchResponse)(notHttp)))
  })
})
