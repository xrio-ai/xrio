// SPDX-License-Identifier: AGPL-3.0-only
import {
  errorInfo,
  type FetchData,
  FetchResponse,
  FetchUrlsResponse,
  type Format,
  Internal,
  type Screenshot,
  toErrorBody,
  type XrioError
} from "@xrio/contract"
import { Effect, FileSystem, Schema, Stdio, Stream } from "effect"
import { Exit, exitCodes } from "./ExitCode.ts"

/**
 * Writes `text` as a line to standard output or standard error; nothing at
 * all for empty text, so that a page without links prints no line. When the
 * line cannot be written, a full disk say, or a reader that went away, `xrio`
 * says so on standard error if it can, and exits as for an internal failure:
 * whoever reads its output must not take it for complete.
 */
const writeLine = Effect.fn("Output.writeLine")(function*(to: "stdout" | "stderr", text: string) {
  if (text === "") return
  const stdio = yield* Stdio.Stdio
  const sink = to === "stdout" ? stdio.stdout({ endOnDone: false }) : stdio.stderr({ endOnDone: false })
  yield* Stream.run(Stream.make(text.endsWith("\n") ? text : `${text}\n`), sink).pipe(
    Effect.catch((error) =>
      Effect.andThen(
        Effect.ignore(
          Stream.run(Stream.make(`xrio: cannot write to ${to}: ${error.message}\n`), stdio.stderr({ endOnDone: false }))
        ),
        Effect.fail(new Exit({ code: exitCodes.internal }))
      )
    )
  )
})

/** A page's content in one Format, as text for a terminal or a pipe. */
const plain = (data: FetchData, format: Format): string => {
  switch (format) {
    case "links":
      return (data.links ?? []).join("\n")
    case "metadata":
      return JSON.stringify(data.metadata ?? {}, null, 2)
    default:
      return data[format] ?? ""
  }
}

/**
 * Writes a fetched page to standard output: the envelope as JSON, or the
 * content of its one Format as it is (links one per line).
 */
export const writeFetched = Effect.fn("Output.writeFetched")(
  function*(response: FetchResponse, format: Format, json: boolean) {
    if (json) {
      const encoded = yield* Schema.encodeEffect(FetchResponse)(response).pipe(Effect.orDie)
      return yield* writeLine("stdout", JSON.stringify(encoded))
    }
    return yield* writeLine("stdout", plain(response.data, format))
  }
)

/**
 * Writes the pages of a Fetch of several URLs to standard output as JSON,
 * `{ "pages": [...] }`, each with its result or its error. When a page
 * failed, it then ends with the code of the first page that failed, in the
 * order of the URLs, so that a script can tell that not every page came.
 */
export const writePages = Effect.fn("Output.writePages")(function*(response: FetchUrlsResponse) {
  const encoded = yield* Schema.encodeEffect(FetchUrlsResponse)(response).pipe(Effect.orDie)
  yield* writeLine("stdout", JSON.stringify(encoded))
  const failed = response.pages.find((page) => page.status === "failed")
  return failed === undefined ? undefined : yield* new Exit({ code: exitCodes[failed.error.type] })
})

/**
 * `text` with each control character but the line break and the tab written
 * as its JavaScript escape, such as `\u001b`, so that the terminal shows it
 * rather than acts on it.
 */
const printable = (text: string) =>
  text.replaceAll(
    // oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`
  )

/**
 * Writes an error and ends with `code`: with `--json` as the error body every
 * interface uses, on standard output where the envelope would have been;
 * otherwise as a line on standard error, which says whether trying again may
 * work, followed, for a script that threw, whose value JSON cannot hold or
 * whose code cannot be read, by its `scriptError`, its control characters
 * escaped.
 */
export const failWith = Effect.fn("Output.failWith")(
  function*(error: XrioError, requestId: string, json: boolean, code: number = exitCodes[errorInfo[error._tag].type]) {
    if (json) {
      yield* writeLine("stdout", JSON.stringify(toErrorBody(error, requestId)))
    } else {
      const { retryable, type } = errorInfo[error._tag]
      yield* writeLine("stderr", `xrio: ${type}: ${error.message}${retryable ? " (trying again may work)" : ""}`)
      // What a script threw, or why its code cannot be read, on the lines after, as `--json` gives it in
      // `details`. A page can write what a script throws, so its control characters are shown rather than sent
      // to the terminal, where they could move the cursor over the line above, or hide it.
      const scriptError = error._tag === "ActionFailed" || error._tag === "InvalidRequest"
        ? error.scriptError
        : undefined
      if (scriptError !== undefined) yield* writeLine("stderr", printable(scriptError))
    }
    return yield* new Exit({ code })
  }
)

/**
 * Writes why the Engine could not start, and ends with `code`: with `--json`
 * as an internal error's body, otherwise as a line on standard error.
 */
export const failToStart = Effect.fn("Output.failToStart")(
  function*(message: string, requestId: string, json: boolean, code: number) {
    if (json) return yield* failWith(new Internal({ message }), requestId, true, code)
    yield* writeLine("stderr", `xrio: ${message}`)
    return yield* new Exit({ code })
  }
)

/**
 * Says on standard error that no Screenshot was written to `path`, where the
 * response showed no page, as a PDF the browser would save as a file does:
 * the content is written as without it, and any file at `path` is left as it
 * was, so that a script can tell an earlier run's image from none.
 */
export const sayNoScreenshot = Effect.fn("Output.sayNoScreenshot")(function*(path: string) {
  yield* writeLine(
    "stderr",
    `xrio: no Screenshot written to ${path}: the response showed no page; any file there is unchanged`
  )
})

/**
 * Writes a Screenshot's PNG to `path`, replacing any file there. When it
 * cannot, `xrio` says why as an internal failure, as `failWith` writes one,
 * and exits with its code: the page was fetched, but not all of what was
 * asked for is written.
 */
export const writeScreenshot = Effect.fn("Output.writeScreenshot")(
  function*(path: string, screenshot: Screenshot, requestId: string, json: boolean) {
    const fileSystem = yield* FileSystem.FileSystem
    yield* fileSystem.writeFile(path, Buffer.from(screenshot.data, "base64")).pipe(
      Effect.catch((error) =>
        failWith(new Internal({ message: `Cannot write the Screenshot to ${path}: ${error.message}` }), requestId, json)
      )
    )
  }
)
