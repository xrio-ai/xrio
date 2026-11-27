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
import { Effect, FileSystem, Logger, Schema, Stdio, Stream } from "effect"
import { Exit, exitCodes } from "./ExitCode.ts"

/**
 * Writes `parts`, one after another, to standard output or standard error:
 * each part is taken from `parts` only when the sink pulls the next, which it
 * does once the one before is handed to the stream and the stream has room,
 * so that no more than one part is made at a time. When they cannot be
 * written, a full disk say, or a reader that went away, `xrio` says so on
 * standard error if it can, and exits as for an internal failure: whoever
 * reads its output must not take it for complete.
 */
const writeParts = Effect.fn("Output.writeParts")(function*(to: "stdout" | "stderr", parts: Iterable<string>) {
  const stdio = yield* Stdio.Stdio
  const sink = to === "stdout" ? stdio.stdout({ endOnDone: false }) : stdio.stderr({ endOnDone: false })
  yield* Stream.run(Stream.fromIterable(parts, { chunkSize: 1 }), sink).pipe(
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

/**
 * Writes `text` as a line to standard output or standard error, as
 * `writeParts` writes; nothing at all for empty text, so that a page without
 * links prints no line. The line break is written after the text, not joined
 * to it, so that text as long as one string holds is written too.
 */
const writeLine = Effect.fn("Output.writeLine")(function*(to: "stdout" | "stderr", text: string) {
  if (text === "") return
  yield* writeParts(to, text.endsWith("\n") ? [text] : [text, "\n"])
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
      return jsonText(JSON.stringify(data.metadata ?? {}, null, 2))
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
      return yield* writeLine("stdout", jsonText(JSON.stringify(encoded)))
    }
    return yield* writeContent(response.data, format)
  }
)

/** Where the pages go in the JSON of a Fetch of several URLs, written with none. */
const noPages = `"pages":[]`

/**
 * The JSON of a Fetch of several URLs, `encoded`, as `jsonText` writes it,
 * in parts, each made only as it is taken: the envelope up to its pages,
 * each page, the rest of the envelope, and a line break. Joined, they are
 * the text `jsonText` gives of the whole. The envelope is written with no
 * pages and cut where they go, so that every field the contract gives it is
 * written as the encoder writes it; a string in it cannot hold `"pages":[]`,
 * whose quotes JSON escapes there.
 *
 * No part is longer than one page's JSON. A page's Formats are held to
 * `maxFormatsLength` and its Screenshot to `maxScreenshotLength`, so one
 * page fits in a string even with every character escaped; ten pages
 * together may not.
 */
function* pagesJsonParts(encoded: typeof FetchUrlsResponse.Encoded): Iterable<string> {
  const envelope = jsonText(JSON.stringify({ ...encoded, data: { ...encoded.data, pages: [] } }))
  const cut = envelope.indexOf(noPages) + noPages.length - 1
  yield envelope.slice(0, cut)
  for (const [index, page] of encoded.data.pages.entries()) {
    yield `${index === 0 ? "" : ","}${jsonText(JSON.stringify(page))}`
  }
  yield envelope.slice(cut)
  yield "\n"
}

/**
 * Writes the pages of a Fetch of several URLs to standard output as JSON,
 * `{ "data": { "pages": [...] }, "meta": { "requestId": ... } }`, each page
 * with its result or its error, a page at a time (`pagesJsonParts`). When a page
 * failed, it then ends with the code of the first page that failed, in the
 * order of the URLs, so that a script can tell that not every page came.
 */
export const writePages = Effect.fn("Output.writePages")(function*(response: FetchUrlsResponse) {
  const encoded = yield* Schema.encodeEffect(FetchUrlsResponse)(response).pipe(Effect.orDie)
  yield* writeParts("stdout", pagesJsonParts(encoded))
  const failed = response.data.pages.find((page) => page.status === "failed")
  return failed === undefined ? undefined : yield* new Exit({ code: exitCodes[failed.error.type] })
})

/** Writes `text` as a line to standard output, as `writeLine` does. */
export const writeOutput = (text: string) => writeLine("stdout", text)

/**
 * `text` with each character `characters` finds written as its JavaScript
 * escape, such as `\u001b`: one past U+FFFF, such as a language tag, as its
 * two UTF-16 code units, `\udb40\udc01`, which JSON reads back as it.
 */
const escaped = (text: string, characters: RegExp) =>
  text.replaceAll(
    characters,
    (character) =>
      Array.from({ length: character.length }, (_, index) =>
        `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`).join("")
  )

// Unicode's format characters (`Cf`), in each pattern below, show nothing of their own but change how what is
// around them shows: the bidirectional controls, such as U+202E, which can show a path's end at its start; the
// zero-width ones, such as U+200B and U+FEFF; a soft hyphen; and the tags. They are escaped wherever `xrio` writes
// text from outside, so that what is shown cannot read as another path or value.

/** What JSON leaves raw that `jsonLine` escapes: DEL, the C1 controls, the line and paragraph separators and `Cf`. */
const leftRawByJson = /[\u007f-\u009f\u2028\u2029\p{Cf}]/gu

/** What `printable` escapes: every control character but the line break and the tab, and `Cf`. */
// oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
const notPrintable = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/gu

/** What `onOneLine` escapes: every control character, the line and paragraph separators, and `Cf`. */
// oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
const notOnOneLine = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu

/**
 * `value` as JSON on one line, which reads back as `value`. JSON escapes a
 * quote, a backslash and the control characters below U+0020; this also
 * escapes those JSON leaves raw, DEL, the C1 controls, Unicode's line and
 * paragraph separators and its format characters (`Cf`), as
 * `printableLine` does, so that none acts on the terminal, starts a line or
 * shows the text as other text. Negative zero is `-0`, which `JSON.stringify`
 * writes as `0` though `JSON.parse` reads `-0` back; `undefined`, which JSON
 * has no text for, is `(unset)`.
 */
export const jsonLine = (value: unknown): string =>
  Object.is(value, -0)
    ? "-0"
    : jsonText(JSON.stringify(value) ?? "(unset)")

/**
 * `json`, a JSON text, with what JSON leaves raw escaped, as `jsonLine`
 * escapes it, so that it reads back as the same value and none of what it
 * holds acts on the terminal, starts a line or shows as other text: for a
 * JSON body or log line `xrio` writes.
 */
export const jsonText = (json: string) => escaped(json, leftRawByJson)

/**
 * A logger that writes each log line, JSON, to `write` with what JSON leaves
 * raw escaped (`jsonText`), so that it reads back as the same value and no
 * format character in it reaches the terminal.
 */
export const jsonLogger = (write: (line: string) => void) =>
  Logger.make((options) => write(jsonText(Logger.formatJson.log(options))))

/** `text` with each character `notOnOneLine` finds escaped, for `printableLine`. */
const onOneLine = (text: string) => escaped(text, notOnOneLine)

/** Unicode's format characters alone, for `withFormatCharactersEscaped`. */
const formatCharacters = /\p{Cf}/gu

/**
 * `text` with Unicode's format characters alone written as escapes, for text
 * `xrio` does not build itself and whose line breaks and colours stay as
 * they are, such as what the command line's parser says of an argument.
 */
export const withFormatCharactersEscaped = (text: string) => escaped(text, formatCharacters)

/**
 * `text` with each control character but the line break and the tab, and
 * each format character (`Cf`), written as its JavaScript escape, such as
 * `\u001b`, so that the terminal shows it rather than acts on it; each
 * backslash doubled first, so that a character and the text of its escape
 * show apart: for another program's lines, as a script's error or the
 * browser's output.
 */
const printable = (text: string) => escaped(text.replaceAll("\\", "\\\\"), notPrintable)

/**
 * One line of a message of `xrio`'s as it reaches the terminal, escaped once,
 * where the message is written (`printableMessage`), so that what it holds
 * from outside, such as a file's key or a path, is written as given wherever
 * else it goes, as in `--json`'s body: each backslash doubled first, then each
 * control character, the line break and the tab included, Unicode's line and
 * paragraph separators and its format characters written as its JavaScript
 * escape. So none acts on the terminal or shows as other text, and a
 * character and the text of its escape, as a tab and `\u0009`, show apart.
 */
export const printableLine = (text: string) => onOneLine(text.replaceAll("\\", "\\\\"))

/**
 * A message of `xrio`'s as it reaches the terminal: on one line, as
 * `printableLine` writes it, so that no line break a value holds starts a
 * line of its own; or, for a refusal whose lines are its own (`keepLines`),
 * as a request's refusal is, its problems and the `  at ["field"]` lines the
 * contract puts each field on, quoting none of the request's values
 * (`Decoding.refusalMessage`), each line written so.
 */
const printableMessage = (message: string, keepLines: boolean) =>
  keepLines ? message.split("\n").map(printableLine).join("\n") : printableLine(message)

/**
 * Writes an error and ends with `code`: with `--json` as the error body every
 * interface uses, on standard output where the envelope would have been;
 * otherwise on standard error, on one line (`printableMessage`), or on the
 * lines of its own of a refusal that `keepLines`, a request's, saying whether
 * trying again may work, followed, for a script that threw, whose value JSON
 * cannot hold or whose code cannot be read, by its `scriptError`, its control
 * and format characters escaped and its backslashes doubled (`printable`).
 */
export const failWith = Effect.fn("Output.failWith")(
  function*(
    error: XrioError,
    requestId: string,
    json: boolean,
    code: number = exitCodes[errorInfo[error._tag].type],
    keepLines: boolean = false
  ) {
    if (json) {
      yield* writeLine("stdout", jsonText(JSON.stringify(toErrorBody(error, requestId))))
    } else {
      const { retryable, type } = errorInfo[error._tag]
      yield* writeLine(
        "stderr",
        `xrio: ${type}: ${printableMessage(error.message, keepLines)}${retryable ? " (trying again may work)" : ""}`
      )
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
 * as an internal error's body, whose message has `output` after it;
 * otherwise as `xrio`'s on standard error, on one line
 * (`printableMessage`), and then `output`, what another program wrote, such as the
 * browser's last lines of output, each line as it wrote it but for its
 * control and format characters, escaped, and its backslashes, doubled
 * (`printable`), as a script's error is.
 */
export const failToStart = Effect.fn("Output.failToStart")(
  function*(message: string, requestId: string, json: boolean, code: number, output: ReadonlyArray<string> = []) {
    if (json) {
      return yield* failWith(new Internal({ message: [message, ...output].join("\n") }), requestId, true, code)
    }
    yield* writeLine("stderr", [`xrio: ${printableMessage(message, false)}`, ...output.map(printable)].join("\n"))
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
  yield* writeLine("stderr", `xrio: ${printableMessage(message, false)}`)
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
