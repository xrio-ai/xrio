// SPDX-License-Identifier: AGPL-3.0-only
import * as CallerText from "@xrio-ai/driver/CallerText"
import { TelemetryExport } from "@xrio-ai/engine/Settings"
import { Context, Effect, FileSystem, Logger, Schema, Stdio, Stream } from "effect"
import { randomUUID } from "node:crypto"
import {
  errorInfo,
  type FetchData,
  type Format,
  Internal,
  toErrorBody,
  urlSecretsLeftOut,
  type XrioError
} from "xrio-contract"
import { ReadFetchResponse, ReadFetchUrlsResponse, ReadJobPartResponse } from "xrio-sdk/effect"
import { Exit, exitCodeOf, exitCodes } from "./ExitCode.ts"

/** The schemes a URL parser reads with an authority whatever slashes follow their colon, even none. */
const specialSchemes = new Set(["ftp", "http", "https", "ws", "wss"])

/** Whether `character` can stand in a URL's scheme, after its first letter. */
const isSchemeCharacter = (character: string) => /^[a-z\d+.-]$/iu.test(character)

/**
 * `text` with each URL's authority read as a URL parser reads it, and beyond
 * it one `/` after any other scheme taken as an authority's start when user
 * info follows, with its user name and password left out, and whether any
 * were. A URL starts at a scheme, from its first letter. After a scheme the
 * parser reads with an authority whatever follows its colon
 * (`specialSchemes`), any run of `/` and `\`, or none, is the authority's
 * start, written `//`, so that `https:///user:pw@…`, `https:\\user@…` and
 * `https:user@…` are read as the parser reads them; after any other scheme,
 * `//` is, and so is one `/` when what follows it holds user info, as a path
 * the system resolved writes `sftp://user:pw@host` as `sftp:/user:pw@host`.
 * The authority ends at the first `/`, `?` or `#`, or `\` after a special
 * scheme, and its user info is all before its last `@`; it also ends at
 * white space, as the telemetry's step ends one at a space, so that a URL
 * after a host and a space starts there, and a raw space in a password is
 * beyond it. Each authority is read once, its last `@` found as it is read,
 * and passed over, so that a user name such as `ftp:` in it is not read as
 * another scheme, and each character is read a bounded number of times, so
 * that the work grows with the text's length.
 */
const withAuthoritiesAsParsed = (text: string): { readonly text: string; readonly cut: boolean } => {
  let written = ""
  let read = 0
  let floor = 0
  let cut = false
  for (let colon = text.indexOf(":"); colon !== -1; colon = text.indexOf(":", Math.max(colon + 1, floor))) {
    let start = colon
    while (start > floor && isSchemeCharacter(text.charAt(start - 1))) start -= 1
    while (start < colon && !/^[a-z]$/iu.test(text.charAt(start))) start += 1
    floor = colon + 1
    if (start === colon) continue
    const special = specialSchemes.has(text.slice(start, colon).toLowerCase())
    const isSlash = (character: string) => character === "/" || (special && character === "\\")
    let slashesEnd = colon + 1
    // After any other scheme, one `/` starts an authority only when that authority holds user info.
    let onlyWithUserInfo = false
    if (special) {
      while (slashesEnd < text.length && isSlash(text.charAt(slashesEnd))) slashesEnd += 1
    } else if (text.startsWith("//", colon + 1)) {
      slashesEnd = colon + 3
    } else if (text.startsWith("/", colon + 1)) {
      slashesEnd = colon + 2
      onlyWithUserInfo = true
    } else {
      continue
    }
    let authorityEnd = slashesEnd
    let lastAt = -1
    const endsAuthority = (character: string) =>
      "/?#".includes(character) || isSlash(character) || /\s/u.test(character)
    while (authorityEnd < text.length && !endsAuthority(text.charAt(authorityEnd))) {
      if (text.charAt(authorityEnd) === "@") lastAt = authorityEnd
      authorityEnd += 1
    }
    if (onlyWithUserInfo && lastAt === -1) continue
    const hostStart = lastAt === -1 ? slashesEnd : lastAt + 1
    if (hostStart > slashesEnd) cut = true
    written += `${text.slice(read, colon + 1)}//${text.slice(hostStart, authorityEnd)}`
    read = authorityEnd
    floor = authorityEnd
  }
  return { text: written + text.slice(read), cut }
}

/**
 * `value`, a value a caller gave, such as a flag's, without a URL's user
 * name, password, query and fragment, with a mark when anything was cut, and
 * as given otherwise. A value that a URL parser reads as a URL with a host
 * is cut by what the parser reads, so that every spelling it takes, a tab or
 * a line break in it, a control character before it or a slash too many, as
 * in `https:///user:pw@…`, hides nothing, and is written as
 * `protocol//host/path`. Any other value, such as a path that holds a URL,
 * is cleaned as a text ({@link cleanedText}), read as a parser reads a URL:
 * without its tabs and line breaks, and with each authority's slashes and
 * user info as the parser reads them (`withAuthoritiesAsParsed`); and a
 * parsed URL's path is read so too. A URL with an `@` in its path, as
 * `https://video.example/@channel`, has no user info, and is left whole.
 * Before the parser reads it, the value goes through the telemetry's step
 * without its tabs and line breaks, as the parser would read it; the step
 * ends an authority where another URL's `scheme:` starts, since the parser
 * can read two URLs as one and hide the second's user info. The parser
 * reads a raw space in a password, which the step does not, so that a value
 * that is itself such a URL is cut whole.
 *
 * Its limits, which reach only what `xrio` writes on the machine it runs on,
 * its standard error, `xrio config show`'s and `xrio browser update`'s
 * standard output and the error body `--json` writes to standard output, and
 * never a collector but in a text the Engine records too, which the export's
 * own step cleans: a spelling the URL parser does not read as one URL, or
 * reads otherwise than a person would, is cut only as far as this reading
 * goes, such as a tab or a line break inside a URL in free text, slashes too
 * many or too few, a URL inside another's path, two URLs run together with
 * no separator, a user name that is itself a scheme, a raw space in a
 * password, and how a shell quotes a line, which the arguments' cut matches
 * only as Effect's wizard quotes an argument.
 *
 * Where `xrio` refuses a value meant to be a URL, it quotes none of it.
 */
