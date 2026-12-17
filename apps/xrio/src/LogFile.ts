// SPDX-License-Identifier: AGPL-3.0-only
import { Storage, SystemErrors } from "@xrio-ai/engine/Settings"
import { Duration, Effect, Logger, type LogLevel, Schema } from "effect"
import { constants } from "node:fs"
import { type FileHandle, lstat, open, rename } from "node:fs/promises"
import { nameOf } from "xrio-contract/windows"
import { ArgumentsCut, cleanedJsonLine, jsonLineLogger } from "./Output.ts"

/**
 * The log file an Engine started in the background writes, in its state
 * directory: a client that starts one passes its path as `xrio serve
 * --log-file`, since that Engine has no standard error anyone reads.
 */
export const fileName = "engine.log"

/**
 * How large the log file grows before it is rotated: a line that would take
 * it past this starts a new file, the old one kept as the one rotated copy
 * ({@link rotatedPath}), so that the two hold at most about twice this.
 */
export const maxBytes = 5 * 1024 * 1024

/** The rotated copy of the log file at `file`: the one before it, which the next rotation replaces. */
export const rotatedPath = (file: string) => `${file}.1`

/**
 * The level an Engine started in the background logs at when the command
 * that started it was given no `--log-level`: warnings and worse, such as a
 * browser that stopped answering, and none of the lines each request logs.
 */
export const defaultLevel: LogLevel.LogLevel = "Warn"

/** `level` as `--log-level` takes it. */
export const levelWord = (level: LogLevel.LogLevel) => level.toLowerCase()

/**
 * How long the log's lines wait before they are written: a logger only puts
 * a line in memory, so that no request waits on the disk, and the lines are
 * written together after this, and as the Engine stops.
 */
const flushEvery = Duration.seconds(1)

/** A step on the log file that failed, and why. */
class LogFileFailed extends Schema.TaggedError<LogFileFailed>()("LogFileFailed", { reason: Schema.String }) {}

const failedWith = (error: unknown) =>
  new LogFileFailed({ reason: error instanceof Error ? error.message : String(error) })

/** `step` on the log file, an Effect that fails with `LogFileFailed`, which the logger turns into its one warning. */
const onFile = <A>(step: () => Promise<A>) => Effect.tryPromise({ try: step, catch: failedWith })

/** A step on the log file that found nothing at its path, which is no failure for a look or a move. */
class NothingThere extends Schema.TaggedError<NothingThere>()("NothingThere", {}) {}

/** `step` on the log file, a failure `LogFileFailed`; nothing at the path gives `undefined`. */
const unlessMissing = <A>(step: () => Promise<A>) =>
  Effect.tryPromise({
    try: step,
    catch: (cause) => SystemErrors.isMissing(cause) ? new NothingThere() : failedWith(cause)
  }).pipe(Effect.catchTag("NothingThere", () => Effect.succeed(undefined)))

/**
 * How the log file is opened: read too, for its last byte, appended to, made
 * when it is not there, and never through a link at its path, which an open
 * refuses itself, so that one swapped in after the path was looked at is
 * refused as well (on Windows, where there is no such flag, the path is
 * looked at alone).
 */
const appending = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW

/**
 * A URL in a log line: from its scheme to the first space, double quote or
 * angle bracket. An apostrophe is read as the URL's own, since a path may hold
 * one, and one that closes the text around the URL is split from it after.
 */
const urlInText = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"<>]+/giu

/** How many times `text` holds `character`. */
const countOf = (text: string, character: string) => text.split(character).length - 1

/**
 * `found`, a URL as `urlInText` matched it, split from the punctuation that
 * closes the text around it: a mark that ends a sentence, an apostrophe, as
 * the closing quote of `'https://a.example/b'`, and a closing bracket the URL
 * opened none of, as the `)` of `(see https://a.example/b)`. Only these marks
 * are split off, and the rest of the URL is cut to its origin all the same.
 */
