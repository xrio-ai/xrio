// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { exportedAt, isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { Effect, Layer, Schema } from "effect"
import { execFileSync } from "node:child_process"
import type { IncomingMessage, ServerResponse } from "node:http"
import { BatchPartResponse, ErrorBody, maxFetchUrls } from "xrio-contract"
import { isSucceededPage, ReadJobPartResponse, ReadJobResponse } from "xrio-sdk/effect"
import { EngineConnection, EngineNotReached } from "../src/EngineConnection.ts"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import { idleEngine } from "./IdleEngine.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { key, listenerEngine, listening } from "./RestClient.ts"
import { fetched, standIn } from "./StandInEngine.ts"
import { xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

// A part as the contract has it, which today's Engine answers with.
const readPart = Schema.decodeUnknownEffect(Schema.fromJsonString(BatchPartResponse))
// Read as a client reads one, so that a newer Engine's cursor, the Engine's opaque text, reads as it is.
const readOpenPart = Schema.decodeUnknownEffect(Schema.fromJsonString(ReadJobPartResponse))
const readError = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))
// A job as the Engine queued it, of either kind, read for its id.
const readQueued = Schema.decodeUnknownEffect(Schema.fromJsonString(ReadJobResponse))

/** The words a POSIX shell reads `text` as, as a command line's arguments. */
const shellWords = (text: string) =>
  execFileSync("sh", ["-c", `printf '%s\\0' ${text}`], { encoding: "utf8" }).split("\0").slice(0, -1)

/** A newer Engine's cursors to its parts, each by the job it is of, as a shell and the command line read them. */
const opaqueCursors = { dashed: "-abc", quoted: "it's", control: "a\u001bb" } as const

/** The traces a collector received, as `exportedAt` gives them, each span whole. */
const readTraces = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({
  resourceSpans: Schema.Array(Schema.Struct({
    scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }))
  }))
}))))

/** The client span's kind, as OTLP's JSON writes it. */
const clientKind = 3

/**
 * The spans of the command's own in the traces a collector received, as
 * `exportedAt` gives them: every span but the SDK's, its calls', named
 * `Calls.`, and its requests', of the client's kind.
 */
const commandsSpansIn = (traces: string) =>
  readTraces(traces).flatMap((sent) =>
    sent.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
  ).filter((span) =>
    typeof span["name"] === "string" && !span["name"].startsWith("Calls.") && span["kind"] !== clientKind
  )

/** The cursor the line on standard error names, after a part of a Batch's pages that more pages follow. */
const cursorTold = (stderr: string) =>
  /^xrio: more pages follow: in place of any --cursor it has, and before any --, run this command again with --cursor=(\S+)\n$/
    .exec(
      stderr
    )?.[1]

/**
 * How a stand-in of an Engine answers, by the request's method and path, a
 * part's read by its cursor decoded, and a follow by its `Last-Event-ID`,
 * with what an Engine whose queue runs no page cannot give: a job's pages
 * with their content, a newer Engine's cursors, a Batch's events before its
 * end, a follow its Engine cuts short, and an error under an id of the
 * stand-in's own.
 */
