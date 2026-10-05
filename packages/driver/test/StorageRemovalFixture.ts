// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { open } from "node:fs/promises"
import type * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"

/** Persist a test-only caller result outside the Run before consuming native proof. */
export const recordRemoval = Effect.fn("StorageRemovalFixture.recordRemoval")((
  directory: string,
  run: typeof NodeBrowserOwner.OwnedRun.Type,
  browserStatus: number
) =>
  Effect.promise(async () => {
    const contents = `XRIO_TEST_REMOVED 1 ${run.rootId} ${run.runId} ${browserStatus}\n`
    const file = await open(`${directory}/removed-${run.runId}`, "wx", 0o600)
    try {
      await file.writeFile(contents)
      await file.sync()
    } finally {
      await file.close()
    }
    const parent = await open(directory, "r")
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
    return contents
  })
)