const splitClosing = (found: string) => {
  let url = found
  for (;;) {
    const last = url.at(-1) ?? ""
    const unopened = (last === ")" && countOf(url, ")") > countOf(url, "("))
      || (last === "]" && countOf(url, "]") > countOf(url, "["))
      || (last === "}" && countOf(url, "}") > countOf(url, "{"))
    if (!".,;:!?'".includes(last) && !unopened) break
    url = url.slice(0, -1)
  }
  return { url, after: found.slice(url.length) }
}

/**
 * `text` with each URL in it written as its origin alone, an IPv6 host's
 * brackets and a path's brackets read as the URL's own, but for one that has
 * no origin, as a `data:` URL, and for the punctuation that closes the text
 * around it: a URL's path can carry a token, as a link that resets a password
 * does, and the log file outlasts the Engine, so it names the sites the Engine
 * reached and no more of their URLs.
 */
const withOriginsOnly = (text: string): string =>
  text.replace(urlInText, (found) => {
    const { after, url } = splitClosing(found)
    const origin = URL.parse(url)?.origin
    return origin === undefined || origin === "null" ? found : `${origin}${after}`
  })

/**
 * `lines`, each with its line break, in runs to write in turn to a log file
 * that holds `size` bytes, each run after the first to a new file, which
 * starts before a line that would take the file past `limit`, unless the
 * file is empty, so that a line longer than that is written whole; with the
 * size of the last file once they are written. A first run can be empty,
 * when the first line already starts a new file.
 */
const runsOf = (lines: ReadonlyArray<string>, size: number, limit: number) => {
  const runs: Array<string> = []
  let run = ""
  let bytes = size
  for (const line of lines) {
    const text = `${line}\n`
    const length = Buffer.byteLength(text)
    if (bytes > 0 && bytes + length > limit) {
      runs.push(run)
      run = ""
      bytes = 0
    }
    run += text
    bytes += length
  }
  runs.push(run)
  return { runs, last: bytes }
}

/**
 * A logger that writes each log line, JSON as on standard error
 * (`jsonLineLogger`), cleaned as standard error's lines are of a URL's query,
 * fragment and user info, a proxy's password among them, and of the command
 * line's arguments (`cleanedJsonLine`, `ArgumentsCut`), and with each URL
 * written as its origin alone ({@link withOriginsOnly}), to the file at
 * `file`, appended, with the scope it is made in: lines are kept in memory
 * and written once a second, and once more as the scope closes, so that
 * logging never waits on the disk. The file is made readable and writable by this user alone,
 * `0600`, an older one tightened to it; on Windows it takes the access list
 * of its folder, which in the state directory, opened private, is this
 * account's alone. A line that would take it past `limit` bytes
 * ({@link maxBytes} by default) first moves it to its rotated copy
 * ({@link rotatedPath}), replacing an older one, and starts a new one; a
 * single line longer than that is written whole to a new file. The file is
 * opened as the logger is made, so that it is there before anything is
 * logged. A path that names something other than a regular file, as a
 * folder, a named pipe, which an open could wait on, or a link, which is not
 * followed, even one swapped in as the file is opened, is not opened, nor, on
 * Windows, a path Windows reads as a pipe's or a device's name, refused as a
 * config file's path is; a file whose last line a write cut short, as on a
 * full disk, has that line ended first. A file
 * that cannot be opened or written takes no more lines: the
 * logger warns once, through the loggers in place before it, and the Engine
 * goes on.
 */
