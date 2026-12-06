// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A worker of `Downloads.integration.test.ts`' `watchFirstFiles`: lists each
 * directory `workerData` names, over and over until the worker is ended, and
 * opens each new file whose name is Chromium's for a temporary file, posting
 * its path and descriptor. A file gone between the listing and the open is
 * not posted. Descriptors are the process's, so the test's thread reads what
 * was opened here, and it closes them: the worker is started without tracking
 * them, so its end closes none. It posts `"listed"` once every directory has
 * been listed, which the test's first download waits for; files found during
 * that first listing are posted as they are opened.
 *
 * A loop of its own, and not the system's events for the directories: a
 * download's first file lives for milliseconds, and on a busy Mac the event
 * for it came after Chromium had deleted it in 20 of 23 downloads.
 */
import { openSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { parentPort, workerData } from "node:worker_threads"

/** The name Chromium gives a temporary file it creates in a directory (`base::CreateTemporaryFileInDir`). */
const temporaryName = /^\.org\.chromium\.Chromium\.[A-Za-z0-9]{6}$/u

/** Posts `message` to the test's thread. */
const post = (message: unknown) =>
  // A worker's port takes no origin: the rule is for a window's `postMessage`.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  parentPort?.postMessage(message)

const directories: ReadonlyArray<string> = Array.isArray(workerData) ? workerData.map(String) : []
const opened = new Set<string>()
let listed = false
for (;;) {
  for (const directory of directories) {
    let names: ReadonlyArray<string> = []
    try {
      names = readdirSync(directory)
    } catch {
      // A directory that cannot be listed is looked at again on the next pass.
    }
    for (const name of names) {
      const path = join(directory, name)
      if (!temporaryName.test(name) || opened.has(path)) continue
      opened.add(path)
      try {
        post({ path, descriptor: openSync(path, "r") })
      } catch {
        // Gone before it could be opened: nothing of it can be read.
      }
    }
  }
  if (!listed) {
    listed = true
    post("listed")
  }
}
