// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Option, Result, Schema } from "effect"
import { readFileSync } from "node:fs"
import { join, posix, win32 } from "node:path"
import {
  defaultStateDirectory,
  isAbsoluteOn,
  isFullyQualifiedOn,
  joinedAsWrittenOn,
  separatorOf,
  type UnusableFolder
} from "../src/index.ts"

/** What a case of the table is made from. */
const place = {
  name: Schema.String,
  platform: Schema.String,
  home: Schema.String,
  dataHome: Schema.NullOr(Schema.String),
  localAppData: Schema.NullOr(Schema.String)
}

/**
 * The table of cases, `StateDirectory.cases.json`: places, each with the
 * default state directory made from it and the variable whose folder it was
 * made from, or its refusal, never both: a key of the other kind, or any
 * key the shapes do not name, fails the decoding. The file is plain data, so
 * that the Python SDK's tests can read the same cases.
 */
const Cases = Schema.Struct({
  description: Schema.String,
  cases: Schema.Array(Schema.Union([
    Schema.Struct({
      ...place,
      path: Schema.String,
      madeFrom: Schema.Literals(["HOME", "USERPROFILE", "XDG_DATA_HOME", "LOCALAPPDATA"])
    }),
    Schema.Struct({
      ...place,
      refused: Schema.Union([
        Schema.Struct({
          _tag: Schema.Literal("RelativeHome"),
          variable: Schema.String,
          insteadOf: Schema.NullOr(Schema.String)
        }),
        Schema.Struct({
          _tag: Schema.Literal("UnreadableFolder"),
          variable: Schema.String,
          insteadOf: Schema.NullOr(Schema.String)
        })
      ])
    })
  ]))
})

/** The table as the test reads it: strictly, so that a key no shape names fails, a key of the other kind among them. */
const decodeCases = Schema.decodeUnknownSync(Cases, { onExcessProperty: "error" })

/** The cases, as the file holds them. */
const stateDirectoryCases = () =>
  decodeCases(JSON.parse(readFileSync(join(import.meta.dirname, "StateDirectory.cases.json"), "utf8"))).cases

/** A refusal as the file writes it, with `null` for no variable instead. */
const written = (refusal: UnusableFolder) => {
  const insteadOf = Option.getOrNull(refusal.insteadOf)
  return { _tag: refusal._tag, variable: refusal.variable, insteadOf }
}

/** A short path of the characters that decide whether a path is absolute, on Windows or elsewhere. */
const ShortPath = Schema.Array(Schema.Literals(["\\", "/", ":", "a", "Z", "1", " ", "."]))
  .check(Schema.isMaxLength(6))

describe("The default state directory", () => {
  it("is made from each place in the table of cases as the table says, or refused as it says", () => {
    const cases = stateDirectoryCases()
    assert.isAbove(cases.length, 20)
    for (const each of cases) {
      const { name, platform, home, dataHome, localAppData } = each
      const made = defaultStateDirectory({
        platform,
        home,
        dataHome: dataHome ?? undefined,
        localAppData: localAppData ?? undefined
      })
      if ("path" in each) {
        assert.deepStrictEqual(made, Result.succeed({ path: each.path, madeFrom: each.madeFrom }), name)
      } else {
        assert.isTrue(Result.isFailure(made), name)
        if (Result.isFailure(made)) assert.deepStrictEqual(written(made.failure), each.refused, name)
      }
    }
  })

  it("reads the table strictly, refusing a case of both kinds and a key no case names", () => {
    const at = { name: "a case", platform: "linux", home: "/home/u", dataHome: null, localAppData: null }
    for (
      const row of [
        {
          ...at,
          path: "/home/u/.local/share/xrio",
          madeFrom: "HOME",
          refused: { _tag: "RelativeHome", variable: "HOME", insteadOf: null }
        },
        {
          ...at,
          path: "/home/u/.local/share/xrio",
          refused: { _tag: "RelativeHome", variable: "HOME", insteadOf: null }
        },
        { ...at, refused: { _tag: "RelativeHome", variable: "HOME", insteadOf: null, path: "/" } },
        { ...at, refused: { _tag: "RelativeHome", insteadOf: null } }
      ]
    ) {
      assert.throws(() => decodeCases({ description: "", cases: [row] }), undefined, undefined, JSON.stringify(row))
    }
    assert.doesNotThrow(() =>
      decodeCases({ description: "", cases: [{ ...at, path: "/home/u/.local/share/xrio", madeFrom: "HOME" }] })
    )
  })

  it("reads a path's separator and whether it is absolute as Node's path does, on Windows and elsewhere", () => {
    const paths = [
      "",
      "/",
      "/srv",
      "srv",
      "./srv",
      "../srv",
      "\\",
      "\\srv",
      "\\\\server\\share",
      "//server/share",
      "C:",
      "C:\\",
      "C:/",
      "C:srv",
      "c:\\srv",
      "z:/srv",
      "1:\\srv",
      ":\\srv",
      "CC:\\srv",
      "~",
      "~/srv",
      " /srv",
      "\uFFFD/srv",
      "/\uFFFD"
    ]
    for (
      const [platform, path] of [["win32", win32], ["linux", posix], ["darwin", posix], ["freebsd", posix]] as const
    ) {
      assert.strictEqual(separatorOf(platform), path.sep, platform)
      for (const each of paths) {
        assert.strictEqual(isAbsoluteOn(platform, each), path.isAbsolute(each), `${platform} ${each}`)
      }
    }
  })

  it.prop("reads whether any short path is absolute as Node's path does, on Windows and elsewhere", [ShortPath], ([
    characters
  ]) => {
    const each = characters.join("")
    assert.strictEqual(isAbsoluteOn("win32", each), win32.isAbsolute(each), each)
    assert.strictEqual(isAbsoluteOn("linux", each), posix.isAbsolute(each), each)
  })

  it("takes as fully qualified on Windows a path from a drive's root or a share, and not one from the current drive", () => {
    for (const each of ["C:\\", "c:/srv", "C:\\Users\\u", "\\\\server\\share", "//server/share", "\\\\?\\C:\\srv"]) {
      assert.isTrue(isFullyQualifiedOn("win32", each), each)
    }
    for (const each of ["", "C:", "C:srv", "\\", "\\srv", "/", "/srv", "srv", "1:\\srv", ":\\srv"]) {
      assert.isFalse(isFullyQualifiedOn("win32", each), each)
    }
  })

  it.prop("takes as fully qualified what Node's path takes as absolute but a path from the current drive's root", [
    ShortPath
  ], ([characters]) => {
    const each = characters.join("")
    // A single separator, with no second after it, starts at the current drive's root.
    assert.strictEqual(isFullyQualifiedOn("win32", each), win32.isAbsolute(each) && !/^[\\/](?![\\/])/.test(each), each)
    assert.strictEqual(isFullyQualifiedOn("linux", each), posix.isAbsolute(each), each)
  })

  it("joins as written with the system's separator, with no second one after a separator at the end", () => {
    assert.strictEqual(joinedAsWrittenOn("win32", "C:\\", "xrio"), "C:\\xrio")
    assert.strictEqual(joinedAsWrittenOn("win32", "D:\\link\\..", "xrio", "State"), "D:\\link\\..\\xrio\\State")
    assert.strictEqual(joinedAsWrittenOn("linux", "/", "xrio"), "/xrio")
    assert.strictEqual(joinedAsWrittenOn("linux", "/"), "/")
    assert.strictEqual(joinedAsWrittenOn("win32", "C:\\"), "C:\\")
  })
})
