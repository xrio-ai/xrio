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
   * The memory it takes, in bytes, as its system measures it. On Linux, its
   * proportional set size: the memory it has resident, each page shared
   * with other processes counted in equal parts among them, so that the
   * processes of a browser add up to what they take together. On macOS, its
   * physical footprint, and on Windows, its private bytes: the memory it
   * holds alone, resident or not, which each system gives as a process's
   * own and Chromium's own measures read as its footprint; neither system
   * tells a shared page's part.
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

/** The memory of one of a browser's processes could not be read. */
export class MemoryUnread extends Schema.TaggedError<MemoryUnread>()("MemoryUnread", {
  /** The process's id. */
  id: Schema.Number,
  reason: Schema.String
}) {}

/**
 * How the memory of a process is read, by the measure its system gives a
 * process's own memory: on Linux, its proportional set size; on macOS and
 * Windows, the figure that system gives for memory a process holds alone
 * ({@link ProcessMemory}'s `bytes`).
 */
export interface Reader {
  /** The memory the process `id` takes, in bytes, or undefined once it has ended. */
  readonly bytesOf: (id: number) => Effect.Effect<number | undefined, MemoryUnread>
}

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
 * On Linux, the reader of a process's proportional set size from its
 * `/proc` file `smaps_rollup`.
 */
export const procReader = Effect.fn("BrowserMemory.procReader")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const reader: Reader = {
    bytesOf: Effect.fn("BrowserMemory.proportionalSetSizeOf")(function*(id: number) {
      return yield* fileSystem.readFileString(`/proc/${id}/smaps_rollup`).pipe(
        Effect.flatMap(parseSmapsRollup),
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && ended(error),
          () => Effect.undefined
        ),
        Effect.mapError((error) => new MemoryUnread({ id, reason: error.message }))
      )
    })
  }
  return reader
})

/**
 * The memory each of the browser's processes of a type `included` takes, of
 * those it lists, read by `reader`; a process that ends while it is read is
 * left out. Fails when one cannot be read, and when the browser does not
 * list them within `timeout`.
 */
export const processes = Effect.fn("BrowserMemory.processes")(function*(
  connection: Connection.Connection,
  timeout: Duration.Input,
  included: (type: string) => boolean,
  reader: Reader
) {
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {}, { timeout })
  const measured = yield* Effect.forEach(
    processInfo.filter(({ type }) => included(type)),
    ({ id, type }) =>
      reader.bytesOf(id).pipe(
        Effect.map((bytes): ReadonlyArray<ProcessMemory> => bytes === undefined ? [] : [{ type, id, bytes }])
      )
  )
  return measured.flat()
})
