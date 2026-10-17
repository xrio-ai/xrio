// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { Connection } from "@xrio/driver"
import { Effect, FileSystem } from "effect"

/** A field of a `/proc` status file. */
const statusField = (status: string, name: string) => status.match(new RegExp(`^${name}:\\s*(.*)$`, "mu"))?.[1]

/**
 * How many seccomp filters the kernel applies to a thread, from its status
 * file. Inside a container, every thread also carries the container's own, so
 * only a count above the browser process's, which Chromium leaves without a
 * filter, shows Chromium's.
 */
const filterCount = (status: string) => {
  const count = statusField(status, "Seccomp_filters")
  return count === undefined ? undefined : Number(count)
}

/**
 * Each thread of a process, by its name and its count of seccomp filters. A
 * thread that ends while it is read is left out; any other failure to read one
 * fails.
 */
const threads = Effect.fn("Seccomp.threads")(function*(pid: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const ids = yield* fileSystem.readDirectory(`/proc/${pid}/task`)
  const statuses = yield* Effect.forEach(
    ids,
    (id) =>
      fileSystem.readFileString(`/proc/${pid}/task/${id}/status`).pipe(Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(undefined)
      ))
  )
  return statuses.flatMap((status) =>
    status === undefined ? [] : [{ name: statusField(status, "Name"), filterCount: filterCount(status) }]
  )
})

/**
 * The browser's one process of `type`, as `SystemInfo.getProcessInfo` names
 * it, by its id and threads, with the browser process's id, once each thread
 * is found to carry more seccomp filters than the browser process: Chromium's
 * sandbox covers them all.
 */
export const sandboxedThreads = Effect.fn("Seccomp.sandboxedThreads")(function*(
  connection: Connection.Connection,
  type: string
) {
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
  const only = (wanted: string) => {
    const found = processInfo.filter((info) => info.type === wanted)
    assert.lengthOf(found, 1, JSON.stringify(processInfo))
    const [info] = found
    assert.isDefined(info)
    return info
  }
  const browserProcess = only("browser")
  const sandboxedProcess = only(type)
  const fileSystem = yield* FileSystem.FileSystem
  const browserFilterCount = filterCount(yield* fileSystem.readFileString(`/proc/${browserProcess.id}/status`))
  assert.isDefined(browserFilterCount, "the kernel reports each thread's Seccomp_filters")
  const all = yield* threads(sandboxedProcess.id)
  assert.isNotEmpty(all)
  assert.deepStrictEqual(
    all.filter((thread) => thread.filterCount === undefined || thread.filterCount <= browserFilterCount),
    [],
    `every thread has more filters than the browser process's ${browserFilterCount}`
  )
  return { processId: sandboxedProcess.id, browserProcessId: browserProcess.id, threads: all }
})
