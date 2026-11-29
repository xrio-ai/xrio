// SPDX-License-Identifier: AGPL-3.0-only
import { BatchRequest, decodeBatchRequest, InvalidRequest, maxBatchUrls, type XrioError } from "@xrio/contract"
import { CallerText } from "@xrio/driver"
import { Fetcher } from "@xrio/engine"
import {
  ReadBatchEventResponse,
  type ReadBatchPage,
  type ReadBatchPartResponse,
  ReadBatchResponse,
  type XrioClient
} from "@xrio/sdk/effect"
import { DateTime, Effect, FileSystem, Option, Schema, Stdio, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { configFlag } from "./ConfigFile.ts"
import { engineUnavailable, type Exit } from "./ExitCode.ts"
import {
  failToStart,
  failWith,
  jsonText,
  printableLine,
  warnWithArgument,
  writeBatchPart,
  writeOutput
} from "./Output.ts"
import { pageFlags, pageOptionsOf } from "./PageOptions.ts"
import { readSettings, settingsFlags, telemetry, telemetryProblem, valuesOf } from "./Settings.ts"
import { type ClientFailure, clientOf, failWithClientError } from "./ThroughEngine.ts"

/** The flags every command that reaches the Engine takes, beside its own. */
const engineFlags = {
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write the Engine's answer as JSON, as its REST API gives it, or the error as JSON")
  ),
  config: configFlag,
  settings: settingsFlags
}

type EngineInput = Command.Command.Config.Infer<typeof engineFlags>

/** How a command refuses what it cannot send, before any Engine is reached: the error, under the command's id. */
type Refuse = (error: XrioError, keepLines?: boolean) => Effect.Effect<never, Exit, Stdio.Stdio>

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
    ? refuse(new InvalidRequest({ message: "A Batch's id is text that is not empty" }))
    : id === "." || id === ".."
    ? refuse(new InvalidRequest({ message: `${id} is no Batch's id: no path can name it` }))
    : Effect.void

/**
 * Runs a command that reaches the Engine, in a span named `name`, under
 * the collector the command line's settings name. A setting that cannot be
 * used is refused as an invalid request, before anything else, as `xrio
 * fetch` refuses one. Then `prepare` checks the rest of the command line,
 * refusing (`Refuse`) what cannot be sent, before any Engine is reached,
 * so that a command line that cannot be used ends with its own code. Then
 * `use` runs with a client of the Engine on the state directory the
 * settings name (`clientOf`) and what `prepare` gave, and `xrio` ends with
 * what a call of the client failed with (`failWithClientError`). Each
 * error is written under the command's own request id, but the Engine's,
 * under the id the Engine gave it.
 */
const withClient = <P, A, R1, R2>(
  name: string,
  input: EngineInput,
  prepare: (refuse: Refuse) => Effect.Effect<P, Exit, R1>,
  use: (client: XrioClient.XrioClient["Service"], prepared: P) => Effect.Effect<A, ClientFailure | Exit, R2>
) =>
  Effect.gen(function*() {
    const requestId = randomUUID()
    const refuse: Refuse = (error, keepLines = false) => failWith(error, requestId, input.json, undefined, keepLines)
    const { reads } = yield* readSettings(input.config, input.settings).pipe(
      Effect.catch((problem) => refuse(new InvalidRequest({ message: problem.message })))
    )
    return yield* Effect.gen(function*() {
      const prepared = yield* prepare(refuse)
      const client = yield* clientOf(reads, input.config, requestId, input.json)
      return yield* use(client, prepared).pipe(
        Effect.catch((error) =>
          error._tag === "Exit" ? Effect.fail(error) : failWithClientError(error, requestId, input.json)
        )
      )
    }).pipe(
      Effect.withSpan(name),
      Effect.provide(telemetry(valuesOf(reads))),
      Effect.catchTag(
        "InvalidTelemetryOptions",
        (error) => failToStart(telemetryProblem(error), requestId, input.json, engineUnavailable)
      )
    )
  })

/**
 * Writes a Batch as the Engine answered about it: with `--json` as the
 * envelope, read as a client reads it, so that a status a newer Engine
 * gives is written as it gave it; otherwise as one line, its id, its status
 * and how many of its pages are where, and a line of when it is removed,
 * once it has ended.
 */
