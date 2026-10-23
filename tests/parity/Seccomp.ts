// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { type Connection, Seccomp } from "@xrio/driver"
import { Effect } from "effect"

/**
 * The browser's one process of `type`, as `SystemInfo.getProcessInfo` names
 * it, by its id and threads, with the browser process's id, once each thread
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
  const browserSeccomp = yield* Seccomp.ofProcess(browserProcess.id)
  assert.isDefined(browserSeccomp.filterCount, "the kernel reports each thread's Seccomp_filters")
  const all = yield* Seccomp.threads(sandboxedProcess.id)
  assert.isNotEmpty(all)
  assert.deepStrictEqual(
    all.filter((thread) => Seccomp.filtered(browserSeccomp, thread) !== true),
    [],
    `every thread has more filters than the browser process's ${browserSeccomp.filterCount}`
  )
  return { processId: sandboxedProcess.id, browserProcessId: browserProcess.id, threads: all }
})
