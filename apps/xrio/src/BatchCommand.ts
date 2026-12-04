// SPDX-License-Identifier: AGPL-3.0-only
import { CallerText } from "@xrio-dev/driver"
import { Fetcher } from "@xrio-dev/engine"
import { Effect, FileSystem, Option, Stdio, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { BatchRequest, decodeBatchRequest, InvalidRequest, maxBatchUrls } from "xrio-contract"
import { writeSubmitted } from "./JobCommand.ts"
import { jobPageFlags, pageOptionsOf } from "./PageOptions.ts"
import { encodedRequest, engineFlags, withClient } from "./ThroughEngine.ts"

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
  ...jobPageFlags(),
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
        // What every page shares and no page could be fetched with, refused as `xrio fetch` refuses it, before any
        // Engine is reached, whichever Engine would run the Batch.
        return yield* encodedRequest(
          decodeBatchRequest,
          BatchRequest,
          { urls: [...input.urls, ...fromFile], ...options },
          refuse,
          Fetcher.checkPageOptions
        )
      }), (client, request) =>
      Effect.gen(function*() {
        const queued = yield* client.batch.submit(request)
        return yield* writeSubmitted(queued, input.json)
      }))
).pipe(
  Command.withDescription(
    "Submit a Batch of pages for the Engine to fetch apart from this command, and write its id to standard output"
  )
)
