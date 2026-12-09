// SPDX-License-Identifier: AGPL-3.0-only
// The calls about a launch's directory through a worker, with a stand-in for
// the worker's script (DirectoryCallsStandIn.ts), which calls nothing of
// Windows', so that they run on every system; the worker's own calls on
// Windows are held by WindowsAbandoned.test.ts.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as WindowsDirectoryCalls from "../src/WindowsDirectoryCalls.ts"

const standIn = new URL("./DirectoryCallsStandIn.ts", import.meta.url)

describe("WindowsDirectoryCalls.throughWorker", () => {
  it.live(
    "answers a call sent to the worker started after one failed, though the failed one exits while it waits",
    () =>
      Effect.gen(function*() {
        const calls = WindowsDirectoryCalls.throughWorker(standIn)
        const failed = yield* Effect.flip(calls.open("throw", 0))
        assert.include(failed.reason, "failed: a stand-in's uncaught error")
        // Sent to the worker started in place of the failed one, which Node ends after its error, and held there
        // until well past that end, so that the end comes while this call waits.
        const opened = yield* calls.open("hold:500", 0)
        assert.deepStrictEqual(opened, { handle: 1n, kind: "directory" })
      }),
    20_000
  )
})
