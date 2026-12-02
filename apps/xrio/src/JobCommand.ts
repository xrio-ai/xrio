// SPDX-License-Identifier: AGPL-3.0-only
import { InvalidRequest } from "@xrio/contract"
import {
  isBatch,
  isCrawl,
  type ReadBatch,
  type ReadCrawl,
  ReadJobEventResponse,
  type ReadJobPage,
  type ReadJobPartResponse,
  ReadJobResponse,
  type XrioClient
} from "@xrio/sdk/effect"
import { DateTime, Effect, Option, Schema, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { jsonText, printableLine, warnWithArgument, writeJobPart, writeJsonAnswer, writeOutput } from "./Output.ts"
import { engineFlags, type Refuse, withClient } from "./ThroughEngine.ts"

/**
 * A job's id as the command line gives it, `id`, refused (`Refuse`) as the
 * Engine's client refuses one before sending it, before any Engine is
 * reached: an empty one, which leaves the path no segment for it, and `.`
 * or `..`, which a URL reads as a step through the path. A command line's
 * text is always well formed, as the runtime decodes it, so that check of
 * the client's has nothing to refuse here.
 */
const checkJobId = (id: string) => (refuse: Refuse) =>
  id === ""
    ? refuse(new InvalidRequest({ message: "A job's id is text that is not empty" }))
    : id === "." || id === ".."
    ? refuse(new InvalidRequest({ message: `${id} is no job's id: no path can name it` }))
    : Effect.void

/**
 * A Batch or a Crawl as the lines `xrio job` writes of it: its id, its
 * status and how many of its pages are where, a Crawl's skipped ones among
 * them, and when it is removed, once it has ended.
 */
const linesOf = (job: ReadBatch | ReadCrawl): ReadonlyArray<string> => {
  const { pages } = job
  const skipped = "skipped" in pages ? [`${pages.skipped} skipped`] : []
  const counts = [
    `${pages.succeeded} succeeded`,
    `${pages.failed} failed`,
    ...skipped,
    `${pages.cancelled} cancelled`,
    `${pages.running} running`,
    `${pages.queued} queued`
  ]
  return [
    `${printableLine(job.id)} ${printableLine(job.status)}: ${pages.total} pages, ${counts.join(", ")}`,
    ...(job.expiresAt === undefined ? [] : [`Its results are kept until ${DateTime.formatIso(job.expiresAt)}`])
  ]
}

/**
 * Writes a job as the Engine answered about it: with `--json` as the
 * envelope, read as a client reads it, so that a status a newer Engine
 * gives is written as it gave it, and a job of a kind this command does not
 * know is written whole, as it came; otherwise, for a Batch or a Crawl, as
 * one line, its id, its status and how many of its pages are where, a
 * Crawl's skipped ones among them, and a line of when it is removed, once it
 * has ended, and for a job of another kind, as one line, its id and its kind.
 */
const writeJob = Effect.fn("xrio.job.write")(function*(response: ReadJobResponse, json: boolean) {
  if (json) {
    yield* writeJsonAnswer(ReadJobResponse, response)
    return
  }
  const job = response.data
  const lines = isBatch(job) || isCrawl(job) ? linesOf(job) : [
    `${printableLine(job.id)} ${printableLine(job.kind)}: a kind of job this xrio does not know; --json writes it whole`
  ]
  for (const line of lines) yield* writeOutput(line)
})

/**
 * Writes a job its command has just submitted, as the Engine queued it:
 * with `--json` whole (`writeJob`), and otherwise its id alone, a line that
 * `xrio job` then takes. A plain function, not a span of its own, so that
 * the span that writes stays right under the command's span, as each
 * command's own writing was before the two shared it.
 */
export const writeSubmitted = (queued: ReadJobResponse, json: boolean) =>
  json ? writeJob(queued, true) : writeOutput(printableLine(queued.data.id))

const jobId = Argument.String("id").pipe(
  Argument.withDescription("The job's id, as xrio batch or xrio crawl writes it")
)

/** `xrio job show <id>`: writes a job and how many of its pages are where (`writeJob`). */
const show = Command.make(
  "show",
  { id: jobId, ...engineFlags },
  (input) =>
    withClient(
      "xrio.job.show",
      input,
      checkJobId(input.id),
      (client) => Effect.flatMap(client.jobs.get(input.id), (job) => writeJob(job, input.json))
    )
)
  .pipe(Command.withDescription("Show a job: its status, and how many of its pages are where"))

/** `xrio job cancel <id>`: cancels a job, and writes it as it then stands (`writeJob`). */
const cancel = Command.make("cancel", { id: jobId, ...engineFlags }, (input) =>
  withClient(
    "xrio.job.cancel",
    input,
    checkJobId(input.id),
    (client) => Effect.flatMap(client.jobs.cancel(input.id), (job) => writeJob(job, input.json))
  )).pipe(
    Command.withDescription("Cancel a job: its pages not yet fetched are not fetched, and those fetched are kept")
  )

/** A page of a job in words: how it stands, with its error's type for one that failed, and its URL. */
const pageWords = (page: ReadJobPage) => {
  const how = "error" in page ? `failed: ${page.error.type}` : page.status
  return `${printableLine(how)} ${printableLine(page.url)}`
}

/**
 * An event of a job as a line of text: its number, and what happened, the
 * page's place among the job's pages, a Batch's among its request's URLs and
 * a Crawl's in the order it added them, how it ended, with the error's type
 * for a page that failed, and its URL (`pageWords`).
 */
const eventLine = ({ data }: ReadJobEventResponse): string => {
  // Told apart by their fields: a kind a newer Engine gives has a type that may read as any other's.
  if ("payload" in data) return `${data.sequence} ${printableLine(data.type)}`
  if ("page" in data) {
    return `${data.sequence} page ${data.position} ${pageWords(data.page)}`
  }
  if ("status" in data) return `${data.sequence} ended ${printableLine(data.status)}`
  if ("reason" in data) return `${data.sequence} waiting: ${printableLine(data.reason)}`
  return `${data.sequence} resumed`
}

const encodeEvent = Schema.encodeEffect(ReadJobEventResponse)

/**
 * Writes `id`'s events as they come, from the first or after `after`: with
 * `json` as the event the REST API gives, a line of JSON each, and
 * otherwise as a line of text (`eventLine`). The Engine ends the stream of
 * an ended job with its end, a Batch's `batchEnded` or the `jobEnded` of a
 * job of any other kind, given again to a follow at or past it, so that a
 * follow always ends with the job's end.
 */
// Untraced: what it fails with names the URL it followed, a job's id in it, which a span would record. The command's
// own span, around it, ends with the `Exit` that follows the line `xrio` writes of the failure, which holds only its code.
const follow = Effect.fnUntraced(
  function*(client: XrioClient.XrioClient["Service"], id: string, after: Option.Option<number>, json: boolean) {
    const from = Option.match(after, { onNone: () => ({}), onSome: (number) => ({ after: number }) })
    return yield* client.jobs.events(id, from).pipe(
      Stream.runForEach((event) =>
        json
          ? Effect.flatMap(
            Effect.orDie(encodeEvent(event)),
            (encoded) => writeOutput(jsonText(JSON.stringify(encoded)))
          )
          : writeOutput(eventLine(event))
      )
    )
  }
)

/**
 * `xrio job events <id>`: follows a job, writing each event to standard
 * output as it comes, until the job ends (`follow`), and ends with 0 once
 * it has. An Engine that ends the stream before a running job's end ends
 * `xrio` with `engineUnavailable`; the last event's number, written with
 * each, is where to follow again from, with `--after`.
 */
const events = Command.make(
  "events",
  {
    id: jobId,
    after: Flag.Int("after").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      Flag.optional,
      Flag.withDescription("Follow from the event after this number, as an earlier run wrote it, not from the first")
    ),
    ...engineFlags
  },
  (input) =>
    withClient(
      "xrio.job.events",
      input,
      checkJobId(input.id),
      (client) => follow(client, input.id, input.after, input.json)
    )
).pipe(
  Command.withDescription("Follow a job's progress, an event a line, until it ends")
)

