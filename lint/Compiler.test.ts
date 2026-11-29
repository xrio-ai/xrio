// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What this repository's TypeScript compiler does that the license boundary's
 * checks rest on, each in a folder the case makes outside the repository.
 * `lint/LicenseBoundary.test.ts` and `lint/Plugin.ts` give these cases, by
 * their names, as the reasons for checks that would otherwise read as having
 * none. A case that resolves an import compiles an ES module under the
 * resolution options of the root's `tsconfig.base.json`, as the MIT packages
 * do.
 *
 * @module
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { assert, describe, it } from "vitest"

const tsc = join(import.meta.dirname, "..", "node_modules", ".bin", "tsc")

/**
 * The time a case has, in place of the unit project's five seconds, as the
 * license boundary's test gives its runs of `tsc`: a case runs `tsc` up to
 * six times, the slowest took 2.0 s on a development machine on 2026-11-29
 * with this file run alone, and other test files running beside it can make
 * one take longer.
 */
const compilerTimeout = 30_000

/**
 * Writes `files`, each a path and its text, into a new folder, runs `tsc`
 * there with `args`, and gives its exit status, its output, and the text of
 * each file of `read`, read before the folder is removed.
 */
const compile = (
  files: Readonly<Record<string, string>>,
  args: ReadonlyArray<string>,
  read: ReadonlyArray<string> = []
): { readonly status: number | null; readonly output: string; readonly read: ReadonlyArray<string> } => {
  const folder = mkdtempSync(join(tmpdir(), "compiler-"))
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true })
      writeFileSync(join(folder, path), text)
    }
    const run = spawnSync(tsc, args, { cwd: folder, encoding: "utf8" })
    return {
      status: run.status,
      output: `${run.stdout}${run.stderr}`,
      read: read.map((path) => readFileSync(join(folder, path), "utf8"))
    }
  } finally {
    rmSync(folder, { recursive: true })
  }
}

/** The resolution options of the root's `tsconfig.base.json`, with no output. */
const packageOptions = {
  noEmit: true,
  module: "nodenext",
  moduleResolution: "nodenext",
  isolatedModules: true,
  types: []
}

/** Written by its code point, since the character itself is invisible in this file's text and in a diff. */
const byteOrderMark = String.fromCharCode(0xfeff)

/** A manifest that makes the `.ts` files below it ES modules, as the MIT packages' manifests do. */
const esm = JSON.stringify({ type: "module" })