const standInAnswer = (request: IncomingMessage, response: ServerResponse) => {
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" })
    response.end(JSON.stringify(body))
  }
  // An event of a follow, as the Engine streams one: its number, its type, and its envelope under `requestId`.
  const sendEvent = (
    data: { readonly type: string; readonly sequence: number; readonly [field: string]: unknown },
    requestId: string
  ) =>
    response.write(
      `id: ${data.sequence}\nevent: ${data.type}\ndata: ${JSON.stringify({ data, meta: { requestId } })}\n\n`
    )
  // A part of one queued page, and `next` to the part after it.
  const firstPart = (next: string) =>
    json(200, {
      data: { kind: "batch", pages: [{ url: "https://a.test/", status: "queued" }], next },
      meta: { requestId: "the part's request" }
    })
  // Read as a server reads a request: its path, and its cursor decoded, however the client wrote it.
  const url = new URL(request.url ?? "/", "http://stand-in")
  const cursor = url.searchParams.get("cursor")
  const nextCursors: Readonly<Record<string, string>> = {
    "/v1/jobs/done/pages": "page?from=2",
    "/v1/jobs/dashed/pages": opaqueCursors.dashed,
    "/v1/jobs/quoted/pages": opaqueCursors.quoted
  }
  if (request.method === "GET" && url.pathname === "/v1/jobs/resumable/events") {
    // Three events, of which it sends those after the one `Last-Event-ID` names, as an Engine resumes a follow of a
    // Batch that has not ended.
    const after = Number(request.headers["last-event-id"] ?? 0)
    const events = [
      { type: "batchWaiting", sequence: 1, reason: "storage" },
      { type: "batchResumed", sequence: 2 },
      { type: "batchEnded", sequence: 3, status: "completed" }
    ]
    response.writeHead(200, { "content-type": "text/event-stream" })
    for (const data of events.filter((event) => event.sequence > after)) sendEvent(data, "the follow's request")
    return response.end()
  }
  if (request.method === "GET" && cursor !== null && nextCursors[url.pathname] === cursor) {
    return json(200, {
      data: { kind: "batch", pages: [{ url: "https://a.test/2", status: "queued" }] },
      meta: { requestId: "the next part's request" }
    })
  }
  switch (`${request.method} ${request.url}`) {
    case "GET /v1/jobs/j7":
      return json(200, { data: survey, meta: { requestId: "the read's request" } })
    case "DELETE /v1/jobs/j7":
      return json(200, { data: { ...survey, status: "cancelled" }, meta: { requestId: "the cancel's request" } })
    case "GET /v1/jobs/j7/events":
      // An event of a kind this xrio does not know, then the end every kind but a Batch gives, then the stream's end.
      response.writeHead(200, { "content-type": "text/event-stream" })
      sendEvent({ type: "pagesFound", sequence: 1, found: 4 }, "the follow's request")
      sendEvent({ type: "jobEnded", kind: "survey", sequence: 2, status: "completed" }, "the follow's request")
      return response.end()
    case "GET /v1/jobs/c4":
      return json(200, { data: crawl, meta: { requestId: "the read's request" } })
    case "GET /v1/jobs/c4/events":
      // A Crawl's page skipped as it redirected, then the jobEnded a Crawl ends with.
      response.writeHead(200, { "content-type": "text/event-stream" })
      sendEvent({
        type: "crawlPageEnded",
        sequence: 1,
        position: 0,
        page: {
          url: "https://a.test/",
          status: "skipped",
          depth: 0,
          reason: "redirected",
          redirectedTo: "https://a.test/home",
          links: { found: 1, added: 1, dropped: 0 }
        }
      }, "the follow's request")
      sendEvent({ type: "jobEnded", kind: "crawl", sequence: 2, status: "completed" }, "the follow's request")
      return response.end()
    case "GET /v1/jobs/done/pages":
      // A cursor a newer Engine may write, which reads as a path with a query: the Engine's opaque text all the same.
      return json(200, {
        data: {
          kind: "batch",
          pages: [{ url: "https://a.test/", status: "succeeded", data: fetched.data, meta: fetched.meta }],
          next: "page?from=2"
        },
        meta: { requestId: "the part's request" }
      })
    case "GET /v1/jobs/dashed/pages":
      return firstPart(opaqueCursors.dashed)
    case "GET /v1/jobs/quoted/pages":
      return firstPart(opaqueCursors.quoted)
    case "GET /v1/jobs/control/pages":
      return firstPart(opaqueCursors.control)
    case "GET /v1/jobs/cut/events":
      // One event, then the end of the stream, though the Batch has not ended.
      response.writeHead(200, { "content-type": "text/event-stream" })
      sendEvent({ type: "batchWaiting", sequence: 1, reason: "storage" }, "the follow's request")
      return response.end()
    default:
      return json(404, {
        error: { type: "not_found", message: "No such job", retryable: false, requestId: "the Engine's request" }
      })
  }
}

