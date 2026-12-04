// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import { namedIn, pathsIn, repositoryPaths } from "../scripts/RepositoryPaths.ts"

const paths = repositoryPaths(
  ["packages/engine/tools/fetch-location-database.sh", "browser/tools/build.sh", "pnpm-workspace.yaml", "package.json"],
  // What the packed package holds at its top, as its own package.json.
  new Set(["package.json", "dist"])
)

describe("repositoryPaths", () => {
  it("gives each file in a folder and its folders of two parts or more, and apart what is at the top but the package's own", () => {
    assert.deepStrictEqual([...paths.nested].toSorted(), [
      "browser/tools",
      "browser/tools/build.sh",
      "packages/engine",
      "packages/engine/tools",
      "packages/engine/tools/fetch-location-database.sh"
    ])
    assert.deepStrictEqual([...paths.top].toSorted(), ["browser", "packages", "pnpm-workspace.yaml"])
  })
})

describe("pathsIn", () => {
  it("finds the longest path a text names, after ./ or ../ and before a full stop, and nothing else", () => {
    assert.deepStrictEqual(pathsIn("run ../../packages/engine/tools/fetch-location-database.sh.", paths), [
      "packages/engine/tools/fetch-location-database.sh"
    ])
    assert.deepStrictEqual(pathsIn("see ./browser/tools/, then packages/engine", paths), [
      "browser/tools",
      "packages/engine"
    ])
    assert.deepStrictEqual(
      pathsIn("packages, pnpm-workspace.yaml, tools/build.sh, xbrowser/tools, src/pnpm-workspace.yaml", paths),
      []
    )
  })

  it("finds what is at the top where a text writes it from the checkout's root", () => {
    assert.deepStrictEqual(pathsIn("edit ./pnpm-workspace.yaml.", paths), ["pnpm-workspace.yaml"])
    assert.deepStrictEqual(pathsIn("in ../packages/", paths), ["packages"])
    // The package's code reads its own manifest so.
    assert.deepStrictEqual(pathsIn("../package.json", paths), [])
  })

  it("finds a path written with Windows' separators", () => {
    assert.deepStrictEqual(pathsIn("run packages\\engine\\tools\\fetch-location-database.sh", paths), [
      "packages/engine/tools/fetch-location-database.sh"
    ])
    assert.deepStrictEqual(pathsIn("open .\\pnpm-workspace.yaml", paths), ["pnpm-workspace.yaml"])
  })

  it("reads a path's . and .. folders as a path resolves them", () => {
    assert.deepStrictEqual(pathsIn("Run packages/./engine/tools/fetch-location-database.sh", paths), [
      "packages/engine/tools/fetch-location-database.sh"
    ])
    assert.deepStrictEqual(pathsIn("see browser/x/../tools and packages/engine/../../browser/tools/", paths), [
      "browser/tools"
    ])
    assert.deepStrictEqual(pathsIn("packages/engine/../x", paths), [])
  })

  it("reads a separator written twice, and a file at the top that a folder and its .. resolve to", () => {
    assert.deepStrictEqual(pathsIn("Run packages//engine/tools/fetch-location-database.sh", paths), [
      "packages/engine/tools/fetch-location-database.sh"
    ])
    assert.deepStrictEqual(pathsIn("edit .//pnpm-workspace.yaml", paths), ["pnpm-workspace.yaml"])
    assert.deepStrictEqual(pathsIn("edit packages/../pnpm-workspace.yaml", paths), ["pnpm-workspace.yaml"])
    assert.deepStrictEqual(pathsIn("edit ./x/../pnpm-workspace.yaml", paths), ["pnpm-workspace.yaml"])
    // Written from its own folder, a folder at the top is no path from the root, as `packages/x` is none.
    assert.deepStrictEqual(pathsIn("packages/engine/.., packages//x", paths), [])
    // Read from its own start, this names apps/pnpm-workspace.yaml, no file at the top.
    assert.deepStrictEqual(pathsIn("apps/xrio/../pnpm-workspace.yaml", paths), [])
  })

  it.prop(
    "finds a path however a message writes it about",
    [
      Schema.Literals(["packages/engine/tools/fetch-location-database.sh", "browser/tools", "packages/engine"]),
      Schema.Literals(["", "run ", "./", "../../", "at: ", "("]),
      Schema.Literals(["", " now", ".", ", then", ")", "/"])
    ],
    ([path, before, after]) => {
      assert.deepStrictEqual(pathsIn(`${before}${path}${after}`, paths), [path])
    }
  )

  it.prop("finds nothing in a text with no / and no \\", [Schema.String], ([text]) => {
    assert.deepStrictEqual(pathsIn(text.replaceAll(/[/\\]/gu, " "), paths), [])
  })

  it("reads a long run of slashes, as base64 has, in time that grows with its length", () => {
    const run = "a/".repeat(200_000)
    const started = performance.now()
    assert.deepStrictEqual(pathsIn(run, paths), [])
    // A search of every part against every later part would take minutes here.
    assert.isBelow(performance.now() - started, 5_000)
  })
})

describe("namedIn", () => {
  it("reads the paths a string literal or a template's part names, and not a comment's", () => {
    const source = [
      "// packages/engine/tools/fetch-location-database.sh saves it",
      "/* browser/tools/build.sh */",
      "const where = (path) => `No database at ${path}: packages/engine/tools/fetch-location-database.sh`",
      "console.log('see browser/tools', where('/srv/browser/tools'), /browser\\/tools/u)"
    ].join("\n")
    assert.deepStrictEqual(
      namedIn(source, paths),
      Result.succeed([
        {
          path: "packages/engine/tools/fetch-location-database.sh",
          text: ": packages/engine/tools/fetch-location-database.sh"
        },
        { path: "browser/tools", text: "see browser/tools" },
        { path: "browser/tools", text: "/srv/browser/tools" }
      ])
    )
  })

  it("reads a raw template's text as written, as String.raw prints it, and as its escapes read it", () => {
    const source = [
      "console.log(String.raw`Run packages\\engine\\tools\\fetch-location-database.sh`)",
      "console.log(`see browser\\u002ftools`)"
    ].join("\n")
    assert.deepStrictEqual(
      Result.map(namedIn(source, paths), (named) => named.map(({ path }) => path)),
      Result.succeed(["packages/engine/tools/fetch-location-database.sh", "browser/tools"])
    )
  })

  it("gives the parser's reason for what is not JavaScript, and throws nothing", () => {
    const read = namedIn("const = 'packages/engine'", paths)
    assert.isTrue(Result.isFailure(read))
    assert.include(Result.isFailure(read) ? read.failure : "", "Unexpected token")
  })
})
