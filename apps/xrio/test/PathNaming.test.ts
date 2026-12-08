// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { exportedSpans } from "@xrio-dev/driver/test/ExportedSpans"
import { Cause, Effect, Exit, FileSystem, Option } from "effect"
import { realpathSync } from "node:fs"
import { urlSecretsLeftOut } from "xrio-contract"
import { joinedAsWritten } from "../src/Folders.ts"
import * as LinuxMove from "../src/LinuxMove.ts"
import * as OwnFiles from "../src/OwnFiles.ts"
import * as PathNaming from "../src/PathNaming.ts"
import * as VerifiedDownload from "../src/VerifiedDownload.ts"

/** Names of a folder that read as a URL with a password, as a path the system resolved writes `https://` with one `/`. */
const passwordFolder = ["https:", "reader:sample password@example.test"]
const password = "sample password"

/** The message `exit`'s failure gives, or none. */
const messageOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "" : Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => "",
    onSome: (error) => (error instanceof Error ? error.message : String(error))
  })

/** A folder of the test's own, below `passwordFolder`, with the files `taken` and `moved` in it, and a name no entry has. */
const folderWithPassword = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const folder = joinedAsWritten(realpathSync(yield* fileSystem.makeTempDirectoryScoped()), ...passwordFolder)
  yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 })
  const [taken, moved] = [joinedAsWritten(folder, "taken"), joinedAsWritten(folder, "moved")]
  yield* fileSystem.writeFileString(taken, "here already")
  yield* fileSystem.writeFileString(moved, "to move")
  return { taken, moved, free: joinedAsWritten(folder, "free") }
})

const expected: VerifiedDownload.Expected = { size: 1, sha256: "0".repeat(64) }

/**
 * Each step that writes or reads in a folder of the user's, failing on a
 * path that holds a password, given each naming: a write to a file there
 * already, a rename onto one, a download into one, and a read of none.
 */
const steps = (naming: PathNaming.PathNaming) =>
  Effect.gen(function*() {
    const { free, moved, taken } = yield* folderWithPassword
    const each: ReadonlyArray<
      { readonly span: string; readonly step: Effect.Effect<unknown, unknown, FileSystem.FileSystem> }
    > = [
      { span: "OwnFiles.writeSynced", step: OwnFiles.writeSynced(taken, new Uint8Array([1]), naming) },
      { span: "LinuxMove.renameWithoutReplacing", step: LinuxMove.renameWithoutReplacing(moved, taken, naming) },
      {
        span: "VerifiedDownload.download",
        // Never asked: the file the download would make is there already, which ends it first.
        step: VerifiedDownload.download(
          new URL("http://127.0.0.1:9/"),
          new URL("http://127.0.0.1:9/"),
          taken,
          expected,
          {
            naming
          }
        )
      },
      { span: "VerifiedDownload.readVerified", step: VerifiedDownload.readVerified(free, expected, naming) }
    ]
    return each
  })

// The rename is Linux's alone.
describe.skipIf(process.platform !== "linux")("PathNaming", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("names a failed step's path whole by default, as a command's own output does", () =>
      Effect.gen(function*() {
        for (const { span, step } of yield* steps(PathNaming.asWritten)) {
          const exit = yield* Effect.exit(step)
          assert.include(messageOf(exit), password, span)
        }
      }).pipe(Effect.scoped))

    it.effect("names a failed step's path cut, on its span too, where the naming is cleaned", () =>
      Effect.gen(function*() {
        for (const { span, step } of yield* steps(PathNaming.cleaned)) {
          const { exit, failed, texts } = yield* exportedSpans(step)
          const message = messageOf(exit)
          assert.include(message, urlSecretsLeftOut, span)
          assert.notInclude(message, password, span)
          assert.include(failed, span)
          assert.notInclude(texts, password, span)
        }
      }).pipe(Effect.scoped))
  })
})
