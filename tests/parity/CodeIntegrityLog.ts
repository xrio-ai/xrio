// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"

/** The CodeIntegrity Operational log could not be read, or held an event the reading does not understand. */
export class CodeIntegrityLogError extends Schema.TaggedError<CodeIntegrityLogError>()("CodeIntegrityLogError", {
  message: Schema.String
}) {}

/**
 * One event 3033 of the CodeIntegrity Operational log: `process` tried to load
 * `image`, which did not meet Microsoft's signing level. Both are device
 * paths, as the event's own data gives them, whatever language Windows
 * renders its message in.
 */
export interface Refusal {
  readonly process: string
  readonly image: string
}

const namedReferences: Readonly<Record<string, string>> = { lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" }

/** Whether XML 1.0 allows `codePoint` as a character of a document (its production `Char`). */
const isXmlCharacter = (codePoint: number) =>
  codePoint === 0x9 || codePoint === 0xa || codePoint === 0xd || (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
  (codePoint >= 0xe000 && codePoint <= 0xfffd) || (codePoint >= 0x10000 && codePoint <= 0x10ffff)

/**
 * The character a reference's body names: one of XML's five named ones, or a
 * decimal or hexadecimal code point XML allows; otherwise none.
 */
const referenced = (body: string): string | undefined => {
  // Own keys only: every object inherits `constructor`, `toString` and others.
  if (Object.hasOwn(namedReferences, body)) return namedReferences[body]
  const numeric = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/.exec(body)
  if (numeric === null) return undefined
  const codePoint = numeric[1] === undefined ? Number(numeric[2]) : Number.parseInt(numeric[1], 16)
  return isXmlCharacter(codePoint) ? String.fromCodePoint(codePoint) : undefined
}

/**
 * The text of an XML element's content, with each reference replaced by the
 * character it names; none when a reference names none, or an `&` starts no
 * reference, which a well-formed document never holds.
 */
export const xmlText = (content: string): string | undefined => {
  let wellFormed = true
  const text = content.replace(/&([^;&]*);|&/g, (_, body: string | undefined) => {
    const character = body === undefined ? undefined : referenced(body)
    if (character === undefined) wellFormed = false
    return character ?? ""
  })
  return wellFormed ? text : undefined
}

/** An event's data field by its name, as `wevtutil` writes it in XML, read as text. */
const dataField = (event: string, name: string) => {
  const content = new RegExp(`<Data Name=(['"])${name}\\1>([^<]*)</Data>`).exec(event)?.[2]
  return content === undefined ? undefined : xmlText(content)
}

/**
 * The refusals of `xml`, the events 3033 `wevtutil qe /f:xml` wrote, in their
 * order. An event without both paths, or with one that is not well-formed
 * text, fails the reading, so that a refusal nothing could read never passes
 * as none.
 */
export const parseRefusals = Effect.fn("CodeIntegrityLog.parseRefusals")(function*(xml: string) {
  const refusals: Array<Refusal> = []
  for (const [event] of xml.matchAll(/<Event[\s>][\s\S]*?<\/Event>/g)) {
    const loader = dataField(event, "ProcessNameBuffer")
    const image = dataField(event, "FileNameBuffer")
    if (loader === undefined || image === undefined) {
      return yield* new CodeIntegrityLogError({ message: `an event 3033 without its two paths: ${event}` })
    }
    refusals.push({ process: loader, image })
  }
  return refusals
})

/**
 * Runs `program`, `wevtutil` or a stand-in for it, with `args`, and gives
 * what it wrote to its standard output, read as UTF-16, as `wevtutil` writes
 * with `/uni:true`, whatever the console's code page; a leading byte order
 * mark is dropped. A program that fails fails the reading. Interrupted, as
 * by the wait around it running out, the reading ends the program rather
 * than leave it running.
 */
export const readLog = Effect.fn("CodeIntegrityLog.readLog")(function*(program: string, args: ReadonlyArray<string>) {
  return yield* Effect.callback<string, CodeIntegrityLogError>((resume) => {
    const child = execFile(
      program,
      args,
      { windowsHide: true, encoding: "buffer", maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resume(
          error === null
            ? Effect.succeed(new TextDecoder("utf-16le").decode(stdout))
            : Effect.fail(
              new CodeIntegrityLogError({
                message: `${program} cannot read the log: ${error.message} ${stderr.toString("utf8")}`
              })
            )
        )
    )
    return Effect.sync(() => {
      child.kill()
    })
  })
})
