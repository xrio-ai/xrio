// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { type Connection, Seccomp } from "@xrio-dev/driver"
import { startOf } from "@xrio-dev/driver/test/Processes"
import { Effect } from "effect"

/**
 * The browser's one process of `type`, as `SystemInfo.getProcessInfo` names
 * it, by its id and threads, with its own start, read as soon as the
 * browser named it (`startOf`), and the browser process's id, once each thread
 * is found to carry more seccomp filters than the browser process: Chromium's
 * sandbox covers them all (`Seccomp.filtered`).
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
  // Its start, read before anything is awaited after the browser named it, for a test that signals it later.
  const started = startOf(sandboxedProcess.id)
  const threads = yield* filteredThreads(browserProcess.id, sandboxedProcess.id)
  return { processId: sandboxedProcess.id, browserProcessId: browserProcess.id, started, threads }
})

/**
 * The threads of process `processId`, once each is found to carry more
 * seccomp filters than the browser process `browserProcessId`: Chromium's
 * sandbox covers them all (`Seccomp.filtered`). Fails first where the kernel
 * reports no count of filters, which inside a container, where the browser
 * process runs under the container's own filter, leaves nothing to compare.
 */
export const filteredThreads = Effect.fn("Seccomp.filteredThreads")(function*(
  browserProcessId: number,
  processId: number
) {
  const browserSeccomp = yield* Seccomp.ofProcess(browserProcessId)
  assert.isDefined(browserSeccomp.filterCount, "the kernel reports each thread's Seccomp_filters")
  const all = yield* Seccomp.threads(processId)
  assert.isNotEmpty(all)
  assert.deepStrictEqual(
    all.filter((thread) => Seccomp.filtered(browserSeccomp, thread) !== true),
    [],
    `every thread of process ${processId} has more filters than the browser process's ${browserSeccomp.filterCount}`
  )
  return all
})
