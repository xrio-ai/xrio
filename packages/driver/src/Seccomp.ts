// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Schema, SchemaTransformation } from "effect"

/**
 * What Linux reports of a thread's seccomp in its `/proc` status file: its
 * mode, which a kernel without seccomp leaves out, and its count of filters,
 * which kernels before 5.9 leave out.
 */
export interface ThreadSeccomp {
  readonly name: string | undefined
  readonly mode: number | undefined
  readonly filterCount: number | undefined
}

/**
 * A field of a `/proc` status file, which Linux writes on a line of its own:
 * its name, a colon and a tab, then the value. A line break is only ever
 * `\n`, which Linux escapes in a thread's name, while a regular expression's
 * lines also end at `\r` and at Unicode's line separators.
 */
const statusField = (status: string, name: string) => {
  const prefix = `${name}:\t`
  return status.split("\n").find((line) => line.startsWith(prefix))?.slice(prefix.length)
}

/** A number Linux writes in decimal, of the digits `pattern` allows. */
const decimal = (pattern: RegExp) =>
  Schema.String.check(Schema.isPattern(pattern)).pipe(
    Schema.decodeTo(Schema.Int, SchemaTransformation.numberFromString)
  )

/**
 * A thread's seccomp fields as its status file writes them, each undefined
 * where the file has none: the mode is 0 without a filter, 1 in strict mode
 * and 2 with filters.
 */
const StatusFields = Schema.Struct({
  name: Schema.UndefinedOr(Schema.String),
  mode: Schema.UndefinedOr(decimal(/^[012]$/)),
  filterCount: Schema.UndefinedOr(decimal(/^[0-9]+$/))
})

const decodeStatusFields = Schema.decodeUnknownEffect(StatusFields)

/**
 * A thread's seccomp, from its `/proc` status file. Fails on a mode or count
 * of filters that is not one Linux writes, rather than judging the thread by
 * it.
 */
export const parseStatus = Effect.fn("Seccomp.parseStatus")(function*(status: string) {
  const fields: ThreadSeccomp = yield* decodeStatusFields({
    name: statusField(status, "Name"),
    mode: statusField(status, "Seccomp"),
    filterCount: statusField(status, "Seccomp_filters")
  })
  return fields
})

/**
 * Whether `thread` runs under a seccomp filter that `browserProcess`, the
 * browser's main process, does not, as a thread in Chromium's sandbox does:
 * Chromium leaves the browser process without one. Inside a container, every
 * thread also carries the container's own filter, so only a count above the
 * browser process's shows Chromium's. Without counts, before Linux 5.9, only
 * the mode tells, and only where the browser process runs under no filter;
 * otherwise this cannot tell, and is undefined. A kernel without seccomp
 * filters nothing.
 */
export const filtered = (browserProcess: ThreadSeccomp, thread: ThreadSeccomp): boolean | undefined => {
  if (thread.mode === undefined) return false
  if (browserProcess.filterCount !== undefined && thread.filterCount !== undefined) {
    return thread.filterCount > browserProcess.filterCount
  }
  // Mode 2 is a filter's.
  return browserProcess.mode === 0 ? thread.mode === 2 : undefined
}

/** The seccomp of process `processId`, as its main thread has it. */
export const ofProcess = Effect.fn("Seccomp.ofProcess")(function*(processId: number) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* parseStatus(yield* fileSystem.readFileString(`/proc/${processId}/status`))
})

/**
 * The seccomp of each thread of process `processId`. A thread that ends
 * while it is read is left out; any other failure to read or parse one
 * fails.
 */
export const threads = Effect.fn("Seccomp.threads")(function*(processId: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const ids = yield* fileSystem.readDirectory(`/proc/${processId}/task`)
  const statuses = yield* Effect.forEach(
    ids,
    (id) =>
      fileSystem.readFileString(`/proc/${processId}/task/${id}/status`).pipe(Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(undefined)
      ))
  )
  return yield* Effect.forEach(statuses.filter((status) => status !== undefined), parseStatus)
})
