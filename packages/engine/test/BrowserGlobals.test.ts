// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A browser's globals, which a parsed page's types are, are declared for the
 * search backends' parsers alone. The rest of the Engine runs in Node, where
 * none of them exists, so a name of one there fails to typecheck rather than
 * when it runs.
 *
 * @module
 */
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const engine = join(import.meta.dirname, "..")

const tsc = join(engine, "..", "..", "node_modules", ".bin", "tsc")

/**
 * The time a case has, in place of the unit project's five seconds: a case
 * runs `tsc` once, which reads the TypeScript library's declarations and
 * Node's, and other test files running beside it can make that take longer.
 */
const compilerTimeout = 30_000

/** A source file that names a browser's global, a document's and an element's. */
const namesBrowserGlobals = [
  "export const title = (): string => document.title",
  "export const tagOf = (element: Element): string => element.tagName",
  ""
].join("\n")

/**
 * The codes of the errors `tsc` gives for a file that holds `text`, checked
 * with the compiler options of the Engine's configuration `config`, as one
 * of its sources is: in a folder of its own, as an ES module, with no output,
 * and with Node's declarations taken from the Engine's own dependencies, as
 * its sources take them.
 */
const errorsOf = (config: string, text: string): ReadonlyArray<string> => {
  const folder = mkdtempSync(join(tmpdir(), "browser-globals-"))
  try {
    // An ES module, as the Engine's package makes its sources.
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(folder, "Probe.ts"), text)
    writeFileSync(
      join(folder, "tsconfig.json"),
      JSON.stringify({
        extends: join(engine, config),
        compilerOptions: {
          rootDir: ".",
          noEmit: true,
          composite: false,
          incremental: false,
          declaration: false,
          declarationMap: false,
          emitDeclarationOnly: false,
          typeRoots: [join(engine, "node_modules", "@types")]
        },
        files: ["Probe.ts"],
        include: []
      })
    )
    const run = spawnSync(tsc, ["-p", "tsconfig.json"], { cwd: folder, encoding: "utf8" })
    if (run.error !== undefined) throw run.error
    const output = `${run.stdout}${run.stderr}`
    const errors = [...output.matchAll(/error (TS\d+)/g)].map(([, code]) => code ?? "")
    assert.strictEqual(run.status === 0, errors.length === 0, output)
    return errors
  } finally {
    rmSync(folder, { recursive: true })
  }
}

describe("A browser's globals in the Engine's sources", () => {
  it("are names the rest of the Engine cannot find", { timeout: compilerTimeout }, () => {
    // "Cannot find name 'document'", said with a hint at the library, and
    // "Cannot find name 'Element'".
    assert.deepStrictEqual(errorsOf("tsconfig.src.json", namesBrowserGlobals), ["TS2584", "TS2304"])
  })

  it("are declared for the search backends' parsers", { timeout: compilerTimeout }, () => {
    assert.deepStrictEqual(errorsOf("tsconfig.search.json", namesBrowserGlobals), [])
  })
})
