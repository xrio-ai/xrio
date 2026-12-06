// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"

/** This file's folder, whose package depends on the contract, so that a Node started there resolves it. */
const here = fileURLToPath(new URL(".", import.meta.url))

/**
 * A program that imports the module its argument names and prints, as JSON,
 * the URL of every module Node resolved while it loaded it, read through
 * Node's own resolve hook, so that a module loaded by any import, static or
 * dynamic, is seen.
 */
const program = `
import { registerHooks } from "node:module"
const resolved = []
registerHooks({
  resolve: (specifier, context, nextResolve) => {
    const result = nextResolve(specifier, context)
    resolved.push(result.url)
    return result
  }
})
await import(process.argv[1])
process.stdout.write(JSON.stringify(resolved))
`

/** The URLs of the modules Node resolves as it loads `specifier` from this folder, in a process of its own. */
const resolvedFor = (specifier: string): ReadonlyArray<string> =>
  JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "--eval", program, specifier], {
      cwd: here,
      encoding: "utf8",
      timeout: 60_000
    })
  )

/** The modules of the contract that only its Windows subpath, `xrio-contract/windows`, gives. */
const windowsModules = ["Windows.ts", "EntrySecurity.ts", "AccessList.ts"].map((name) =>
  new URL(`../packages/contract/src/${name}`, import.meta.url).href
)

describe("the contract's entries", () => {
  // The contract's main entry is what every client loads, on every system. The
  // read of an entry's security through node:ffi and the judge of a file's
  // access list are Windows' alone, so only the subpath that names Windows loads
  // them, and a program on another system that imports the main entry loads none
  // of it.
  it("load the Windows modules through xrio-contract/windows alone, not through the main entry", () => {
    const main = resolvedFor("xrio-contract")
    // So that a hook that saw nothing would not pass: the main entry is among what it saw.
    assert.include(main, new URL("../packages/contract/src/index.ts", import.meta.url).href)
    for (const module of windowsModules) assert.notInclude(main, module)
    const windows = resolvedFor("xrio-contract/windows")
    for (const module of windowsModules) assert.include(windows, module)
  }, 120_000)
})