describe("The compiler, as the license boundary reads it", () => {
  it("refuses --project=<path>", { timeout: compilerTimeout }, () => {
    const run = compile({ "cfg.json": "{}" }, ["--project=cfg.json"])
    assert.strictEqual(run.status, 1)
    assert.include(run.output, "error TS5023")
  })

  it("sends an import to the file that paths names", { timeout: compilerTimeout }, () => {
    const run = compile({
      "package.json": esm,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { ...packageOptions, paths: { somepkg: ["./elsewhere/index.ts"] } },
        include: ["src"]
      }),
      "src/a.ts": `import { fromElsewhere } from "somepkg"\nexport const a = fromElsewhere\n`,
      "elsewhere/index.ts": "export const fromElsewhere = 1\n"
    }, ["-p", "tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, `elsewhere/index.ts\n   Imported via "somepkg" from file 'src/a.ts'`)
  })

  it("adds an import of tslib to the emitted code under importHelpers", { timeout: compilerTimeout }, () => {
    const run = compile(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { importHelpers: true, target: "es2015", module: "commonjs", rootDir: "src", outDir: "out" },
          include: ["src"]
        }),
        "src/a.ts": "export const h = async () => {\n  await 0\n}\n"
      },
      ["-p", "tsconfig.json"],
      ["out/a.js"]
    )
    assert.include(run.read[0], `require("tslib")`)
  })

  it(
    "gives a configuration each list of the one it extends that it does not set itself",
    {
      timeout: compilerTimeout
    },
    () => {
      const files = {
        "base.json": JSON.stringify({ files: ["extra/b.ts"], include: ["more"], exclude: ["more/skip.ts"] }),
        "src/a.ts": "export const a = 1\n",
        "extra/b.ts": "export const b = 1\n",
        "more/c.ts": "export const c = 1\n",
        "more/skip.ts": "export const skip = 1\n"
      }
      const settingInclude = compile({
        ...files,
        "tsconfig.json": JSON.stringify({ extends: "./base.json", include: ["src"] })
      }, ["-p", "tsconfig.json", "--showConfig"])
      assert.strictEqual(settingInclude.status, 0, settingInclude.output)
      assert.deepInclude(JSON.parse(settingInclude.output), {
        files: ["./extra/b.ts", "./src/a.ts"],
        exclude: ["more/skip.ts"]
      })
      const settingFiles = compile({
        ...files,
        "tsconfig.json": JSON.stringify({ extends: "./base.json", files: ["src/a.ts"] })
      }, ["-p", "tsconfig.json", "--showConfig"])
      assert.strictEqual(settingFiles.status, 0, settingFiles.output)
      assert.deepInclude(JSON.parse(settingFiles.output), {
        files: ["./src/a.ts", "./more/c.ts"],
        include: ["more"],
        exclude: ["more/skip.ts"]
      })
    }
  )

  it(
    "takes, for a configuration with no files or include, a TypeScript file in a folder below its own",
    { timeout: compilerTimeout },
    () => {
      const skipped = [
        "packages/sdk/src/Probe.d.ts",
        "packages/sdk/.generated/d.ts",
        "packages/sdk/src/.hidden.ts",
        "node_modules/installed/c.ts",
        "bower_components/installed/e.ts",
        "jspm_packages/installed/f.ts"
      ]
      const run = compile({
        "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true } }),
        "a.ts": "export const a = 1\n",
        "packages/sdk/src/b.ts": "export const b = 1\n",
        "packages/sdk/src/Probe.ts": "export const probe = 1\n",
        "packages/sdk/src/Independent.d.ts": "export declare const independent: 1\n",
        ...Object.fromEntries(skipped.map((path) => [path, "export const skipped = 1\n"]))
      }, ["-p", "tsconfig.json", "--explainFiles"])
      assert.strictEqual(run.status, 0, run.output)
      for (const path of ["packages/sdk/src/b.ts", "packages/sdk/src/Probe.ts", "packages/sdk/src/Independent.d.ts"]) {
        assert.include(run.output, `${path}\n   Matched by default include pattern '**/*'`)
      }
      for (const path of skipped) assert.notInclude(run.output, path)
    }
  )

  it("reads a configuration, and a package's manifest, that begin with a byte-order mark", {
    timeout: compilerTimeout
  }, () => {
    const configuration = JSON.stringify({ compilerOptions: packageOptions, include: ["src"] })
    const files = {
      "package.json": esm,
      "src/a.ts": `import { parse } from "yaml"\nexport const p = parse\n`,
      // A file outside the configuration's `include` that does not compile, so the run passes only where the
      // configuration's own list was taken.
      "stray.ts": `export const stray: number = "not a number"\n`,
      // A `types` the compiler finds only by reading the manifest, which has no `index.d.ts` to fall back on.
      "node_modules/yaml/package.json": `${byteOrderMark}${JSON.stringify({ name: "yaml", types: "lib/main.d.ts" })}`,
      "node_modules/yaml/lib/main.d.ts": "export declare const parse: 1\n"
    }
    const run = compile({ ...files, "tsconfig.json": `${byteOrderMark}${configuration}` }, [
      "-p",
      "tsconfig.json",
      "--explainFiles"
    ])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, `node_modules/yaml/lib/main.d.ts\n   Imported via "yaml" from file 'src/a.ts'`)
    // A character it does not pass over, in the mark's place, fails the run.
    const lettered = compile({ ...files, "tsconfig.json": `x${configuration}` }, ["-p", "tsconfig.json"])
    assert.include(lettered.output, "error TS1005")
  })

  it("takes an @types package's entry through main, and through exports", { timeout: compilerTimeout }, () => {
    for (const manifest of [{ main: "lib/x.js" }, { exports: { ".": { types: "./lib/x.d.ts" } } }]) {
      const run = compile({
        "package.json": esm,
        "tsconfig.json": JSON.stringify({ compilerOptions: { ...packageOptions, types: ["x"] }, include: ["src"] }),
        "src/a.ts": "export const a = fromX\n",
        "node_modules/@types/x/package.json": JSON.stringify({ name: "@types/x", ...manifest }),
        "node_modules/@types/x/lib/x.d.ts": "declare const fromX: 1\n"
      }, ["-p", "tsconfig.json", "--explainFiles"])
      assert.strictEqual(run.status, 0, run.output)
      assert.include(
        run.output,
        "node_modules/@types/x/lib/x.d.ts\n   Entry point of type library 'x' specified in compilerOptions"
      )
    }
  })

  it("takes the types of an import, of a package that has none, from an @types package above the importing file", {
    timeout: compilerTimeout
  }, () => {
    const run = compile({
      "pkg/package.json": esm,
      "pkg/tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, include: ["src"] }),
      "pkg/src/a.ts": `import type { M } from "listed"\nexport const m: M | undefined = undefined\n`,
      "node_modules/listed/package.json": JSON.stringify({ name: "listed", main: "index.js" }),
      "node_modules/listed/index.js": "export const m = 1\n",
      "node_modules/@types/listed/package.json": JSON.stringify({ name: "@types/listed", types: "index.d.ts" }),
      "node_modules/@types/listed/index.d.ts": "export type M = 1\n"
    }, ["-p", "pkg/tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(
      run.output,
      `node_modules/@types/listed/index.d.ts\n   Imported via "listed" from file 'pkg/src/a.ts'`
    )
  })

  it("resolves a bare specifier through a node_modules folder above the importing file", {
    timeout: compilerTimeout
  }, () => {
    const run = compile({
      "pkg/package.json": esm,
      "pkg/tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, include: ["src"] }),
      "pkg/src/a.ts": `import { parse } from "yaml"\nexport const p = parse\n`,
      "node_modules/yaml/package.json": JSON.stringify({ name: "yaml", types: "index.d.ts" }),
      "node_modules/yaml/index.d.ts": "export declare const parse: 1\n"
    }, ["-p", "pkg/tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, `node_modules/yaml/index.d.ts\n   Imported via "yaml" from file 'pkg/src/a.ts'`)
  })

  it("loads a package named fs for a bare import of fs", {
    timeout: compilerTimeout
  }, () => {
    const run = compile({
      "pkg/package.json": esm,
      "pkg/tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, include: ["src"] }),
      "pkg/src/a.ts": `import { fromFsPackage } from "fs"\nexport const f = fromFsPackage\n`,
      "node_modules/fs/package.json": JSON.stringify({ name: "fs", types: "index.d.ts" }),
      "node_modules/fs/index.d.ts": "export declare const fromFsPackage: 1\n"
    }, ["-p", "pkg/tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, `node_modules/fs/index.d.ts\n   Imported via "fs" from file 'pkg/src/a.ts'`)
  })

  it("looks a types reference up in an @types folder above the project before the package of that name", {
    timeout: compilerTimeout
  }, () => {
    const run = compile({
      "pkg/package.json": esm,
      "pkg/tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, include: ["src"] }),
      "pkg/src/a.ts": `/// <reference types="effect" />\n/// <reference types="../yaml" />\nexport const x = 1\n`,
      "pkg/node_modules/effect/package.json": JSON.stringify({ name: "effect", types: "index.d.ts" }),
      "pkg/node_modules/effect/index.d.ts": "declare const fromEffect: 1\n",
      "node_modules/@types/effect/package.json": JSON.stringify({ name: "@types/effect", types: "index.d.ts" }),
      "node_modules/@types/effect/index.d.ts": "declare const fromTypesEffect: 1\n",
      "node_modules/yaml/package.json": JSON.stringify({ name: "yaml", types: "index.d.ts" }),
      "node_modules/yaml/index.d.ts": "declare const fromYaml: 1\n"
    }, ["-p", "pkg/tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    // `effect` from the root's `@types`, though the project's own `node_modules` holds `effect`.
    assert.include(run.output, "node_modules/@types/effect/index.d.ts")
    assert.notInclude(run.output, "pkg/node_modules/effect/index.d.ts")
    // A relative name joined to the `@types` folder, which reaches the root's `yaml`.
    assert.include(run.output, "node_modules/yaml/index.d.ts")
  })

  it("takes no types from JSDoc in a .ts file", { timeout: compilerTimeout }, () => {
    const configuration = JSON.stringify({ compilerOptions: packageOptions, include: ["src"] })
    const jsdoc = compile({
      "package.json": esm,
      "tsconfig.json": configuration,
      "src/a.ts": [
        `/** @import { X } from "nowhere" */`,
        `/** @type {import("nowhere").X} */`,
        "export const a = 1",
        `/** @param {import("nowhere").X} x\n * @returns {import("nowhere").X} */`,
        "export const f = (x: number) => x",
        ""
      ].join("\n")
    }, ["-p", "tsconfig.json"])
    assert.strictEqual(jsdoc.status, 0, jsdoc.output)
    const imported = compile({
      "package.json": esm,
      "tsconfig.json": configuration,
      "src/a.ts": `import type { X } from "nowhere"\nexport const a: X | undefined = undefined\n`
    }, ["-p", "tsconfig.json"])
    assert.include(imported.output, "error TS2307")
  })

  it("looks no JSX runtime up for a JSX pragma in a .ts file", {
    timeout: compilerTimeout
  }, () => {
    // Each pragma, with the `jsx` option under which a `.tsx` file holding it looks its runtime up.
    const pragmas = [
      { pragma: "@jsxImportSource yaml", jsx: "react-jsx", runtime: "yaml/jsx-runtime" },
      { pragma: "@jsxRuntime automatic", jsx: "react", runtime: "react/jsx-runtime" }
    ]
    for (const { jsx, pragma, runtime } of pragmas) {
      // A `.ts` file, under the packages' options, which set no `jsx`, and under the `jsx` option above.
      for (const options of [packageOptions, { ...packageOptions, jsx }]) {
        const ts = compile({
          "package.json": esm,
          "tsconfig.json": JSON.stringify({ compilerOptions: options, include: ["src"] }),
          "src/a.ts": `/** ${pragma} */\nexport const a = 1\n`
        }, ["-p", "tsconfig.json", "--traceResolution"])
        assert.strictEqual(ts.status, 0, ts.output)
        assert.notInclude(ts.output, "jsx-runtime", pragma)
      }
      const tsx = compile({
        "package.json": esm,
        "tsconfig.json": JSON.stringify({ compilerOptions: { ...packageOptions, jsx }, include: ["src"] }),
        "src/a.tsx": `/** ${pragma} */\nexport const a = <div />\n`
      }, ["-p", "tsconfig.json", "--traceResolution"])
      assert.include(tsx.output, runtime, pragma)
    }
  })

  it("reads a backslash in an import's path as a separator", { timeout: compilerTimeout }, () => {
    const run = compile({
      "package.json": esm,
      "tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, include: ["src/a.ts"] }),
      "src/a.ts": `import { b } from "./sub\\\\b.js"\nexport const a = b\n`,
      "src/sub/b.ts": "export const b = 1\n"
    }, ["-p", "tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, "src/sub/b.ts\n   Imported via")
  })

  it("follows .. out of the package's folder, in a subpath of a package with no exports", {
    timeout: compilerTimeout
  }, () => {
    const files = {
      "package.json": esm,
      "tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, include: ["src"] }),
      "src/a.ts": `import { fromOther } from "pkg/../other/x.js"\nexport const a = fromOther\n`,
      "node_modules/other/x.d.ts": "export declare const fromOther: 1\n"
    }
    const run = compile({ ...files, "node_modules/pkg/package.json": JSON.stringify({ name: "pkg" }) }, [
      "-p",
      "tsconfig.json",
      "--explainFiles"
    ])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, `node_modules/other/x.d.ts\n   Imported via "pkg/../other/x.js"`)
    // With `exports`, which maps no such subpath, the same import fails.
    const exported = compile({
      ...files,
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", exports: { ".": "./index.js" } })
    }, ["-p", "tsconfig.json", "--explainFiles"])
    assert.include(exported.output, "error TS2307")
    assert.notInclude(exported.output, "node_modules/other/x.d.ts")
  })

  it("reads a reference's path relative to the file, with no ./", { timeout: compilerTimeout }, () => {
    const run = compile({
      "package.json": esm,
      "tsconfig.json": JSON.stringify({ compilerOptions: packageOptions, files: ["src/a.ts"] }),
      "src/a.ts": `/// <reference path="sub/t.d.ts" />\nexport const a = fromT\n`,
      "src/sub/t.d.ts": "declare const fromT: 1\n"
    }, ["-p", "tsconfig.json", "--explainFiles"])
    assert.strictEqual(run.status, 0, run.output)
    assert.include(run.output, "src/sub/t.d.ts\n   Referenced via 'sub/t.d.ts' from file 'src/a.ts'")
  })
})