export const valueCut = (value: string): string => {
  const asParsed = value.replaceAll(/[\t\n\r]/gu, "")
  // The step first, on the value as the parser would read it: the parser can read two URLs as one, as it reads
  // the colon of `https://one.example,https://user:pw@two.example` as an empty port's, which hides the second's
  // user info.
  const stepped = TelemetryExport.withoutUrlSecrets(asParsed)
  // The parser itself drops the spaces and control characters around a URL.
  const url = URL.parse(stepped)
  if (url !== null && url.host !== "") {
    // What the parser reads as its path is read as any other value, so that a URL in it, as an archive's or a
    // proxy's address holds one, is cut too.
    const holdsSecrets = stepped !== asParsed || url.username !== "" || url.password !== "" || url.search !== "" ||
      url.hash !== ""
    return cleanedAsRead(value, withAuthoritiesAsParsed(`${url.protocol}//${url.host}${url.pathname}`), holdsSecrets)
  }
  return cleanedAsRead(value, withAuthoritiesAsParsed(asParsed), false)
}

/**
 * `read`, a value read as a URL parser reads it, cleaned as a text, with the
 * mark if anything was cut, in the reading or before it (`cutBefore`); or
 * `value` as it was given, if nothing was.
 */
const cleanedAsRead = (value: string, read: { readonly text: string; readonly cut: boolean }, cutBefore: boolean) => {
  const cleaned = cleanedText(read.text)
  if (cleaned !== read.text) return cleaned
  return read.cut || cutBefore ? marked(read.text) : value
}

/**
 * `value`, a setting's value that `xrio` writes, each text in it cut as
 * {@link valueCut} cuts a caller's value, however deep in a list or a map:
 * a URL, and a URL inside a path, are written without their query,
 * fragment, user name and password.
 */
export const settingUrlsCut = (value: unknown): unknown => {
  if (typeof value === "string") return valueCut(value)
  if (Array.isArray(value)) return value.map(settingUrlsCut)
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, settingUrlsCut(part)]))
  }
  return value
}

/** `text` as it stands inside a shell's `'` quotes: each `'` in it written `'"'"'`. */
const insideShellQuotes = (text: string) => text.replaceAll("'", `'"'"'`)

/**
 * A cut of `args`, a command line's arguments, from a text: each argument
 * that {@link valueCut} would change, and so the value after the first `=` of
 * one that starts with `-`, as `--wait-ms=…` or `-f=…`, is written as it cuts
 * it, wherever the text quotes it, as given or as it stands inside a shell's
 * `'` quotes, each `'` written `'"'"'` (`insideShellQuotes`), the longest
 * first, so that one held in another is not cut first and the other then
 * missed; one whose cut takes away a `?` or a `#` it holds is cut with the
 * rest of its line, as the step cuts a line from a URL's `?` or `#`, so that
 * it cannot take away the `?` of a longer URL it starts. The second form
 * finds an argument that holds a `'` where Effect's wizard echoes it quoted
 * for a shell, whole or split from a cluster such as `-xf=…`, and writes the
 * mark's `'` as `'"'"'` too; an argument with no `'` is found inside those
 * quotes as given, and the mark's `'` is then written as it is. Each form is
 * found as text, not compiled into a pattern, so that a value of any length,
 * as one an MCP tool's arguments hold within a request's bound, is cut, where
 * a pattern of its length would pass what a regular expression may hold. It
 * catches what the step alone cannot read in a message of `xrio`'s that
 * quotes an argument as given, such as a path that holds a URL with a tab
 * after its scheme. An argument the step would leave whole, such as a path in
 * a folder named `C#` or a `--wait-for-text 'Ready?'`, is left whole.
 */
export const argumentsCut = (args: ReadonlyArray<string>): (text: string) => string => {
  const given = new Set(args.flatMap((arg) => {
    const value = arg.startsWith("-") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg
    return [arg, value]
  }))
  const cuts = [...given].flatMap((form) => {
    const cut = valueCut(form)
    if (cut === form) return []
    // As given, and as it stands inside a shell's quotes, where the wizard echoes it; the second only when it
    // differs, for an argument that holds a `'`.
    const inside = insideShellQuotes(form)
    return inside === form ? [[form, cut] as const] : [[form, cut] as const, [inside, insideShellQuotes(cut)] as const]
  }).toSorted(([a], [b]) => b.length - a.length)
    // One whose cut takes away a `?` or a `#` it holds is cut with the rest of its line, as the step cuts a line
    // from a URL's `?` or `#`: where it is only the start of a longer URL, as `https://h/p?` is of
    // `https://h/p?,token=…`, the step could otherwise not read the query after it. Any other keeps what follows,
    // where the step still cuts a `?` or `#` after the mark.
    .map(([form, cut]) => ({ form, cut, restOfLine: queryMarks(cut) < queryMarks(form) }))
  return (text) => cuts.reduce((result, each) => cutEach(result, each), text)
}

/**
 * `text` with each `form` in it, from its start, written as `cut`, and with
 * `restOfLine`, the rest of that line after it too, found as text.
 */
const cutEach = (
  text: string,
  { cut, form, restOfLine }: { readonly form: string; readonly cut: string; readonly restOfLine: boolean }
) => {
  let written = ""
  let from = 0
  for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, from)) {
    written += text.slice(from, at) + cut
    if (!restOfLine) from = at + form.length
    else {
      // Looked for only when the rest of the line goes, so that each form's cut reads the text once.
      const lineEnd = text.indexOf("\n", at + form.length)
      from = lineEnd === -1 ? text.length : lineEnd
    }
  }
  return written + text.slice(from)
}