/**
 * Writes `part`, a part of a job's pages: with `json` as the REST API
 * gives it, each page with its content or its error, and the cursor to the
 * part after it (`writeJobPart`); otherwise a line for each page
 * (`pageWords`), and, while more remain, a line on standard error that says
 * how to read the next part: the same command, with that cursor in place of
 * any it has and before any `--`; or, for a cursor no line can write back,
 * to read it with `--json`.
 */
const writePart = Effect.fn("xrio.job.writePart")(function*(part: ReadJobPartResponse, json: boolean) {
  if (json) {
    yield* writeJobPart(part)
  } else {
    for (const page of part.data.pages) yield* writeOutput(pageWords(page))
    const { next } = part.data
    if (next !== undefined) {
      // The command as it was run, its settings included, reads the next part with this cursor in place of its own,
      // before any `--`, after which every word is an argument; or, for a cursor no line can write back, the command
      // with --json writes it in data.next.
      yield* warnWithArgument(
        "more pages follow: in place of any --cursor it has, and before any --, run this command again with",
        "--cursor",
        next,
        "more pages follow, after a cursor that holds characters a terminal would act on or hide: run this command "
          + "again with --json, before any --, whose data.next holds it"
      )
    }
  }
})

/**
 * `xrio job pages <id>`: reads a part of a job's pages, the first or the
 * one after `--cursor`, as the Engine bounds a part, and writes it
 * (`writePart`). It ends with 0 once the part is read, whatever its pages'
 * statuses: they are a job's record, which `xrio job show` sums up, not a
 * Fetch of this command's own.
 */
const pages = Command.make("pages", {
  id: jobId,
  cursor: Flag.String("cursor").pipe(
    Flag.optional,
    Flag.withDescription("Read the part after the one this cursor ends, as an earlier read wrote it, not the first")
  ),
  ...engineFlags
}, (input) =>
  withClient("xrio.job.pages", input, (refuse) =>
    Effect.andThen(
      checkJobId(input.id)(refuse),
      // A cursor is the Engine's opaque text. Of a command line's text, which is always well formed, the client refuses
      // only an empty one: so here too.
      Option.isSome(input.cursor) && input.cursor.value === ""
        ? refuse(new InvalidRequest({ message: "--cursor is text that is not empty, as a part's next is" }))
        : Effect.void
    ), (client) =>
    Effect.flatMap(
      client.jobs.pages(
        input.id,
        Option.match(input.cursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) })
      ),
      (part) => writePart(part, input.json)
    ))).pipe(
    Command.withDescription(
      "Read a job's pages, a part at a time: a line each, or with --json each page with its content"
    )
  )

/** `xrio job ...`: what `xrio batch` and `xrio crawl` submitted, read and cancelled through the Engine. */
export const jobCommand = Command.make("job").pipe(
  Command.withDescription("Show, follow, read or cancel a job, a Batch or a Crawl, that the Engine runs"),
  Command.withSubcommands([show, events, pages, cancel])
)