const writeBatch = Effect.fn("xrio.batch.write")(function*(response: ReadBatchResponse, json: boolean) {
  if (json) {
    const encoded = yield* Schema.encodeEffect(ReadBatchResponse)(response).pipe(Effect.orDie)
    yield* writeOutput(jsonText(JSON.stringify(encoded)))
  } else {
    const { expiresAt, id, pages, status } = response.data
    const counts = (["succeeded", "failed", "cancelled", "running", "queued"] as const)
      .map((where) => `${pages[where]} ${where}`)
      .join(", ")
    yield* writeOutput(`${printableLine(id)} ${printableLine(status)}: ${pages.total} pages, ${counts}`)
    if (expiresAt !== undefined) yield* writeOutput(`Its results are kept until ${DateTime.formatIso(expiresAt)}`)
  }
})

/**
 * The URLs a file holds, one a line, each trimmed, with blank lines left
 * out: from standard input for `-`. A read that fails ends this step,
 * inside its own span, with an invalid request whose message holds none of
 * the secrets a URL in the path can hold, such as its query or user info, so
 * that the span records no more than the refusal says.
 */
const urlsIn = Effect.fn("xrio.batch.urlsIn")(function*(path: string) {
  const read = path === "-"
    ? Stream.mkString(Stream.decodeText((yield* Stdio.Stdio).stdin))
    : (yield* FileSystem.FileSystem).readFileString(path)
  const text = yield* read.pipe(
    Effect.mapError((error) =>
      new InvalidRequest({
        message: `--urls-file cannot be read: ${CallerText.withoutPathSecrets(error, path).message}`
      })
    )
  )
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "")
})

const batchFlags = {
  urls: Argument.String("url").pipe(
    Argument.atLeast(0),
    Argument.withDescription(
      `The pages to fetch, http or https URLs, beside those of --urls-file: up to ${
        maxBatchUrls.toLocaleString("en-US")
      } in all`
    )
  ),
  urlsFile: Flag.String("urls-file").pipe(
    Flag.optional,
    Flag.withDescription("A file of URLs to fetch, one a line, blank lines left out; - reads standard input")
  ),
  ...pageFlags,
  // What a Batch's pages hold is read with `xrio job pages --json`: `xrio batch` writes the Batch alone.
  format: pageFlags.format.pipe(
    Flag.withDescription(
      "What each page's result holds, as xrio job pages --json writes it: markdown by default; may be repeated"
    )
  ),
  blockedPage: pageFlags.blockedPage.pipe(
    Flag.withDescription(
      "Also keep a page the site refused with the page's error, as xrio job pages --json writes it in details.page"
    )
  ),
  action: pageFlags.action.pipe(
    Flag.withDescription(
      "An action to run on each page before it is read, as JSON, as xrio fetch --action takes one: click, type, scroll, wait, or script, whose value xrio job pages --json writes in the page's data.scripts, or, for a refused page kept with --blocked-page, in its error's details.page.scripts; may be repeated, and the actions run in order"
    )
  ),
  ...engineFlags
}

/**
 * `xrio batch <url>...`: submits a Batch of the URLs given, and of those
 * `--urls-file` holds, each page with the options its flags give, to the
 * Engine, which fetches its pages apart from the command, and writes its
 * id to standard output, or with `--json` the Batch as the Engine queued
 * it. Its pages and their progress are read with `xrio job`.
 */
export const batchCommand = Command.make(
  "batch",
  batchFlags,
  (input) =>
    withClient("xrio.batch", input, (refuse) =>
      Effect.gen(function*() {
        const fromFile = yield* Option.match(input.urlsFile, {
          onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
          onSome: (path) => urlsIn(path).pipe(Effect.catch((error) => refuse(error)))
        })
        const options = yield* pageOptionsOf(input, refuse)
        // Decoded as every interface decodes a request, so that a field the Batch does not take is refused, its
        // lines kept, as the contract puts each field on its own; and sent as JSON, its defaults the contract's.
        const request = yield* decodeBatchRequest({ urls: [...input.urls, ...fromFile], ...options }).pipe(
          Effect.catch((error) => refuse(error, true))
        )
        // What every page shares and no page could be fetched with, refused here as `xrio fetch` refuses it, before
        // any Engine is reached, whichever Engine would run the Batch.
        yield* Fetcher.checkPageOptions(request).pipe(Effect.catch((error) => refuse(error)))
        return yield* Effect.orDie(Schema.encodeEffect(BatchRequest)(request))
      }), (client, request) =>
      Effect.gen(function*() {
        const queued = yield* client.batch.submit(request)
        return yield* input.json ? writeBatch(queued, true) : writeOutput(printableLine(queued.data.id))
      }))
).pipe(
  Command.withDescription(
    "Submit a Batch of pages for the Engine to fetch apart from this command, and write its id to standard output"
  )
)

const jobId = Argument.String("id").pipe(Argument.withDescription("The job's id, as xrio batch writes it"))

