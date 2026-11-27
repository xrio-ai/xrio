// SPDX-License-Identifier: AGPL-3.0-only
import {
  errorInfo,
  type FetchData,
  FetchResponse,
  FetchUrlsResponse,
  type Format,
  Internal,
  toErrorBody,
  type XrioError
} from "@xrio/contract"
import { CallerText } from "@xrio/driver"
import { Effect, FileSystem, Schema, Stdio, Stream } from "effect"
import { Exit, exitCodes } from "./ExitCode.ts"

/**
 * Writes `text` as a line to standard output or standard error; nothing at
 * all for empty text, so that a page without links prints no line. When the
 * line cannot be written, a full disk say, or a reader that went away, `xrio`
 * says so on standard error if it can, and exits as for an internal failure:
 * whoever reads its output must not take it for complete. The line break is
 * written after the text, not joined to it, so that text as long as one
 * string holds, as a Fetch of several URLs may write, is written too.
 */
const writeLine = Effect.fn("Output.writeLine")(function*(to: "stdout" | "stderr", text: string) {
  if (text === "") return
  const stdio = yield* Stdio.Stdio
  const sink = to === "stdout" ? stdio.stdout({ endOnDone: false }) : stdio.stderr({ endOnDone: false })
  yield* Stream.run(text.endsWith("\n") ? Stream.make(text) : Stream.make(text, "\n"), sink).pipe(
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

/** Writes the URL the Engine listens on to standard output, as a line of its own, once it listens. */
export const writeListening = Effect.fn("Output.writeListening")(function*(url: string) {
  yield* writeLine("stdout", url)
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
 * Writes a page's content in its one Format to standard output, as it is
 * (links one per line): a fetched page's, or a refused one's.
 */
export const writeContent = Effect.fn("Output.writeContent")(function*(data: FetchData, format: Format) {
  yield* writeLine("stdout", plain(data, format))
})

/**
 * Writes a fetched page to standard output: the envelope as JSON, or the
 * content of its one Format as it is (`writeContent`).
 */
export const writeFetched = Effect.fn("Output.writeFetched")(
  function*(response: FetchResponse, format: Format, json: boolean) {
    if (json) {
      const encoded = yield* Schema.encodeEffect(FetchResponse)(response).pipe(Effect.orDie)
      return yield* writeLine("stdout", JSON.stringify(encoded))
    }
    return yield* writeContent(response.data, format)
  }
)

/**
 * Writes the pages of a Fetch of several URLs to standard output as JSON,
 * `{ "data": { "pages": [...] }, "meta": { "requestId": ... } }`, each page
 * with its result or its error. When a page failed, it then ends with the
 * code of the first page that failed, in the order of the URLs, so that a
 * script can tell that not every page came.
 */
export const writePages = Effect.fn("Output.writePages")(function*(response: FetchUrlsResponse) {
  const encoded = yield* Schema.encodeEffect(FetchUrlsResponse)(response).pipe(Effect.orDie)
  yield* writeLine("stdout", JSON.stringify(encoded))
  const failed = response.data.pages.find((page) => page.status === "failed")
  return failed === undefined ? undefined : yield* new Exit({ code: exitCodes[failed.error.type] })
})

/** Writes `text` as a line to standard output, as `writeLine` does. */
export const writeOutput = (text: string) => writeLine("stdout", text)

/** `text` with each character `characters` finds written as its JavaScript escape, such as `\u001b`. */
const escaped = (text: string, characters: RegExp) =>
  text.replaceAll(characters, (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`)

/**
 * `value` as JSON on one line, which reads back as `value`. JSON escapes a
 * quote, a backslash and the control characters below U+0020; this also
 * escapes those JSON leaves raw, DEL, the C1 controls and Unicode's line and
 * paragraph separators, as `printableLine` does, so that none acts on the
 * terminal or starts a line. Negative zero is `-0`, which `JSON.stringify`
 * writes as `0` though `JSON.parse` reads `-0` back; `undefined`, which JSON
 * has no text for, is `(unset)`.
 */
export const jsonLine = (value: unknown): string =>
  Object.is(value, -0) ? "-0" : escaped(JSON.stringify(value) ?? "(unset)", /[\u007f-\u009f\u2028\u2029]/gu)

/**
 * `text` with each control character but the line break and the tab written
 * as its JavaScript escape, such as `\u001b`, so that the terminal shows it
 * rather than acts on it.
 */
// oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
const printable = (text: string) => escaped(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu)

/**
 * `text` as one line: each control character, the line break and the tab
 * included, and Unicode's line and paragraph separators, written as its
 * JavaScript escape, so that text from outside, such as a file's key or
 * path, can neither act on the terminal nor make a line of its own in
 * `xrio`'s message.
 */
// oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
export const printableLine = (text: string) => escaped(text, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu)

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
 * Writes `message` as a line of `xrio`'s on standard error, as a warning that
 * does not end the fetch. When standard error cannot take it, it fails with
 * `Exit` as for an internal failure, as `writeLine` does, for a caller that
 * must go on regardless to let go of.
 */
export const warn = Effect.fn("Output.warn")(function*(message: string) {
  yield* writeLine("stderr", `xrio: ${message}`)
})

/**
 * Says on standard error that no Screenshot was written to `path`, and why,
 * such as that the response showed no page, as for a PDF the browser would
 * save as a file: the content is written as without it, and any file at
 * `path` is left as it was, so that a script can tell an earlier run's image
 * from none.
 */
export const sayNoScreenshot = Effect.fn("Output.sayNoScreenshot")(function*(path: string, why: string) {
  yield* warn(`no Screenshot written to ${path}: ${why}; any file there is unchanged`)
})

/** Why `xrio` could not write the Screenshot to `path`. */
export const screenshotNotWritten = (path: string, error: { readonly message: string }) =>
  `Cannot write the Screenshot to ${path}: ${error.message}`

/**
 * Writes the Screenshot a page's content carries, a fetched page's or a
 * refused one's, to `path`, replacing any file there; or says that none was
 * written, and `whyNone` (`sayNoScreenshot`). It fails
 * with the file system's error, `PlatformError`, for the caller to tell as
 * the fetch needs; a line it cannot write to standard error ends `xrio` as
 * `writeLine` says.
 */
export const writeScreenshotOf = Effect.fn("Output.writeScreenshotOf")(
  function*(path: string, data: FetchData, whyNone: string) {
    if (data.screenshot === undefined) return yield* sayNoScreenshot(path, whyNone)
    const fileSystem = yield* FileSystem.FileSystem
    return yield* fileSystem.writeFile(path, Buffer.from(data.screenshot.data, "base64")).pipe(
      // The path can name a URL, and the file system's error repeats it; this function's span records it.
      Effect.mapError((error) => CallerText.withoutPathSecrets(error, path))
    )
  }
)
