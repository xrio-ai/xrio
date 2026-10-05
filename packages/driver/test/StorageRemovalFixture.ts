// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { open } from "node:fs/promises"
import type * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"

const record = Effect.fn("StorageRemovalFixture.record")((
  directory: string,
  name: string,
  contents: string
) =>
  Effect.promise(async () => {
    const file = await open(`${directory}/${name}`, "wx", 0o600)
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

/** Persist a test-only caller result outside the Run before consuming native proof. */
export const recordRemoval = Effect.fn("StorageRemovalFixture.recordRemoval")((
  directory: string,
  run: typeof NodeBrowserOwner.OwnedRun.Type,
  browserStatus: number
) => record(directory, `removed-${run.runId}`, `XRIO_TEST_REMOVED 1 ${run.rootId} ${run.runId} ${browserStatus}\n`))

/** Persist an observed unstarted discard without inventing a browser terminal status. */
export const recordDiscard = Effect.fn("StorageRemovalFixture.recordDiscard")((
  directory: string,
  run: typeof NodeBrowserOwner.OwnedRun.Type
) => record(directory, `discard-observed-${run.runId}`, `XRIO_TEST_DISCARDED 1 ${run.rootId} ${run.runId}\n`))
