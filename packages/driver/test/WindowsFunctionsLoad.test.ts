// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { execFile } from "node:child_process"
import { isBuiltin } from "node:module"
import { fileURLToPath } from "node:url"

const child = fileURLToPath(new URL("WindowsFunctionsLoad.ts", import.meta.url))

/** What Node wrote to the standard error of the process `WindowsFunctionsLoad.ts`, given `thread`. */
const standardError = (thread: "main" | "worker") =>
  new Promise<string>((resolve, reject) =>
    execFile(process.execPath, [child, thread], (error, _stdout, stderr) => {
      if (error === null) resolve(stderr)
      else reject(new Error(`${error.message}\n${stderr}`))
    })
  )

// Whether this Node has node:ffi, read without loading it, so without the warning a load prints.
describe.runIf(isBuiltin("node:ffi"))("The functions a launch on Windows calls", () => {
  it("load node:ffi without Node's warning on the main thread", async () => {
    assert.notInclude(await standardError("main"), "FFI")
  }, 30_000)

  it(
    "load node:ffi without Node's warning on the driver's worker thread, a thread of its own to Node's warnings",
    async () => {
      assert.notInclude(await standardError("worker"), "FFI")
    },
    30_000
  )
})