/** `xrio job show <id>`: writes a Batch and how many of its pages are where (`writeBatch`). */
const show = Command.make(
  "show",
  { id: jobId, ...engineFlags },
  (input) =>
    withClient(
      "xrio.job.show",
      input,
      checkJobId(input.id),
      (client) => Effect.flatMap(client.batch.get(input.id), (batch) => writeBatch(batch, input.json))
    )
)
  .pipe(Command.withDescription("Show a job: its status, and how many of its pages are where"))

/** `xrio job cancel <id>`: cancels a Batch, and writes it as it then stands (`writeBatch`). */
const cancel = Command.make("cancel", { id: jobId, ...engineFlags }, (input) =>
  withClient(
    "xrio.job.cancel",
    input,
    checkJobId(input.id),
    (client) => Effect.flatMap(client.batch.cancel(input.id), (batch) => writeBatch(batch, input.json))
  )).pipe(
    Command.withDescription("Cancel a job: its pages not yet fetched are not fetched, and those fetched are kept")
  )

/** A page of a Batch in words: how it stands, with its error's type for one that failed, and its URL. */
const pageWords = (page: ReadBatchPage) => {
  const how = "error" in page ? `failed: ${page.error.type}` : page.status
  return `${printableLine(how)} ${printableLine(page.url)}`
}

/**
 * An event of a Batch as a line of text: its number, and what happened, the
 * page's place among the request's URLs, how it ended, with the error's type
 * for a page that failed, and its URL (`pageWords`).
 */
const eventLine = ({ data }: ReadBatchEventResponse): string => {
  // Told apart by their fields: a kind a newer Engine gives has a type that may read as any other's.
  if ("payload" in data) return `${data.sequence} ${printableLine(data.type)}`
  if ("page" in data) {
    return `${data.sequence} page ${data.position} ${pageWords(data.page)}`
  }
  if ("status" in data) return `${data.sequence} ended ${printableLine(data.status)}`
  if ("reason" in data) return `${data.sequence} waiting: ${printableLine(data.reason)}`
  return `${data.sequence} resumed`
}

const encodeEvent = Schema.encodeEffect(ReadBatchEventResponse)

/**
 * Writes `id`'s events as they come, from the first or after `after`: with
 * `json` as the event the REST API gives, a line of JSON each, and
 * otherwise as a line of text (`eventLine`). The Engine ends the stream of
 * an ended Batch with its `batchEnded`, given again to a follow at or past
 * it, so that a follow always ends with the Batch's end.
 */
// Untraced: what it fails with names the URL it followed, a Batch's id in it, which a span would record. The command's
// own span, around it, ends with the `Exit` that follows the line `xrio` writes of the failure, which holds only its code.
const follow = Effect.fnUntraced(
  function*(client: XrioClient.XrioClient["Service"], id: string, after: Option.Option<number>, json: boolean) {
    const from = Option.match(after, { onNone: () => ({}), onSome: (number) => ({ after: number }) })
    return yield* client.batch.events(id, from).pipe(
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
 * `xrio job events <id>`: follows a Batch, writing each event to standard
 * output as it comes, until the Batch ends (`follow`), and ends with 0 once
 * it has. An Engine that ends the stream before a running Batch's end ends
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
 * Writes `part`, a part of a Batch's pages: with `json` as the REST API
 * gives it, each page with its content or its error, and the cursor to the
 * part after it (`writeBatchPart`); otherwise a line for each page
 * (`pageWords`), and, while more remain, a line on standard error that says
 * how to read the next part: the same command, with that cursor in place of
 * any it has and before any `--`; or, for a cursor no line can write back,
 * to read it with `--json`.
 */
const writePart = Effect.fn("xrio.job.writePart")(function*(part: ReadBatchPartResponse, json: boolean) {
  if (json) {
    yield* writeBatchPart(part)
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
 * `xrio job pages <id>`: reads a part of a Batch's pages, the first or the
 * one after `--cursor`, as the Engine bounds a part, and writes it
 * (`writePart`). It ends with 0 once the part is read, whatever its pages'
 * statuses: they are a Batch's record, which `xrio job show` sums up, not a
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
      client.batch.pages(
        input.id,
        Option.match(input.cursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) })
      ),
      (part) => writePart(part, input.json)
    ))).pipe(
    Command.withDescription(
      "Read a job's pages, a part at a time: a line each, or with --json each page with its content"
    )
  )

/** `xrio job ...`: what `xrio batch` submitted, read and cancelled through the Engine. */
export const jobCommand = Command.make("job").pipe(
  Command.withDescription("Show, follow, read or cancel a job, such as a Batch, that the Engine runs"),
  Command.withSubcommands([show, events, pages, cancel])
)