/** A Crawl that has ended, as the Engine gives it. */
const crawl = {
  kind: "crawl",
  id: "c4",
  status: "completed",
  submittedAt: "2026-12-02T06:00:00.000Z",
  endedAt: "2026-12-02T06:01:00.000Z",
  expiresAt: "2026-12-09T06:01:00.000Z",
  limit: 100,
  pages: { total: 3, queued: 0, running: 0, succeeded: 1, failed: 1, skipped: 1, cancelled: 0 },
  dropped: 0
}

/** A job of a kind this xrio does not know, as a newer Engine gives it, with fields of its own kind. */
const survey = { kind: "survey", id: "j7", status: "running", found: 12, rules: { depth: 2 } }

/** The stand-in on 127.0.0.1, closed with the scope, as the Engine `xrio` is given. */
const batchStandIn = Effect.map(standIn(standInAnswer), ({ url }) => ({ url, key }))

describe("xrio job, through an Engine's REST API", () => {
  // An Engine whose job queue runs no page, so that a Batch stays queued until it is cancelled.
  layer(listening.pipe(Layer.provideMerge(idleEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("refuses an id, and a cursor, the client would refuse before sending anything, with the code of an invalid request", () =>
      Effect.gen(function*() {
        // No Engine at all: what is refused is refused before one is reached, and one reached ends the run as a defect.
        const options = { connection: EngineConnection.of({ connect: () => Effect.die("no Engine is to be reached") }) }
        // A job's id, and a cursor, the client would refuse, refused here first, under the command's id.
        for (
          const args of [
            ["job", "show", ""],
            ["job", "cancel", ".."],
            ["job", "events", "."],
            ["job", "pages", ".."],
            ["job", "pages", "j1", "--cursor", ""]
          ]
        ) {
          const ran = yield* xrio([...args, "--json"], options)
          assert.strictEqual(ran.code, exitCodes.invalid_request, `${args.join(" ")}: ${ran.stderr}`)
          assert.isString((yield* readError(ran.stdout.trim())).error.requestId, args.join(" "))
        }
        // An id is named a job's, of whichever kind the job would be.
        for (
          const [id, message] of [
            ["", "A job's id is text that is not empty"],
            [".", ". is no job's id: no path can name it"],
            ["..", ".. is no job's id: no path can name it"]
          ] as const
        ) {
          const ran = yield* xrio(["job", "show", id], options)
          assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
          assert.match(ran.stderr, new RegExp(`^xrio: invalid_request: ${message.replaceAll(".", "\\.")}\n`, "u"))
        }
      }))

    it.effect("exits as not found for a job there is not, whichever it is asked of", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        for (const command of ["show", "cancel", "events", "pages"]) {
          const ran = yield* xrio(["job", command, "no-such-job"], options)
          assert.strictEqual(ran.code, exitCodes.not_found, `${command}: ${ran.stderr}`)
          assert.match(ran.stderr, /^xrio: not_found: /, command)
        }
      }))

    it.effect("writes the job xrio batch or xrio crawl submitted in a span right under the command's own, its id or with --json the job", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const commands = [[["batch", "https://a.test/"], "xrio.batch"], [
          ["crawl", "https://a.test/"],
          "xrio.crawl"
        ]] as const
        // The span that writes the answer: the line of its id, or the job whole, as xrio job writes one.
        const writers = [[[], "Output.writeLine"], [["--json"], "xrio.job.write"]] as const
        for (const [args, command] of commands) {
          for (const [json, writer] of writers) {
            const what = [...args, ...json].join(" ")
            const collector = yield* makeCollector()
            const ran = yield* xrio([...args, ...json], { ...options, env: { XRIO_OTLP_ENDPOINT: collector.endpoint } })
            assert.strictEqual(ran.code, 0, `${what}: ${ran.stderr}`)
            const spans = commandsSpansIn(exportedAt(collector.received, "/v1/traces"))
            const written = spans.filter((span) => span["name"] === writer)
            assert.lengthOf(written, 1, what)
            const parent = spans.find((span) => span["spanId"] === written[0]?.["parentSpanId"])
            assert.strictEqual(parent?.["name"], command, what)
            const id = json.length === 0 ? ran.stdout.trim() : (yield* readQueued(ran.stdout.trim())).data.id
            yield* xrio(["job", "cancel", id], options)
          }
        }
      }).pipe(isolated))

    it.effect("follows a Batch from after the event --after names", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const id = (yield* xrio(["batch", "https://a.test/"], options)).stdout.trim()
        yield* xrio(["job", "cancel", id], options)
        const all = yield* xrio(["job", "events", id, "--after", "0"], options)
        assert.strictEqual(all.stdout, "1 ended cancelled\n")
        // At or past its last event, an ended Batch's follow is given its end again, and ends with it.
        const past = yield* xrio(["job", "events", id, "--after", "1"], options)
        assert.strictEqual(past.stdout, "1 ended cancelled\n")
        assert.strictEqual(past.code, 0, past.stderr)
      }))

    it.effect("reads a Batch's pages a part at a time, a line each or as the envelope, and each next part by its cursor", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        // Two parts' worth and two more, so that its pages come in three parts.
        const urls = Array.from({ length: 2 * maxFetchUrls + 2 }, (_, index) => `https://a.test/${index}`)
        const id = (yield* xrio(["batch", ...urls], options)).stdout.trim()
        yield* xrio(["job", "cancel", id], options)
        const lines = (from: number, to: number) => urls.slice(from, to).map((url) => `cancelled ${url}\n`).join("")

        const first = yield* xrio(["job", "pages", id], options)
        assert.strictEqual(first.code, 0, first.stderr)
        assert.strictEqual(first.stdout, lines(0, maxFetchUrls))
        const afterFirst = cursorTold(first.stderr)
        assert.isString(afterFirst, first.stderr)

        const firstJson = yield* xrio(["job", "pages", id, "--json"], options)
        assert.strictEqual(firstJson.code, 0, firstJson.stderr)
        const part = yield* readPart(firstJson.stdout.trim())
        assert.deepStrictEqual(
          part.data.pages.map((page) => [page.url, page.status]),
          urls.slice(0, maxFetchUrls).map((url) => [url, "cancelled"])
        )
        assert.strictEqual(part.data.next, afterFirst)
        assert.strictEqual(firstJson.stderr, "")

        // The part after it, by that cursor, which names the next; and, the line followed again with the cursor
        // replaced, the last pages, and none after.
        const second = yield* xrio(["job", "pages", id, "--cursor", afterFirst ?? ""], options)
        assert.strictEqual(second.code, 0, second.stderr)
        assert.strictEqual(second.stdout, lines(maxFetchUrls, 2 * maxFetchUrls))
        const afterSecond = cursorTold(second.stderr)
        assert.isString(afterSecond, second.stderr)
        const third = yield* xrio(["job", "pages", id, "--cursor", afterSecond ?? ""], options)
        assert.strictEqual(third.code, 0, third.stderr)
        assert.strictEqual(third.stdout, lines(2 * maxFetchUrls, urls.length))
        assert.strictEqual(third.stderr, "")
        const thirdJson = yield* xrio(["job", "pages", id, "--cursor", afterSecond ?? "", "--json"], options)
        const last = yield* readPart(thirdJson.stdout.trim())
        assert.lengthOf(last.data.pages, 2)
        assert.isUndefined(last.data.next)

        // A cursor no part's read wrote, refused as an invalid request.
        const unknown = yield* xrio(["job", "pages", id, "--cursor", "not-a-cursor"], options)
        assert.strictEqual(unknown.code, exitCodes.invalid_request, unknown.stderr)
        assert.match(unknown.stderr, /^xrio: invalid_request: /)
      }))

    it.effect("ends with engineUnavailable where no Engine can be reached, whichever command is asked, saying why", () =>
      Effect.gen(function*() {
        // A connection that reaches none, as the finder gives when no Engine answers and none can be started.
        const connection = EngineConnection.of({
          connect: () =>
            Effect.fail(new EngineNotReached({ reason: "No Engine could be reached on /a/state: it exited" }))
        })
        for (const args of [["job", "show", "j1"], ["job", "pages", "j1"]]) {
          const ran = yield* xrio(args, { connection })
          assert.strictEqual(ran.code, engineUnavailable, `${args.join(" ")}: ${ran.stderr}`)
          assert.include(ran.stderr, "No Engine could be reached on /a/state: it exited")
        }
      }))

    it.effect("ends the line of more pages with the next cursor as one shell word, or points to --json, for a newer Engine's cursors", () =>
      Effect.gen(function*() {
        const options = { engine: yield* batchStandIn }
        const lines = yield* xrio(["job", "pages", "done"], options)
        assert.strictEqual(lines.code, 0, lines.stderr)
        assert.strictEqual(lines.stdout, "succeeded https://a.test/\n")
        // The next cursor written whole, as one word a shell reads back as it is, and taken back as the Engine wrote it.
        assert.strictEqual(
          lines.stderr,
          "xrio: more pages follow: in place of any --cursor it has, and before any --, run this command again with "
            + "'--cursor=page?from=2'\n"
        )
        const next = yield* xrio(["job", "pages", "done", ...shellWords("'--cursor=page?from=2'")], options)
        assert.strictEqual(next.code, 0, next.stderr)
        assert.strictEqual(next.stdout, "queued https://a.test/2\n")
        // Cursors that start with `-` or hold a `'`: the word the line ends with, as a shell reads it, reads the next part.
        for (const job of ["dashed", "quoted"] as const) {
          const told = yield* xrio(["job", "pages", job], options)
          assert.strictEqual(told.code, 0, `${job}: ${told.stderr}`)
          const word = /run this command again with (.+)\n$/.exec(told.stderr)?.[1] ?? ""
          assert.deepStrictEqual(shellWords(word), [`--cursor=${opaqueCursors[job]}`], job)
          const after = yield* xrio(["job", "pages", job, ...shellWords(word)], options)
          assert.strictEqual(after.code, 0, `${job}: ${after.stderr}`)
          assert.strictEqual(after.stdout, "queued https://a.test/2\n", `${job}: ${after.stderr}`)
        }
        // A command whose id follows `--`: the word, put before the `--` as the line says, reads the next part.
        const afterDashes = yield* xrio(["job", "pages", "--", "dashed"], options)
        assert.strictEqual(afterDashes.code, 0, afterDashes.stderr)
        const dashedWord = /run this command again with (.+)\n$/.exec(afterDashes.stderr)?.[1] ?? ""
        const following = yield* xrio(["job", "pages", ...shellWords(dashedWord), "--", "dashed"], options)
        assert.strictEqual(following.code, 0, following.stderr)
        assert.strictEqual(following.stdout, "queued https://a.test/2\n")
        // A cursor holding a control character, which a line of xrio's would write escaped: --json is the way to it.
        const control = yield* xrio(["job", "pages", "control"], options)
        assert.strictEqual(control.code, 0, control.stderr)
        assert.strictEqual(
          control.stderr,
          "xrio: more pages follow, after a cursor that holds characters a terminal would act on or hide: run this "
            + "command again with --json, before any --, whose data.next holds it\n"
        )
        const controlJson = yield* xrio(["job", "pages", "control", "--json"], options)
        assert.strictEqual(controlJson.code, 0, controlJson.stderr)
        assert.strictEqual((yield* readOpenPart(controlJson.stdout.trim())).data.next, opaqueCursors.control)
      }))

    it.effect("writes a page's content with --json, a follow its Engine cuts short with code 3, and the Engine's id", () =>
      Effect.gen(function*() {
        const options = { engine: yield* batchStandIn }
        const pages = yield* xrio(["job", "pages", "done", "--json"], options)
        assert.strictEqual(pages.code, 0, pages.stderr)
        const [page] = (yield* readOpenPart(pages.stdout.trim())).data.pages
        assert.deepStrictEqual(
          page !== undefined && isSucceededPage(page) ? [page.data.markdown, page.meta.cost] : [],
          [fetched.data.markdown, fetched.meta.cost]
        )
        const collector = yield* makeCollector()
        const cut = yield* xrio(["job", "events", "cut"], {
          ...options,
          env: { XRIO_OTLP_ENDPOINT: collector.endpoint }
        })
        assert.strictEqual(cut.stdout, "1 waiting: storage\n")
        assert.strictEqual(cut.code, engineUnavailable, cut.stderr)
        assert.include(cut.stderr, "after the event numbered 1: follow it again after it")
        // No span of the command's own holds the URL it followed, though what the follow failed with names it: every span
        // but the SDK's, its calls' and its requests', which are its own to keep quiet.
        const ours = commandsSpansIn(exportedAt(collector.received, "/v1/traces"))
        assert.includeMembers(ours.map((span) => span["name"]), ["xrio.job.events", "ThroughEngine.clientOf"])
        for (const span of ours) assert.notInclude(JSON.stringify(span), "/v1/jobs/cut", String(span["name"]))

        const missing = yield* xrio(["job", "show", "missing", "--json"], options)
        assert.strictEqual(missing.code, exitCodes.not_found, missing.stderr)
        assert.strictEqual((yield* readError(missing.stdout.trim())).error.requestId, "the Engine's request")
      }).pipe(isolated))

    it.effect("writes a job of a kind it does not know as its id and kind, or whole with --json, and follows it to its end", () =>
      Effect.gen(function*() {
        const options = { engine: yield* batchStandIn }
        for (
          const [command, job, requestId] of [
            ["show", survey, "the read's request"],
            ["cancel", { ...survey, status: "cancelled" }, "the cancel's request"]
          ] as const
        ) {
          const text = yield* xrio(["job", command, "j7"], options)
          assert.strictEqual(text.code, 0, text.stderr)
          assert.strictEqual(text.stdout, "j7 survey: a kind of job this xrio does not know; --json writes it whole\n")
          const whole = yield* xrio(["job", command, "j7", "--json"], options)
          assert.strictEqual(whole.code, 0, whole.stderr)
          assert.deepStrictEqual(JSON.parse(whole.stdout), { data: job, meta: { requestId } })
        }
        const followed = yield* xrio(["job", "events", "j7"], options)
        assert.strictEqual(followed.code, 0, followed.stderr)
        assert.strictEqual(followed.stdout, "1 pagesFound\n2 ended completed\n")
      }))

    it.effect("writes a Crawl as its id, its status and how many of its pages are where, and follows it to its end", () =>
      Effect.gen(function*() {
        const options = { engine: yield* batchStandIn }
        const shown = yield* xrio(["job", "show", "c4"], options)
        assert.strictEqual(shown.code, 0, shown.stderr)
        assert.strictEqual(
          shown.stdout,
          "c4 completed: 3 pages, 1 succeeded, 1 failed, 1 skipped, 0 cancelled, 0 running, 0 queued\n"
            + "Its results are kept until 2026-12-09T06:01:00.000Z\n"
        )
        const followed = yield* xrio(["job", "events", "c4"], options)
        assert.strictEqual(followed.code, 0, followed.stderr)
        assert.strictEqual(followed.stdout, "1 page 0 skipped https://a.test/\n2 ended completed\n")
      }))

    it.effect("follows a Batch from after the event --after names, those before it left out", () =>
      Effect.gen(function*() {
        const options = { engine: yield* batchStandIn }
        const all = yield* xrio(["job", "events", "resumable"], options)
        assert.strictEqual(all.code, 0, all.stderr)
        assert.strictEqual(all.stdout, "1 waiting: storage\n2 resumed\n3 ended completed\n")
        const resumed = yield* xrio(["job", "events", "resumable", "--after", "1"], options)
        assert.strictEqual(resumed.code, 0, resumed.stderr)
        assert.strictEqual(resumed.stdout, "2 resumed\n3 ended completed\n")
      }))
  })
})