/** How many `?` and `#` `text` holds. */
const queryMarks = (text: string) => text.match(/[?#]/gu)?.length ?? 0

/**
 * The words Effect 4.1.4's parser takes as a Boolean flag's value when one
 * follows the flag: its schemas `TrueLiterals` and `FalseLiterals`, which
 * it marks internal and leaves out of its type declarations.
 */
export const booleanWords: ReadonlySet<string> = new Set([
  "true",
  "yes",
  "on",
  "1",
  "y",
  "false",
  "no",
  "off",
  "0",
  "n"
])

/**
 * The command line `xrio` was given, without the program's name, as
 * `Cli.running` reads it: so that `xrio update` can give the settings' flags
 * it was given to the commands of the release it installs.
 */
export const CommandLine = Context.Reference<ReadonlyArray<string>>("xrio/xrio/CommandLine", {
  defaultValue: () => []
})

/**
 * The cut of the command line's arguments that `xrio`'s own text goes
 * through ({@link argumentsCut}), which `Cli.running` builds once for the
 * command line it runs; none by default.
 */
export const ArgumentsCut = Context.Reference<(text: string) => string>("xrio/xrio/ArgumentsCut", {
  defaultValue: () => (text) => text
})

/**
 * `text`, `xrio`'s own, written without a URL's query, fragment or user
 * info, as the telemetry sends every text
 * (`TelemetryExport.withoutUrlSecrets`), after each authority in a line is
 * read as a URL parser reads it, and as a resolved path writes it
 * (`withAuthoritiesAsParsed`), so that a path the system resolved, which
 * writes `https://user:pw@host` as `https:/user:pw@host`, loses its user
 * info; each line that was cut ending with a mark: what `xrio` writes about
 * a command, to its terminal or its log, holds no secret and no URL query
 * string by default, and a message can quote what a caller gave. The step
 * reads any `word:` as a scheme, so on a line where one comes before a `?`
 * or a `#`, all from there to the line's end goes, whether or not the line
 * names a URL.
 */
export const cleanedText = (text: string): string =>
  text.split("\n").map((line) => {
    // Each authority read as a parser reads it first, so that a path the system resolved, which writes
    // `https://user:pw@host` as `https:/user:pw@host`, loses its user info; the line as it was when nothing is cut.
    const read = withAuthoritiesAsParsed(line)
    const cleaned = TelemetryExport.withoutUrlSecrets(read.text)
    return cleaned === read.text && !read.cut ? line : marked(cleaned)
  }).join("\n")

/** `text`, from which something was cut, with the mark that says so after it. */
const marked = (text: string) => `${text.trimEnd()} ${urlSecretsLeftOut}`

/**
 * `line`, a line of JSON, such as a log line, with each string in it, each
 * key included, cleaned as {@link cleanedText} cleans a text, after
 * `alsoCut`, so that the JSON stays JSON: the step cuts a text to the end
 * of its line, which in a JSON line would cut the rest of the JSON. Two keys
 * of one object that clean to the same text keep the last one's value. A
 * line is left as it is only when neither its strings nor the line read as a
 * text have anything to cut, since what JSON reads can differ from the text,
 * as a key given twice is read once, with its last value; otherwise it is
 * written as JSON writes what it read, cleaned; a value JSON's reading
 * drops, such as the first of a key given twice, goes with no mark. A line
 * that is not JSON is cleaned as a text.
 */
export const cleanedJsonLine = (line: string, alsoCut: (text: string) => string = (text) => text): string => {
  let changed = false
  const clean = (text: string) => {
    const cleaned = cleanedText(alsoCut(text))
    if (cleaned !== text) changed = true
    return cleaned
  }
  try {
    const written = JSON.stringify(JSON.parse(line), (_key, part: unknown) => {
      if (typeof part === "string") return clean(part)
      if (typeof part !== "object" || part === null || Array.isArray(part)) return part
      return Object.fromEntries(Object.entries(part).map(([key, value]) => [clean(key), value]))
    })
    return changed || cleanedText(alsoCut(line)) !== line ? written : line
  } catch {
    return clean(line)
  }
}

/**
 * `text`, `xrio`'s own, cleaned before it is written to standard error, to
 * standard output as a line of its own ({@link writeOwnOutput}), or as an
 * error body's text: the command line's arguments cut ({@link ArgumentsCut}),
 * then `shown`, then each line read as a URL parser reads a URL's authority
 * (`withAuthoritiesAsParsed`) and cleaned ({@link cleanedText}), with the
 * mark when anything was cut. So a path the system resolved, which writes
 * `https://user:pw@host` as `https:/user:pw@host`, loses its user info as
 * the parser would read it. On standard error, `shown` escapes the text for
 * the terminal, so that a line break a value holds, escaped, cannot hide its
 * query from the cut; an error body's text, a line on standard output and
 * the line that says a write failed are cleaned as they stand, with no
 * `shown`.
 */
const cleanedOwnText = Effect.fnUntraced(
  function*(text: string, shown: (written: string) => string = (written) => written) {
    return cleanedText(shown((yield* ArgumentsCut)(text)))
  }
)

/**
 * `body`, an error body, with the error's own text cleaned ({@link cleanedOwnText}),
 * its message and a script's error, and the rest as it is: a page refused
 * and written with `--blocked-page`, and a refused target's `details.url`,
 * are the caller's, written whole. So is an error in the envelope of a
 * Fetch of several URLs, which is the result the caller asked for, not
 * `xrio`'s message of its own.
 */
const cleanedBody = Effect.fnUntraced(function*(body: WrittenErrorBody) {
  const { details } = body.error
  const scriptError = details?.["scriptError"]
  const message = yield* cleanedOwnText(body.error.message)
  return {
    ...body,
    error: {
      ...body.error,
      message,
      ...(details === undefined || typeof scriptError !== "string"
        ? {}
        : { details: { ...details, scriptError: yield* cleanedOwnText(scriptError) } })
    }
  }
})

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
          Effect.flatMap(
            cleanedOwnText(error.message),
            (reason) =>
              Stream.run(Stream.make(`xrio: cannot write to ${to}: ${reason}\n`), stdio.stderr({ endOnDone: false }))
          )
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

/**
 * What `xrio` writes of a page's content: each Format's field, as a page's
 * content holds it, whether the Engine ran in `xrio`'s own process or
 * answered through its REST API.
 */
export type Content = Pick<FetchData, "markdown" | "text" | "html" | "rawHtml" | "links" | "metadata">

/** A page's content in one Format, as text for a terminal or a pipe. */
const plain = (data: Content, format: Format): string => {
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
export const writeContent = Effect.fn("Output.writeContent")(function*(data: Content, format: Format) {
  yield* writeLine("stdout", plain(data, format))
})

/** What starts each line of a refused page written to standard error (`writeRefusedContent`). */
const refusedLineMark = "| "

/** The line before a refused page written to standard error (`writeRefusedContent`). */
export const refusedPageStart =
  `xrio: the site refused the page; what it answered in its place follows, each line after "${refusedLineMark}", until the line "xrio: end of what the site answered". It is not the page's content`

/** The line after a refused page written to standard error (`writeRefusedContent`). */
export const refusedPageEnd = "xrio: end of what the site answered"

/**
 * A query that a line holds where no scheme comes before it, as a relative
 * link's in a page's HTML, `href="/sign-in?token=..."`: a `?` after a
 * character that is no space, with another such character after it.
 */
const relativeQuery = /(?<=\S)\?(?=\S)/u

/**
 * `line`, cut from the first query it holds where no scheme comes before it
 * (`relativeQuery`) to its end, with the mark that says so, as
 * {@link cleanedText} cuts a line from a URL's query: for a refused page's
 * HTML, whose relative and protocol-relative links that text does not read
 * as URLs. A question mark in prose is followed by a space, and stays.
 */
const withoutRelativeQuery = (line: string) => {
  const at = line.search(relativeQuery)
  return at === -1 ? line : marked(line.slice(0, at))
}

/**
 * The line `xrio` writes to standard error in place of a refused page whose
 * Format is HTML (`writeRefusedContent`): where the page can be read.
 */
export const refusedHtmlWhere =
  "xrio: the site refused the page; what it answered in its place is HTML, which is not written here: "
  + "it is in the error with --json, and on standard output with --blocked-page"

/** The Formats whose text `writeRefusedContent` does not write: HTML, whose markup no line cleaning can read whole. */
const unwrittenOnStderr: ReadonlySet<Format> = new Set(["html", "rawHtml"])

/**
 * Writes a page the site refused in its one Format to standard error,
 * between lines that say it is what the site answered in place of the page
 * asked for (`refusedPageStart`, `refusedPageEnd`), so that neither a reader
 * nor a program that reads standard output takes it for the page's content,
 * each of its lines after `refusedLineMark`, so that no line of the site's
 * can pass for one of `xrio`'s, as its end mark or an error. It is cleaned
 * as `xrio`'s own text there is ({@link cleanedOwnText}), as a script's
 * error is: its control and format characters escaped, and the line and
 * paragraph separators with them, so that a line ends only where the next
 * starts with the mark (`framedLines`), and each URL's query and user info
 * cut; and then each line from a query a relative link holds
 * (`withoutRelativeQuery`): standard error is where `xrio` promises to write
 * no query string, and a page can link with a token in its query. A page in an HTML Format is not written, only a line
 * that says where it is (`refusedHtmlWhere`): its markup can hold a URL in
 * forms no line cleaning reads, as one whose query starts on the next line
 * or behind a character reference, which a browser still reads as one URL.
 * A page with no content in its Format, as a refusal without a body, writes
 * nothing.
 */
export const writeRefusedContent = Effect.fn("Output.writeRefusedContent")(function*(data: Content, format: Format) {
  const text = plain(data, format)
  if (text === "") return
  if (unwrittenOnStderr.has(format)) {
    yield* writeLine("stderr", refusedHtmlWhere)
    return
  }
  const cleaned = (yield* cleanedOwnText(text, framedLines)).split("\n")
  yield* writeLine("stderr", refusedPageStart)
  yield* writeLine("stderr", cleaned.map((line) => `${refusedLineMark}${withoutRelativeQuery(line)}`).join("\n"))
  yield* writeLine("stderr", refusedPageEnd)
})

/**
 * Writes a fetched page to standard output: the envelope as JSON, or the
 * content of its one Format as it is (`writeContent`). The envelope is read
 * as a client reads the Engine's answer (`ReadFetchResponse`), which every
 * result of the contract is, so that a value a newer Engine gives, such as a
 * Verdict this `xrio` does not know, is written as the Engine gave it.
 */
export const writeFetched = Effect.fn("Output.writeFetched")(
  function*(response: ReadFetchResponse, format: Format, json: boolean) {
    if (json) {
      const encoded = yield* Schema.encodeEffect(ReadFetchResponse)(response).pipe(Effect.orDie)
      return yield* writeLine("stdout", jsonText(JSON.stringify(encoded)))
    }
    return yield* writeContent(response.data, format)
  }
)

/**
 * The members of an object after one already written, as JSON, each led by
 * its comma: each name and each value written whole by `JSON.stringify` and
 * escaped as `jsonText` escapes it, a value it leaves out, as `undefined`,
 * left out as it leaves one out of an object.
 */
const laterMembersJson = (members: Readonly<Record<string, unknown>>) =>
  Object.entries(members).flatMap(([name, value]) => {
    const json = JSON.stringify(value)
    return json === undefined ? [] : [`,${jsonText(JSON.stringify(name))}:${jsonText(json)}`]
  }).join("")

/**
 * The JSON of an answer that holds pages, `encoded`, a Fetch of several
 * URLs' or a part of a job's pages, as `jsonText` writes it, its pages first
 * in its `data` and `data` first in it, in parts, each made only as it is
 * taken: the envelope up to its pages, each page, the rest of the envelope,
 * and a line break. Every page, and every other member's name and value, is
 * written whole by `JSON.stringify`; only the braces, the brackets, the
 * commas and the colons between them are written here, so that no field's
 * name or value can move the place where another goes. A part of a job of a
 * kind this `xrio` does not know keeps its own fields, which may be named by
 * a number, as `"0"`, a name `JSON.stringify` writes before every other.
 *
 * Each page is a part of its own. A page's Formats are held to
 * `maxFormatsLength`, its Screenshot to `maxScreenshotLength` and its
 * scripts' values to `maxScriptBytes`, so one page fits in a string even
 * with every character escaped; ten pages together may not. The last part
 * holds the answer's other members: for a Fetch of several URLs, the
 * request's id; for a part of a job's pages, its kind, its cursor and the
 * request's id; for a part of a job of a kind this `xrio` does not know,
 * that kind's own fields too, each as long as the Engine sent it, in an
 * answer this `xrio` has already read whole.
 */
function* pagesJsonParts(
  encoded: { readonly data: { readonly pages: ReadonlyArray<unknown> } }
): Iterable<string> {
  const { data: { pages, ...fields }, ...rest } = encoded
  yield `{"data":{"pages":[`
  for (const [index, page] of pages.entries()) {
    yield `${index === 0 ? "" : ","}${jsonText(JSON.stringify(page))}`
  }
  yield `]${laterMembersJson(fields)}}${laterMembersJson(rest)}}`
  yield "\n"
}

/**
 * Writes the pages of a Fetch of several URLs to standard output as JSON,
 * `{ "data": { "pages": [...] }, "meta": { "requestId": ... } }`, each page
 * with its result or its error, read as `writeFetched` reads a result, a
 * page at a time (`pagesJsonParts`). When a page did not succeed, it then
 * ends with the code of the first such page, in the order of the URLs, so
 * that a script can tell that not every page came: its error's
 * (`exitCodeOf`), or an internal failure's for a page of a status this
 * `xrio` does not know, from a newer Engine.
 */
export const writePages = Effect.fn("Output.writePages")(function*(response: ReadFetchUrlsResponse) {
  const encoded = yield* Schema.encodeEffect(ReadFetchUrlsResponse)(response).pipe(Effect.orDie)
  yield* writeParts("stdout", pagesJsonParts(encoded))
  const missed = response.data.pages.find((page) => page.status !== "succeeded")
  return missed === undefined
    ? undefined
    : yield* new Exit({ code: "error" in missed ? exitCodeOf(missed.error.type) : exitCodes.internal })
})

/**
 * Writes a part of a job's pages to standard output as JSON, as the REST
 * API gives it but for the order of its fields, its pages first:
 * `{ "data": { "pages": [...], "kind": ..., "next": ... }, "meta": { "requestId": ... } }`.
 * Each page is written as the Engine gave it, its content or its error
 * among it, a page at a time (`pagesJsonParts`). A part of a job of a kind
 * this `xrio` does not know is written whole, its own fields among it.
 */
export const writeJobPart = Effect.fn("Output.writeJobPart")(function*(response: ReadJobPartResponse) {
  const encoded = yield* Schema.encodeEffect(ReadJobPartResponse)(response).pipe(Effect.orDie)
  yield* writeParts("stdout", pagesJsonParts(encoded))
})

/** Writes `text` as a line to standard output, as `writeLine` does. */
export const writeOutput = (text: string) => writeLine("stdout", text)

/** Writes `text` as a line to standard error, as `writeLine` does. */
export const writeError = (text: string) => writeLine("stderr", text)

/**
 * Writes `answer`, the Engine's answer as a client reads it, to standard
 * output as a line of JSON, as `schema`, the client's, encodes it: so that a
 * value a newer Engine gives that this `xrio` does not know, as a status or
 * a kind, is written as the Engine gave it, and a field the client does not
 * know is left out, but where the client keeps a value whole, as a job of a
 * kind it does not know.
 */
export const writeJsonAnswer = Effect.fn("Output.writeJsonAnswer")(function*<A, I>(
  schema: Schema.Codec<A, I>,
  answer: A
) {
  const encoded = yield* Schema.encodeEffect(schema)(answer).pipe(Effect.orDie)
  yield* writeOutput(jsonText(JSON.stringify(encoded)))
})

/**
 * Writes `text`, a line of `xrio`'s own about a command, such as what an
 * update installed, to standard output, cleaned as it stands ({@link
 * cleanedOwnText}): a path it names, such as a config file's or a browser's
 * as the system resolved it, is written without a URL's secrets, as `xrio
 * config show` writes it. What a command was asked for, such as a page or a
 * script, goes through {@link writeOutput} as it is. A line in parts
 * writes a path `xrio` holds as {@link HeldPath} says; where one is written
 * whole, each text part beside it is escaped too, once cleaned
 * (`printableLine`), so that the line, which no longer ends at the path's
 * `#`, writes no control or format character a text it holds, as a config
 * file's name, carries. Any other line is written as before.
 */
export const writeOwnOutput = Effect.fn("Output.writeOwnOutput")(function*(text: OwnLine) {
  yield* writeLine("stdout", yield* cleanedOwnLine(text, (written) => written, printableLine))
})

/**
 * Why a file of the Engine's own, its key file, its lock or its record,
 * cannot be used, naming it, as every command words it: "the key file …" or
 * "the Engine's file …", for a sentence to go on with (`sentence`). The path,
 * and the reason, which may quote the system's error with a path, are each
 * cut by itself ({@link valueCut}), as `xrio config show` writes a path, so
 * that a URL in either does not take what follows it; a name with a `#` or a
 * `?` and no scheme before it may still lose it to the line's cleaning.
 */
export const fileProblem = (error: {
  readonly _tag: "EngineRecordUnavailable" | "KeyFileUnavailable"
  readonly path: string
  readonly reason: string
}) =>
  `the ${error._tag === "KeyFileUnavailable" ? "key file" : "Engine's file"} ${valueCut(error.path)} cannot be used: ${
    valueCut(error.reason)
  }`

/** `text` with its first letter capitalized, to begin a sentence. */
export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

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
 * A logger that gives each log line as JSON, cleaned by `clean` first, as
 * `Cli.running` cleans it of a URL's secrets (`cleanedJsonLine`), and then
 * with what JSON leaves raw escaped (`jsonText`), so that it reads back as
 * the same value and no format character in it reaches the terminal: the
 * one form of the log's lines, on standard error and in a log file.
 */
export const jsonLineLogger = (clean: (line: string) => string = (line) => line) =>
  Logger.make((options) => jsonText(clean(Logger.formatJson.log(options))))

/** A logger that writes each log line, as {@link jsonLineLogger} gives it, to `write`. */
export const jsonLogger = (write: (line: string) => void, clean?: (line: string) => string) =>
  Logger.map(jsonLineLogger(clean), write)

/**
 * `text` with each character `notOnOneLine` finds written as its JavaScript
 * escape, and nothing else changed: its backslashes left as given, for a
 * reader with escapes of its own, as `printableLine` doubles them for the
 * terminal's, and a Markdown header escapes them for CommonMark's.
 */
export const onOneLine = (text: string) => escaped(text, notOnOneLine)

/**
 * Whether `text` holds none of what `printableLine` escapes but a backslash:
 * no control character, the line break and the tab included, no line or
 * paragraph separator and no format character, so that written as given it
 * stays one line and shows what it holds, as a URL a header of the MCP
 * server's shows whole must.
 */
export const needsNoEscape = (text: string) => text.search(notOnOneLine) === -1

/** Unicode's format characters alone, for `withFormatCharactersEscaped`. */
const formatCharacters = /\p{Cf}/gu

/**
 * `text` with Unicode's format characters alone written as escapes, for text
 * `xrio` does not build itself and whose line breaks and colours stay as
 * they are, such as what the command line's parser says of an argument.
 */
export const withFormatCharactersEscaped = (text: string) => escaped(text, formatCharacters)

/**
 * A function that doubles each backslash of a text where what follows it
 * would otherwise read as part of an escape: a `u`, another backslash, or a
 * character that `characters` finds, which is written as its escape after
 * it. So the text reads back whole, `\\` as a backslash, `\u` and four
 * hexadecimal digits as the character they name and any other backslash as
 * itself, and a character and the text of its escape show apart, while a
 * path such as `C:\Users\x` is written as given.
 */
const backslashesDoubledBefore = (characters: RegExp) => {
  const beforeEscapeText = new RegExp(String.raw`\\(?=[\\u]|${characters.source})`, "gu")
  return (text: string) => text.replace(beforeEscapeText, "\\\\")
}

/** `text` with a backslash doubled where `printable`'s escapes would otherwise read with it. */
const backslashesDoubledForPrintable = backslashesDoubledBefore(notPrintable)

/** `text` with a backslash doubled where `printableLine`'s escapes would otherwise read with it. */
const backslashesDoubledForLine = backslashesDoubledBefore(notOnOneLine)

/**
 * `text` with each control character but the line break and the tab, and
 * each format character (`Cf`), written as its JavaScript escape, such as
 * `\u001b`, so that the terminal shows it rather than acts on it; a
 * backslash doubled first where the text of an escape would otherwise follow
 * it (`backslashesDoubledBefore`), so that a character and the text of its
 * escape show apart: for another program's lines, as a script's error or the
 * browser's output.
 */
const printable = (text: string) => escaped(backslashesDoubledForPrintable(text), notPrintable)

/**
 * What `framedLines` escapes: what `printable` does, and Unicode's line and
 * paragraph separators, which with the line break, the carriage return, the
 * vertical tab, the form feed, U+001C to U+001E and U+0085 that `printable`
 * escapes already are every character a common reader ends a line at, as
 * Python's `str.splitlines` does.
 */
// oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
const notOnAFramedLine = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu

/** `text` with a backslash doubled where `framedLines`' escapes would otherwise read with it. */
const backslashesDoubledForFramedLines = backslashesDoubledBefore(notOnAFramedLine)

/**
 * `text` escaped as `printable` escapes it, and with Unicode's line and
 * paragraph separators escaped too (`notOnAFramedLine`), so that it ends a
 * line only at a line break, for a refused page whose every line
 * `writeRefusedContent` starts with `refusedLineMark`: no reader then takes
 * a line of the site's for one with no mark.
 */
const framedLines = (text: string) => escaped(backslashesDoubledForFramedLines(text), notOnAFramedLine)

/**
 * One line of a message of `xrio`'s as it reaches the terminal, escaped once,
 * where the message is written (`printableMessage`), so that what it holds
 * from outside, such as a file's key or a path, is written as given wherever
 * else it goes, as in `--json`'s body: each control character, the line
 * break and the tab included, Unicode's line and paragraph separators and its
 * format characters written as its JavaScript escape, and a backslash doubled
 * first where the text of an escape would otherwise follow it
 * (`backslashesDoubledBefore`). So none acts on the terminal or shows as
 * other text, a character and the text of its escape, as a tab and `\u0009`,
 * show apart, and a path such as `C:\Users\x` is written as given.
 */
export const printableLine = (text: string) => onOneLine(backslashesDoubledForLine(text))

/**
 * A URL an answer gives, as a Search's result or a URL a Map found, as a
 * line's text: as the URL parser writes it, which is what a browser
 * follows, whose characters are all printable ASCII, a control or any other
 * character percent-encoded or, in a host, encoded as the host's ASCII
 * form, so that the text can be followed as it is written. A backslash a
 * URL's query holds stays one, where escaping it as other text is escaped
 * would make another URL. A text the parser cannot read is written as other
 * text is (`printableLine`): the client reads each such URL as an
 * `HttpUrl`, which the parser reads, so no answer it gives holds one; the
 * branch keeps this from throwing should that reading change.
 */
export const urlText = (url: string) => URL.canParse(url) ? new URL(url).href : printableLine(url)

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
 * Writes an error and ends with `code`: with `--json` as the error body
 * every interface uses, with its message and a script's error cleaned of a
 * URL's secrets ({@link cleanedBody}), which `xrio serve`'s body for the
 * same error is not, on standard output where the envelope would have been;
 * otherwise on standard error, on one line (`printableMessage`), or on the
 * lines of its own of a refusal that `keepLines`, a request's, saying whether
 * trying again may work, followed, for a script that threw, whose value JSON
 * cannot hold or whose code cannot be read, by its `scriptError`, its control
 * and format characters escaped and a backslash doubled where an escape's
 * text would otherwise follow it (`printable`);
 * each cleaned as {@link cleanedOwnText} cleans `xrio`'s own text.
 */
export const failWith = Effect.fn("Output.failWith")(
  function*(
    error: XrioError,
    requestId: string | undefined,
    json: boolean,
    code: number = exitCodes[errorInfo[error._tag].type],
    keepLines: boolean = false
  ) {
    // What a script threw, or why its code cannot be read, on the lines after, as `--json` gives it in `details`.
    const scriptError = error._tag === "ActionFailed" || error._tag === "InvalidRequest"
      ? error.scriptError
      : undefined
    return yield* failWithBody(toErrorBody(error, requestId), json, code, keepLines, scriptError)
  }
)

/**
 * An error's body as `xrio` writes it: the contract's, or one a client
 * read from a newer Engine, whose type this `xrio` may not know.
 */
export interface WrittenErrorBody {
  readonly error: {
    readonly type: string
    readonly message: string
    readonly retryable: boolean
    readonly requestId?: string
    readonly details?: Readonly<Record<string, unknown>>
  }
  readonly meta?: unknown
}

/**
 * Writes an error's `body` and ends with `code`, as `failWith` does, with a
 * script's error, when there is one, on the lines after the error's line on
 * standard error. A page can write what a script throws, so its control
 * characters are shown rather than sent to the terminal, where they could
 * move the cursor over the line above, or hide it.
 */
export const failWithBody = Effect.fn("Output.failWithBody")(
  function*(body: WrittenErrorBody, json: boolean, code: number, keepLines: boolean = false, scriptError?: string) {
    if (json) {
      yield* writeLine("stdout", jsonText(JSON.stringify(yield* cleanedBody(body))))
    } else {
      const { message, retryable, type } = body.error
      yield* writeLine(
        "stderr",
        `xrio: ${printableLine(type)}: ${yield* cleanedOwnText(message, (text) => printableMessage(text, keepLines))}${
          retryable ? " (trying again may work)" : ""
        }`
      )
      if (scriptError !== undefined) yield* writeLine("stderr", yield* cleanedOwnText(scriptError, printable))
    }
    return yield* new Exit({ code })
  }
)

/**
 * Writes why the Engine could not be had, as it could not start, or a running
 * one could not be reached or did not answer, and ends with `code`: with `--json`
 * as an internal error's body, whose message has `output` after it;
 * otherwise as `xrio`'s on standard error, on one line
 * (`printableMessage`), and then `output`, what another program wrote, such
 * as the browser's last lines of output, each line as it wrote it but for
 * its control and format characters, escaped, and a backslash doubled where
 * an escape's text would otherwise follow it (`printable`), as a script's
 * error is; each cleaned of a URL's secrets as
 * {@link cleanedOwnText} cleans `xrio`'s own text, with the mark on each
 * line it cut.
 */
export const failToStart = Effect.fn("Output.failToStart")(
  function*(
    message: string,
    requestId: string | undefined,
    json: boolean,
    code: number,
    output: ReadonlyArray<string> = []
  ) {
    if (json) {
      return yield* failWith(new Internal({ message: [message, ...output].join("\n") }), requestId, true, code)
    }
    const own = yield* cleanedOwnText(message, (text) => printableMessage(text, false))
    const theirs = yield* Effect.forEach(output, (line) => cleanedOwnText(line, printable))
    yield* writeLine("stderr", [`xrio: ${own}`, ...theirs].join("\n"))
    return yield* new Exit({ code })
  }
)

/**
 * Ends a command that has no `--json` with `message` on standard error, as
 * `failToStart` writes it, and `code`.
 */
export const endWith = (message: string, code: number) => failToStart(message, randomUUID(), false, code)

/**
 * A path `xrio` holds, as a part of a line of its own ({@link OwnLine}): a
 * local file's name it made, or was given as the file to write, never a URL
 * it fetched. The cleaning of a URL's secrets reads any `word:` as a scheme,
 * so a Windows path's drive, as `C:`, would cut the path at its first `#`,
 * and the user could not find what was or was not written. So on Windows a
 * path that is a letter, `:` and `\`, as Windows resolves a path, followed
 * by no `:`, `?`, `*`, `@` or `/`, is written whole, escaped as
 * `printableLine` escapes it (`whole`): with no second scheme, no slash to
 * start an authority, no user info and no query, the cleaning would cut
 * nothing from it but at a `#`, which a Windows name may hold. Any other
 * path, and every path off Windows, a prefix the user gave included, as
 * `https://user:pw@host/…` or `C://user@host/…`, is cleaned with the rest
 * of its line, as any text of `xrio`'s is.
 */
export interface HeldPath {
  readonly _tag: "HeldPath"
  /** The path as the system names it, written whole, escaped once by `printableLine`. */
  readonly path: string
  /** The path as the line's text names it where the line is cleaned as one text, as `xrio` wrote it before. */
  readonly text: string
  readonly whole: boolean
}

/** A Windows path from a drive's root, with backslashes, and no `:`, `?`, `*`, `@` or `/` after its drive. */
const driveAbsolute = /^[A-Za-z]:\\[^:?*@/]*$/u

/**
 * `path` as a path `xrio` holds ({@link HeldPath}), on `platform`, this
 * process's by default, named by `text` where its line is cleaned as one
 * text: the path itself, or, where `xrio` wrote it escaped, as
 * `printableLine` escapes it, that, so that such a line reads as before.
 */
export const heldPath = (
  path: string,
  platform: NodeJS.Platform = process.platform,
  text: string = path
): HeldPath => ({ _tag: "HeldPath", path, text, whole: platform === "win32" && driveAbsolute.test(path) })

/**
 * A line of `xrio`'s own: a text, or parts, each a text or a path it holds
 * ({@link HeldPath}).
 */
export type OwnLine = string | ReadonlyArray<string | HeldPath>

/**
 * A line of `xrio`'s own ({@link OwnLine}) as an error carries it, beside
 * its message as a text ({@link ownLineText}), for the writer of `xrio`'s
 * own output to write its paths as {@link HeldPath} says, where every other
 * reader, a log, a span or an error body, reads the text, cleaned as
 * before.
 */
export const OwnLineSchema = Schema.Union([
  Schema.String,
  Schema.Array(Schema.Union([
    Schema.String,
    Schema.Struct({ _tag: Schema.Literal("HeldPath"), path: Schema.String, text: Schema.String, whole: Schema.Boolean })
  ]))
])

/** `line` as a text, each path it holds in its place as it was given. */
export const ownLineText = (line: OwnLine): string =>
  typeof line === "string" ? line : line.map((part) => typeof part === "string" ? part : part.text).join("")

/**
 * What `error` says as a line of `xrio`'s own: its `line`, where its words
 * name a path `xrio` holds ({@link OwnLineSchema}), and its `message`
 * otherwise.
 */
export const saidOf = (error: { readonly message: string; readonly line?: OwnLine | undefined }): OwnLine =>
  error.line ?? error.message

/** `line`'s parts, a text being one, to join with others' (`ownLineText` reads them as one text). */
export const ownLineParts = (line: OwnLine): ReadonlyArray<string | HeldPath> =>
  typeof line === "string" ? [line] : line

/** A text of `xrio`'s own as it reaches the terminal on one line (`printableMessage`). */
const onOneLineShown = (text: string) => printableMessage(text, false)

/**
 * `line`, a line of `xrio`'s own, cleaned as {@link cleanedOwnText} cleans a
 * text, after `shown`. A line in parts that holds a path, and whose every
 * path is written whole ({@link HeldPath}), has each text so cleaned by
 * itself, then given to `cleanedShown`, and each path escaped once by
 * `printableLine`, on every writer,
 * so that no control or format character it holds reaches the terminal,
 * with neither the line's cleaning nor the arguments' cut
 * ({@link ArgumentsCut}) reaching it; any other is cleaned as one text,
 * each path in its place as its line's text names it, so that off Windows
 * the line is written exactly as `xrio` wrote it before.
 */
const cleanedOwnLine = Effect.fn("Output.cleanedOwnLine")(function*(
  line: OwnLine,
  shown: (written: string) => string,
  cleanedShown: (cleaned: string) => string = (cleaned) => cleaned
) {
  if (
    typeof line === "string" || !line.some((part) => typeof part !== "string")
    || !line.every((part) => typeof part === "string" || part.whole)
  ) {
    return yield* cleanedOwnText(ownLineText(line), shown)
  }
  const written = yield* Effect.forEach(
    line,
    (part) =>
      typeof part === "string"
        ? Effect.map(cleanedOwnText(part, shown), cleanedShown)
        : Effect.succeed(printableLine(part.path))
  )
  // A text cut to its end ends with the mark, which a space keeps apart from a path after it.
  return written.map((part, at) =>
    part.endsWith(urlSecretsLeftOut) && typeof line[at + 1] === "object" ? `${part} ` : part
  ).join("")
})

/**
 * Writes `message` as a line of `xrio`'s on standard error, as a warning that
 * does not end the fetch: a text cleaned as {@link cleanedOwnText} cleans
 * one. A line in parts whose every path is written whole ({@link HeldPath})
 * has each text so cleaned by itself, a reason in it included, and each
 * path escaped by `printableLine` alone, with neither the line's cleaning nor the
 * arguments' cut ({@link ArgumentsCut}) reaching it; any other is cleaned
 * as one text, its paths in their places. When standard error cannot take
 * it, it fails with `Exit` as for an internal failure, as `writeLine` does,
 * for a caller that must go on regardless to let go of.
 */
export const warn = Effect.fn("Output.warn")(function*(message: OwnLine) {
  yield* writeLine("stderr", `xrio: ${yield* cleanedOwnLine(message, onOneLineShown)}`)
})

/**
 * Writes `message`, a line of `xrio`'s on standard error as `warn` writes
 * one, followed by `flag` with `value`, a value the user is to give back to
 * a command, as one word a POSIX shell reads back as it is: `flag=value`,
 * which a value that starts with `-` cannot be taken apart from, bare when
 * it holds only characters no shell reads otherwise and in single quotes
 * otherwise. `value` is not cleaned of what reads as a URL's secrets, as
 * `message` is: it is a cursor the Engine gave, its opaque text. A value
 * holding a character `onOneLine` escapes, a control or format character or
 * a line or paragraph separator, cannot be written so that it reads back,
 * so `otherwise` is written in place of the whole line.
 */
export const warnWithArgument = Effect.fn("Output.warnWithArgument")(
  function*(message: string, flag: string, value: string, otherwise: string) {
    if (onOneLine(value) !== value) {
      yield* warn(otherwise)
    } else {
      const word = `${flag}=${value}`
      const said = yield* cleanedOwnText(message, (text) => printableMessage(text, false))
      yield* writeLine(
        "stderr",
        `xrio: ${said} ${/^[\w./=:@%+,-]+$/u.test(word) ? word : `'${insideShellQuotes(word)}'`}`
      )
    }
  }
)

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
  function*(path: string, data: { readonly screenshot?: { readonly data: string } }, whyNone: string) {
    if (data.screenshot === undefined) return yield* sayNoScreenshot(path, whyNone)
    const fileSystem = yield* FileSystem.FileSystem
    return yield* fileSystem.writeFile(path, Buffer.from(data.screenshot.data, "base64")).pipe(
      // The path can name a URL, and the file system's error repeats it; this function's span records it.
      Effect.mapError((error) => CallerText.withoutPathSecrets(error, path))
    )
  }
)
