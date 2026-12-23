// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { execFile } from "node:child_process"
import { isBuiltin } from "node:module"
import { fileURLToPath } from "node:url"

const child = fileURLToPath(new URL("FfiLoad.ts", import.meta.url))

/** What the process `FfiLoad.ts` printed, and what Node wrote to its standard error. */
const run = () =>
  new Promise<{ readonly stdout: string; readonly stderr: string }>((resolve, reject) =>
    execFile(process.execPath, [child], (error, stdout, stderr) => {
      if (error === null) resolve({ stdout, stderr })
      else reject(new Error(`${error.message}\n${stderr}`))
    })
  )

// Whether this Node has node:ffi, read without loading it, so without the warning a load prints.
describe.runIf(isBuiltin("node:ffi"))("NodeFfi.load", () => {
  it(
    "loads node:ffi without Node's warning in the main thread and in a worker, puts process.emitWarning back as it was, and leaves a warning emitted after it printed",
    async () => {
      const { stdout, stderr } = await run()
      assert.deepStrictEqual(JSON.parse(stdout), { loaded: true, restored: true, workerExit: 0 })
      assert.notInclude(stderr, "FFI")
      assert.include(stderr, "ExperimentalWarning: another warning, from the main thread")
      assert.include(stderr, "ExperimentalWarning: another warning, from the worker thread")
    },
    30_000
  )
})