const make = Effect.fn("LogFile.make")(function*(file: string, limit: number = maxBytes) {
  const cut = yield* ArgumentsCut
  // The loggers before this one, standard error's, which the warning of a failed write goes to alone.
  const others = yield* Logger.CurrentLoggers
  let handle: FileHandle | undefined
  let size = 0
  let failed = false

  // The file opened, its handle given, with `size` set to its size.
  const openFile = Effect.fn("LogFile.openFile")(function*() {
    // On Windows, the path is first held to how Windows reads a file's path, as a config file's is, so that a pipe's
    // or a device's name is refused before the look below, which opens what it names there.
    const problem = yield* Storage.windowsProblemOf(file, nameOf)
    if (problem !== undefined) return yield* new LogFileFailed({ reason: problem })
    // A link, as one to another of this user's files, is refused like a folder or a named pipe, which an open could
    // wait on; one swapped in after this look is refused by the open itself (`appending`).
    const found = yield* unlessMissing(() => lstat(file))
    if (found !== undefined && !found.isFile()) {
      return yield* new LogFileFailed({ reason: "it is not a regular file" })
    }
    const opened = yield* onFile(() => open(file, appending, Storage.privateFile))
    yield* Effect.gen(function*() {
      // A file made here has the mode, but for the umask; one already there is tightened, whatever it had.
      if (process.platform !== "win32") yield* onFile(() => opened.chmod(Storage.privateFile))
      size = (yield* onFile(() => opened.stat())).size
      // A last line a write cut short, as on a full disk, is ended, so that the next line starts a line of its own.
      if (size > 0) {
        const last = Buffer.alloc(1)
        yield* onFile(() => opened.read(last, 0, 1, size - 1))
        if (last[0] !== 0x0a) {
          yield* onFile(() => opened.appendFile("\n"))
          size += 1
        }
      }
    }).pipe(Effect.onError(() => Effect.ignore(onFile(() => opened.close()))))
    return opened
  })

  const close = Effect.suspend(() => {
    const closing = handle
    handle = undefined
    return closing === undefined ? Effect.void : onFile(() => closing.close())
  })

  // A file removed meanwhile, as by its user, leaves nothing to keep: a new one starts all the same.
  const rotate = Effect.fn("LogFile.rotate")(function*() {
    yield* close
    yield* unlessMissing(() => rename(file, rotatedPath(file)))
    handle = yield* openFile()
  })

  // A step on the file, which, once one has failed, is not tried again: the first failure warns, and no other does.
  const attempt = (step: Effect.Effect<void, LogFileFailed>) =>
    Effect.suspend(() =>
      failed ? Effect.void : step.pipe(
        Effect.catchTag("LogFileFailed", ({ reason }) => {
          failed = true
          return close.pipe(
            Effect.ignore,
            Effect.andThen(
              Effect.logWarning("The log file cannot be written, so the Engine writes no more of its log there").pipe(
                Effect.annotateLogs({ file, reason }),
                Effect.provideService(Logger.CurrentLoggers, others)
              )
            )
          )
        })
      )
    )

  // The lines of one flush, in as few writes as the limit allows: each run after the first in a new file.
  const writeLines = (lines: ReadonlyArray<string>) => {
    const { runs, last } = runsOf(lines, size, limit)
    return Effect.forEach(runs, (run, index) =>
      attempt(Effect.gen(function*() {
        if (index > 0) yield* rotate()
        const writing = handle
        if (run !== "" && writing !== undefined) yield* onFile(() => writing.appendFile(run))
        if (index === runs.length - 1) size = last
      })), { discard: true })
  }

  // Opened now, so that the file is there once the Engine starts, whether or not it logs, and one that cannot be
  // written is told as it starts. The close is added before the batch's own finalizer, so that it runs after it: the
  // last lines are written, then the file closed.
  yield* attempt(Effect.map(openFile(), (opened) => {
    handle = opened
  }))
  yield* Effect.addFinalizer(() => Effect.ignore(close))
  return yield* Logger.batched(jsonLineLogger((line) => cleanedJsonLine(line, (text) => withOriginsOnly(cut(text)))), {
    window: flushEvery,
    flush: writeLines
  })
})

/**
 * The log's loggers with one more, which writes the log to `file` as
 * {@link make} does, for as long as the layer lasts, beside the others, at
 * the level they log at.
 */
export const layer = (file: string, limit?: number) => Logger.layer([make(file, limit)], { mergeWithExisting: true })
