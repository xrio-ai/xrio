// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { exportedSpans } from "@xrio-dev/driver/test/ExportedSpans"
import { listen } from "@xrio-dev/engine/test/Servers"
import { Cause, Effect, Exit, FileSystem, Option } from "effect"
import { chmodSync, realpathSync } from "node:fs"
import { createServer } from "node:http"
import { urlSecretsLeftOut } from "xrio-contract"
import { joinedAsWritten } from "../src/Folders.ts"
import * as LinuxMove from "../src/LinuxMove.ts"
import * as OwnFiles from "../src/OwnFiles.ts"
import * as PathNaming from "../src/PathNaming.ts"
import * as VerifiedDownload from "../src/VerifiedDownload.ts"

/**
 * Folders below the folder `below` whose paths hold user info, each with the
 * secret a cleaned naming must leave out: three named as a path the system
 * resolved writes `https://` with one `/`, with a password, one with a raw
 * space in it, one with a raw `?` and one with a raw `#` before its end; one
 * made as
 * `//sample-user@example.test`, a URL with no scheme, then named as the
 * system resolves it, with one `/`, so that its user info no longer reads as
 * a URL's; and two with a raw `@` in a query and in a fragment, whose secret
 * is what follows it.
 */
const secretFolders: ReadonlyArray<{ readonly at: (below: string) => string; readonly secret: string }> = [
  { at: (below) => joinedAsWritten(below, "https:", "reader:sample password@example.test"), secret: "sample password" },
  {
    at: (below) => joinedAsWritten(below, "https:", "reader:sample-prefix?tail@example.test"),
    secret: "sample-prefix"
  },
  { at: (below) => joinedAsWritten(below, "https:", "reader:sample-hash#tail@example.test"), secret: "sample-hash" },
  { at: (below) => `${below}//sample-user@example.test`, secret: "sample-user" },
  {
    at: (below) => joinedAsWritten(below, "https:", "example.test", "p?token=a@sample-query-tail"),
    secret: "sample-query-tail"
  },
  {
    at: (below) => joinedAsWritten(below, "https:", "example.test", "p#a@sample-fragment-tail"),
    secret: "sample-fragment-tail"
  }
]

/** The message `exit`'s failure gives, or none. */
const messageOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "" : Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => "",
    onSome: (error) => (error instanceof Error ? error.message : String(error))
  })

/**
 * A folder of the test's own at `at`, as the system resolves it, with the
 * files `taken` and `moved` in it, and the names `free` and `saved`, which no
 * entry has.
 */
const folderAt = (at: (below: string) => string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const made = at(realpathSync(yield* fileSystem.makeTempDirectoryScoped()))
    yield* fileSystem.makeDirectory(made, { recursive: true, mode: 0o700 })
    const folder = realpathSync(made)
    const [taken, moved] = [joinedAsWritten(folder, "taken"), joinedAsWritten(folder, "moved")]
    yield* fileSystem.writeFileString(taken, "here already")
    yield* fileSystem.writeFileString(moved, "to move")
    return { taken, moved, free: joinedAsWritten(folder, "free"), saved: joinedAsWritten(folder, "saved") }
  })

/**
 * The URL of a server on this machine's loopback address, for the scope,
 * that makes `file` read-only and then answers each request with one byte:
 * so that a download into `file`, made before its request, cannot then write
 * it.
 */
const lockingServer = (file: string) =>
  listen(
    createServer((_request, response) => {
      chmodSync(file, 0o400)
      response.end("x")
    }),
    new Set()
  ).pipe(Effect.map((port) => new URL(`http://127.0.0.1:${port}/file`)))

const expected: VerifiedDownload.Expected = { size: 1, sha256: "0".repeat(64) }

/**
 * Each step that writes or reads in a folder of the user's, failing on a
 * path in the folder `at` names, given `naming`, or none: a write to a file
 * there already, a rename onto one, a download into one, a download whose
 * file cannot be written once made, and a read of none.
 */
const steps = (at: (below: string) => string, naming?: PathNaming.PathNaming) =>
  Effect.gen(function*() {
    const { free, moved, saved, taken } = yield* folderAt(at)
    const url = yield* lockingServer(saved)
    const each: ReadonlyArray<
      { readonly span: string; readonly step: Effect.Effect<unknown, unknown, FileSystem.FileSystem> }
    > = [
      { span: "OwnFiles.writeSynced", step: OwnFiles.writeSynced(taken, new Uint8Array([1]), naming) },
      { span: "LinuxMove.renameWithoutReplacing", step: LinuxMove.renameWithoutReplacing(moved, taken, naming) },
      {
        span: "VerifiedDownload.download",
        // Never asked: the file the download would make is there already, which ends it first.
        step: VerifiedDownload.download(url, url, taken, expected, { naming })
      },
      { span: "VerifiedDownload.save", step: VerifiedDownload.download(url, url, saved, expected, { naming }) },
      { span: "VerifiedDownload.readVerified", step: VerifiedDownload.readVerified(free, expected, naming) }
    ]
    return each
  })

// The rename is Linux's alone; root may write a file its mode keeps read-only, so the save would not fail.
describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("PathNaming", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("names a failed step's path whole where no naming is given, as a command's own output does", () =>
      Effect.gen(function*() {
        for (const { at, secret } of secretFolders) {
          for (const { span, step } of yield* steps(at)) {
            const exit = yield* Effect.exit(step)
            assert.include(messageOf(exit), secret, span)
          }
        }
      }).pipe(Effect.scoped))

    it.effect("names a failed step's path cut, on its span too, where the naming is cleaned", () =>
      Effect.gen(function*() {
        for (const { at, secret } of secretFolders) {
          for (const { span, step } of yield* steps(at, PathNaming.cleaned)) {
            const { exit, failed, texts } = yield* exportedSpans(step)
            // A message names the path cut, or, as the save's does, names it not at all: the error by its code.
            assert.notInclude(messageOf(exit), secret, span)
            assert.include(failed, span)
            assert.notInclude(texts, secret, span)
          }
        }
      }).pipe(Effect.scoped))
  })
})

describe("PathNaming.cleaned", () => {
  it("names a path whose first ? or # comes before its last @ by the mark alone, since no reading tells which holds a secret", () => {
    for (
      const path of [
        "/cache/https:/example.test/p?token=a@tail/xrio",
        "/cache/https:/example.test/p#a@tail/xrio",
        "/cache/https:/reader:prefix?tail@example.test/xrio",
        "/cache/https:/reader:prefix#tail@example.test/xrio"
      ]
    ) {
      assert.strictEqual(PathNaming.cleaned.path(path), urlSecretsLeftOut, path)
    }
  })

  it("names any other path by what lies between its last @ and the first ? or # after it", () => {
    assert.strictEqual(
      PathNaming.cleaned.path("/cache/https:/reader:secret@example.test/p?token=a#b/xrio"),
      `example.test/p ${urlSecretsLeftOut}`
    )
    assert.strictEqual(
      PathNaming.cleaned.path("/cache/https:/reader:secret@example.test/xrio"),
      `example.test/xrio ${urlSecretsLeftOut}`
    )
    assert.strictEqual(PathNaming.cleaned.path("/cache?part=1/xrio"), `/cache ${urlSecretsLeftOut}`)
    assert.strictEqual(PathNaming.cleaned.path("/cache/xrio"), "/cache/xrio")
  })
})
