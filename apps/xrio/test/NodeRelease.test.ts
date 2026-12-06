// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { readFileSync } from "node:fs"
import { unsupportedNode } from "../src/ExitCode.ts"
import { declaredRange, refusalOf, skipVariable } from "../src/NodeRelease.ts"
import { version } from "../src/Version.ts"
import { xrio } from "./Xrio.ts"

/** The range the workspace's own manifest declares, which every package that declares one declares alike. */
const workspaceRange: string = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))
  .engines.node

/**
 * Releases on each side of each edge of the range: below it, a release of
 * the 23 line; the 24 line's first with the fix and the one before it; a
 * version past any 24 release, as its last, and the 25 line's first; the 25
 * line's last, which has no fix; and the 26 line's first with the fix and
 * the one before it. Then a release candidate of that first, which comes
 * before it and may lack the fix, and a nightly build of a later release,
 * which comes just before that release.
 */
const outside = ["24.22.0", "25.0.0", "25.9.0", "26.12.0", "26.12.1-rc.1", "23.11.1"]
const inside = ["24.22.1", "24.99.0", "26.12.1", "26.13.1", "27.0.0", "27.0.0-nightly20270101abcdef0"]

/** A stand-in for `node:ffi`'s `dlopen`, which opens a library with no functions. */
const openNothing = () => ({ functions: {} })

describe("the Node release xrio starts on", () => {
  it("is checked against the range this package's manifest declares, the workspace's", () => {
    assert.deepStrictEqual(declaredRange, Option.some(workspaceRange))
  })

  it("is refused on each release outside an edge of the range, and taken in on each inside one", () => {
    assert.deepStrictEqual(outside.filter((release) => Option.isNone(refusalOf(release, declaredRange))), [])
    assert.deepStrictEqual(inside.filter((release) => Option.isSome(refusalOf(release, declaredRange))), [])
  })

  it("is refused whatever it is when the manifest declares no range, an empty one or one that cannot be read", () => {
    // An empty range is every version to semver, so it is refused here as one that names none.
    for (const range of [Option.none(), Option.some(""), Option.some(" "), Option.some("not a range")]) {
      assert.deepStrictEqual(
        refusalOf("26.13.1", range),
        Option.some(
          "this package declares no range of Node releases that can be read, so it cannot tell whether Node 26.13.1 "
            + "is one on which JSON.parse can read a key written as one escaped character as a backslash, which gives "
            + "wrong data and no error. Set XRIO_SKIP_NODE_CHECK=true to run it anyway."
        ),
        JSON.stringify(Option.getOrUndefined(range))
      )
    }
  })

  it.effect("ends every command before it reads the command line, naming the version, the range, the reason and the way past", () =>
    Effect.gen(function*() {
      for (const args of [["--version"], ["serve"], ["mcp"], ["fetch", "https://example.com/", "--in-process"]]) {
        for (const release of ["24.22.0", "26.12.0"]) {
          const ran = yield* xrio(args, { nodeVersion: release })
          assert.strictEqual(ran.code, unsupportedNode, `${args.join(" ")} on ${release}`)
          assert.strictEqual(ran.stdout, "")
          assert.strictEqual(
            ran.stderr,
            `xrio: Node ${release} is outside the range of releases this package declares, ${workspaceRange}: on a `
              + "release outside it, JSON.parse can read a key written as one escaped character as a backslash, "
              + "which gives wrong data and no error. Run xrio on a release in the range, or set "
              + "XRIO_SKIP_NODE_CHECK=true to run it on this one anyway.\n"
          )
        }
      }
      // A command line the parser would refuse is not read: the code is the Node release's, not a usage error's.
      assert.strictEqual((yield* xrio(["fetch", "--no-such-flag"], { nodeVersion: "26.12.0" })).code, unsupportedNode)
    }))

  it.effect("runs the command on a release outside the range when XRIO_SKIP_NODE_CHECK is a true boolean, and only then", () =>
    Effect.gen(function*() {
      // As Effect reads a boolean, which XRIO_NO_AUTHENTICATION is read as too.
      for (const value of ["true", "yes", "on", "y", "1"]) {
        const skipped = yield* xrio(["--version"], { nodeVersion: "26.12.0", env: { [skipVariable]: value } })
        assert.strictEqual(skipped.code, 0, value)
        assert.include(skipped.stdout, version)
        assert.strictEqual(skipped.stderr, "")
      }
      for (const value of ["false", "0", "", "yes please"]) {
        const ran = yield* xrio(["--version"], { nodeVersion: "26.12.0", env: { [skipVariable]: value } })
        assert.strictEqual(ran.code, unsupportedNode, value)
        assert.strictEqual(ran.stdout, "")
      }
    }))

  it.effect("runs the command on a release inside the range, saying nothing of it", () =>
    Effect.gen(function*() {
      for (const release of ["24.22.1", "26.12.1"]) {
        const ran = yield* xrio(["--version"], { nodeVersion: release })
        assert.strictEqual(ran.code, 0)
        assert.include(ran.stdout, version)
        assert.strictEqual(ran.stderr, "")
      }
    }))

  it.effect("ends every command on Windows on a Node without node:ffi, naming the release it needs, whatever XRIO_SKIP_NODE_CHECK says", () =>
    Effect.gen(function*() {
      const withoutFfi = { windows: true, load: () => undefined }
      // A release inside the range, and one outside it, whose own refusal would offer a way on that ends here.
      for (const release of ["24.22.1", "24.22.0"]) {
        for (const args of [["--version"], ["status"], ["serve"]]) {
          for (const env of [{}, { [skipVariable]: "true" }]) {
            const ran = yield* xrio(args, { nodeVersion: release, ffiHost: withoutFfi, env })
            assert.strictEqual(ran.code, unsupportedNode, `${release} ${args.join(" ")}`)
            assert.strictEqual(ran.stdout, "")
            assert.strictEqual(
              ran.stderr,
              `xrio: on Windows, xrio needs Node 26.12.1 or later, and this is Node ${release}: it reads the access `
                + "lists of the state directory, the browser directory and all they hold, and who owns them and the "
                + "folders they are in, through functions of Node's node:ffi that this Node does not have.\n"
            )
          }
        }
      }
      // A module with no dlopen, or with no toBuffer or getRawPointer, is no node:ffi the calls on Windows can use.
      for (
        const module of [
          {},
          { dlopen: openNothing },
          { dlopen: openNothing, toBuffer: () => Buffer.alloc(0) },
          { dlopen: openNothing, getRawPointer: () => 0n }
        ]
      ) {
        const partial = yield* xrio(["--version"], { ffiHost: { windows: true, load: () => module } })
        assert.strictEqual(partial.code, unsupportedNode, Object.keys(module).join())
        assert.include(partial.stderr, "through functions of Node's node:ffi that this Node does not have.\n")
      }
    }))

  it.effect("runs the command on Windows on a Node with node:ffi, and elsewhere on one without it", () =>
    Effect.gen(function*() {
      const ffi = { dlopen: openNothing, toBuffer: () => Buffer.alloc(0), getRawPointer: () => 0n }
      for (const ffiHost of [{ windows: true, load: () => ffi }, { windows: false, load: () => undefined }]) {
        const ran = yield* xrio(["--version"], { nodeVersion: "24.22.1", ffiHost })
        assert.strictEqual(ran.code, 0, JSON.stringify(ffiHost.windows))
        assert.include(ran.stdout, version)
        assert.strictEqual(ran.stderr, "")
      }
    }))
})
