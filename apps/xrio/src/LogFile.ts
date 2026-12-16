// SPDX-License-Identifier: AGPL-3.0-only
import { Storage, SystemErrors } from "@xrio-ai/engine"
import { Duration, Effect, Logger, type LogLevel } from "effect"
import { type FileHandle, open, rename } from "node:fs/promises"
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

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error)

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
 * line's arguments (`cleanedJsonLine`, `ArgumentsCut`), to the file at
 * `file`, appended, with the scope it is made in: lines are kept in memory and written once a
 * second, and once more as the scope closes, so that logging never waits on
 * the disk. The file is made readable and writable by this user alone,
 * `0600`, an older one tightened to it; on Windows it takes the access list
 * of its folder, which in the state directory, opened private, is this
 * account's alone. A line that would take it past `limit` bytes
 * ({@link maxBytes} by default) first moves it to its rotated copy
 * ({@link rotatedPath}), replacing an older one, and starts a new one; a
 * single line longer than that is written whole to a new file. The file is
 * opened as the logger is made, so that it is there before anything is
 * logged. A file that cannot be opened or written takes no more lines: the
 * logger warns once, through the loggers in place before it, and the Engine
 * goes on.
 */
const make = Effect.fnUntraced(function*(file: string, limit: number = maxBytes) {
  const cut = yield* ArgumentsCut
  // The loggers before this one, standard error's, which the warning of a failed write goes to alone.
  const others = yield* Logger.CurrentLoggers
  let handle: FileHandle | undefined
  let size = 0
  let failed = false

  const openFile = async () => {
    const opened = await open(file, "a", Storage.privateFile)
    try {
      // A file made here has the mode, but for the umask; one already there is tightened, whatever it had.
      if (process.platform !== "win32") await opened.chmod(Storage.privateFile)
      size = (await opened.stat()).size
    } catch (error) {
      await opened.close().catch(() => undefined)
      throw error
    }
    handle = opened
  }

  const close = async () => {
    const closing = handle
    handle = undefined
    await closing?.close()
  }

  // A file removed meanwhile, as by its user, leaves nothing to keep: a new one starts all the same.
  const rotate = async () => {
    await close()
    await rename(file, rotatedPath(file)).catch((error: unknown) => {
      if (!SystemErrors.isMissing(error)) throw error
    })
    await openFile()
  }

  // A step on the file, which, once one has failed, is not tried again: the first failure warns, and no other does.
  const attempt = (step: () => Promise<void>) =>
    failed ? Effect.void : Effect.tryPromise({ try: step, catch: reasonOf }).pipe(
      Effect.catch((reason) => {
        failed = true
        return Effect.promise(() => close().catch(() => undefined)).pipe(
          Effect.andThen(
            Effect.logWarning("The log file cannot be written, so the Engine writes no more of its log there").pipe(
              Effect.annotateLogs({ file, reason }),
              Effect.provideService(Logger.CurrentLoggers, others)
            )
          )
        )
      })
    )

  // The lines of one flush, in as few writes as the limit allows: each run after the first in a new file.
  const writeLines = (lines: ReadonlyArray<string>) => {
    const { runs, last } = runsOf(lines, size, limit)
    return Effect.forEach(runs, (run, index) =>
      attempt(async () => {
        if (index > 0) await rotate()
        if (run !== "") await handle?.appendFile(run)
        if (index === runs.length - 1) size = last
      }), { discard: true })
  }

  // Opened now, so that the file is there once the Engine starts, whether or not it logs, and one that cannot be
  // written is told as it starts. The close is added before the batch's own finalizer, so that it runs after it: the
  // last lines are written, then the file closed.
  yield* attempt(openFile)
  yield* Effect.addFinalizer(() => Effect.promise(() => close().catch(() => undefined)))
  return yield* Logger.batched(jsonLineLogger((line) => cleanedJsonLine(line, cut)), {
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
