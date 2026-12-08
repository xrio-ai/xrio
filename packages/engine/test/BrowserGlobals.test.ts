// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A browser's globals, which a parsed page's types are, are declared for the
 * search backends' parsers alone. The rest of the Engine runs in Node, where
 * none of them exists, so a name of one there fails to typecheck rather than
 * when it runs. And the parsers' functions that take or give those types are
 * imported by the parsers alone, since elsewhere their types name nothing,
 * which the compiler reads as any type.
 *
 * @module
 */
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const engine = join(import.meta.dirname, "..")

const root = join(engine, "..", "..")

// Each started by its own entry through this Node, as `node_modules/.bin`'s
// names are `.cmd` files on Windows, which no program starts without a shell.
const tsc = join(root, "node_modules", "typescript", "bin", "tsc")

const oxlint = join(root, "node_modules", "oxlint", "bin", "oxlint")

/**
 * The time a case has, in place of the unit project's five seconds: a case
 * runs `tsc` once, which reads the TypeScript library's declarations and
 * Node's, or `oxlint` once, which loads the repository's own rules, and other
 * test files running beside it can make that take longer.
 */
const toolTimeout = 30_000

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
    const run = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: folder, encoding: "utf8" })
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
  it("are names the rest of the Engine cannot find", { timeout: toolTimeout }, () => {
    // "Cannot find name 'document'", said with a hint at the library, and
    // "Cannot find name 'Element'".
    assert.deepStrictEqual(errorsOf("tsconfig.src.json", namesBrowserGlobals), ["TS2584", "TS2304"])
  })

  it("are declared for the search backends' parsers", { timeout: toolTimeout }, () => {
    assert.deepStrictEqual(errorsOf("tsconfig.search.json", namesBrowserGlobals), [])
  })
})

/** What oxlint reports with `--format json`, as far as the test reads it. */
const decodeLintReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: Schema.String, filename: Schema.String, message: Schema.String }))
})))

/**
 * The files of `files`, by their path from the repository's root, in which
 * the repository's lint configuration refuses an import of a module kept to
 * a folder, each with the specifier it refuses: linted in a folder of their
 * own, under the same paths, beside a copy of the Engine's manifest, which
 * the rule reads the package's folder from, with that configuration copied
 * to its root, its plugins found where the repository keeps them.
 */
const refusedImportsIn = (files: Readonly<Record<string, string>>): ReadonlyArray<string> => {
  const folder = mkdtempSync(join(tmpdir(), "parser-imports-"))
  try {
    const config: { readonly jsPlugins?: ReadonlyArray<string> } = JSON.parse(
      readFileSync(join(root, ".oxlintrc.json"), "utf8")
    )
    const jsPlugins = (config.jsPlugins ?? []).map((plugin) => resolve(root, plugin))
    writeFileSync(join(folder, ".oxlintrc.json"), JSON.stringify({ ...config, jsPlugins }))
    const written = { "packages/engine/package.json": readFileSync(join(engine, "package.json"), "utf8"), ...files }
    for (const [path, text] of Object.entries(written)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true })
      writeFileSync(join(folder, path), text)
    }
    const run = spawnSync(process.execPath, [oxlint, "--format", "json", "."], { cwd: folder, encoding: "utf8" })
    if (run.error !== undefined) throw run.error
    return decodeLintReport(run.stdout).diagnostics
      .filter(({ code }) => code === "xrio(kept-modules)")
      // The rule's message starts with the specifier it refuses, in backticks.
      .map(({ filename, message }) => `${filename}: ${/^`([^`]*)`/u.exec(message)?.[1] ?? message}`)
      .toSorted()
  } finally {
    rmSync(folder, { recursive: true })
  }
}

/** A source file that imports `textOf` from `specifier`. */
const uses = (specifier: string) => `import { textOf } from "${specifier}"\nexport const read = textOf\n`

describe("The parsers' reading functions", () => {
  it("are imported in the Engine by the parsers alone", { timeout: toolTimeout }, () => {
    assert.deepStrictEqual(
      refusedImportsIn({
        "packages/engine/src/Probe.ts": uses("./search/Reading.ts"),
        "packages/engine/src/Passed.ts": `export { linkOf } from "./search/Reading.ts"\n`,
        "packages/engine/src/Loaded.ts": "export const reading = await import(`./search/Reading.ts`)\n",
        "packages/engine/test/Probe.test.ts": uses("../src/search/Reading.js"),
        "packages/engine/src/Declared.ts":
          `import type { linkOf } from "./search/Reading.d.ts"\nexport type Link = typeof linkOf\n`,
        "packages/engine/scripts/probe.ts": uses("../src/search/Reading"),
        "packages/engine/src/search/Probe.ts": uses("./Reading.ts"),
        "packages/engine/src/search/Other.ts": uses("../search/Reading.ts")
      }),
      [
        "packages/engine/scripts/probe.ts: ../src/search/Reading",
        "packages/engine/src/Declared.ts: ./search/Reading.d.ts",
        "packages/engine/src/Loaded.ts: ./search/Reading.ts",
        "packages/engine/src/Passed.ts: ./search/Reading.ts",
        "packages/engine/src/Probe.ts: ./search/Reading.ts",
        "packages/engine/test/Probe.test.ts: ../src/search/Reading.js"
      ]
    )
  })
})
