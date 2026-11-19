// SPDX-License-Identifier: AGPL-3.0-only
import { type Duration, Effect, FileSystem, type PlatformError, Schema, SchemaTransformation } from "effect"
import type * as Connection from "./Connection.ts"

/** One of a browser's processes, and the memory it takes. */
export interface ProcessMemory {
  /**
   * What the process is, as `SystemInfo.getProcessInfo` names it: `browser`,
   * `renderer`, `GPU`, or a utility process's service, such as
   * `network.mojom.NetworkService`.
   */
  readonly type: string
  /** Its process id. */
  readonly id: number
  /**
   * Its proportional set size, in bytes: the memory it has resident, each
   * page shared with other processes counted in equal parts among them, so
   * that the processes of a browser add up to what they take together.
   */
  readonly bytes: number
}

/** A number of kibibytes as Linux writes it in `/proc`: decimal digits, then ` kB`. */
const Kibibytes = Schema.String.check(Schema.isPattern(/^[0-9]+ kB$/)).pipe(
  Schema.decodeTo(
    Schema.Int,
    SchemaTransformation.transform({
      decode: (value) => Number(value.slice(0, -" kB".length)),
      encode: (value) => `${value} kB`
    })
  )
)

const decodeKibibytes = Schema.decodeUnknownEffect(Kibibytes)

/**
 * A process's proportional set size, in bytes, from its `/proc` file
 * `smaps_rollup`, whose `Pss` field is the sum of its mappings'. Linux
 * writes each field on a line of its own: its name and a colon, spaces that
 * align the values, then the value in kibibytes. Fails on a file without
 * the field, or with one Linux does not write, rather than taking it for
 * none.
 */
export const parseSmapsRollup = Effect.fn("BrowserMemory.parseSmapsRollup")(function*(smapsRollup: string) {
  const line = smapsRollup.split("\n").find((candidate) => candidate.startsWith("Pss:"))
  const kibibytes = yield* decodeKibibytes(line?.slice("Pss:".length).trimStart())
  return kibibytes * 1024
})

/**
 * Whether `processes` can tell the browser's memory here: on Linux, the only
 * system whose processes' proportional set sizes can be read without
 * starting a program.
 */
export const measurable = process.platform === "linux"

/**
 * Whether reading a process's `/proc` file failed because the process has
 * ended: Linux answers ENOENT once it is reaped, and ESRCH while it has
 * exited and is not yet, which Effect's file system reports as an unknown
 * error.
 */
const ended = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" || (
    error.reason._tag === "Unknown"
    && error.reason.cause instanceof Error
    && "code" in error.reason.cause
    && error.reason.cause.code === "ESRCH"
  )

/**
 * The memory each of the browser's processes of a type `included` takes, of
 * those it lists, read from `/proc`; a process that ends while it is read is
 * left out. Only where the browser's memory is `measurable`: elsewhere,
 * Linux's `/proc` cannot be read, and this fails. Fails as well when the
 * browser does not list them within `timeout`.
 */
export const processes = Effect.fn("BrowserMemory.processes")(function*(
  connection: Connection.Connection,
  timeout: Duration.Input,
  included: (type: string) => boolean
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {}, { timeout })
  const measured = yield* Effect.forEach(
    processInfo.filter(({ type }) => included(type)),
    ({ id, type }) =>
      fileSystem.readFileString(`/proc/${id}/smaps_rollup`).pipe(
        Effect.flatMap(parseSmapsRollup),
        Effect.map((bytes): ReadonlyArray<ProcessMemory> => [{ type, id, bytes }]),
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && ended(error),
          () => Effect.succeed([])
        )
      )
  )
  return measured.flat()
})
