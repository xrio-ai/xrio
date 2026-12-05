// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Loads the Persona library a build's archive carries as the Engine loads
 * the library of each build it starts, and fails on what the Engine would
 * refuse:
 *
 *   node scripts/check-build-library.ts FOLDER
 *
 * FOLDER is where an archive made by `browser/tools/pack.py` was unpacked,
 * as a stage of CI's is. Its library, the `personas` folder, is held to
 * this Engine's checks for the version its `xrio-build.json` gives
 * (`SessionPool.libraryIn`). The packer takes the library's entries by
 * their version and schema alone, and CI's suites run a staged build with
 * the library of the commit they test in place of the stage's own, so
 * without this check nothing between packing and a user's install loads an
 * archive's own library: the first to would be every user's update, which
 * refuses the build. Nothing is started.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { join } from "node:path"
import { buildFileName, buildLibraryName } from "../src/Files.ts"
import { BuildVersion } from "../src/ReleaseList.ts"
import { libraryIn } from "../src/SessionPool.ts"

/** An archive's library cannot be loaded as the Engine loads it, and why. */
class BuildLibraryProblem extends Schema.TaggedError<BuildLibraryProblem>()("BuildLibraryProblem", {
  message: Schema.String
}) {}

const problem = (message: string) => new BuildLibraryProblem({ message })

const decodeBuildFile = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: BuildVersion })))

const run = Effect.fn("checkBuildLibrary")(function*(input: { readonly folder: string }) {
  const file = join(input.folder, buildFileName)
  const text = yield* (yield* FileSystem.FileSystem).readFileString(file).pipe(
    Effect.mapError((error) => problem(`${file} cannot be read: ${error.message}`))
  )
  const { version } = yield* decodeBuildFile(text).pipe(
    Effect.mapError((error) => problem(`${file} gives no build version: ${error.message}`))
  )
  const library = join(input.folder, buildLibraryName)
  const entries = yield* libraryIn(library, version).pipe(
    Effect.mapError((error) =>
      problem(`The Persona library ${library} is refused for Xrio Browser ${version}: ${error.entry}: ${error.reason}`)
    )
  )
  return yield* Console.log(
    `The Persona library ${library} passes this Engine's checks for Xrio Browser ${version}: ${entries.length} entries`
  )
})

const command = Command.make("check-build-library", {
  folder: Argument.String("folder").pipe(
    Argument.withDescription("The folder an archive of Xrio Browser was unpacked into, with its xrio-build.json")
  )
}, run)

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.catchTag("BuildLibraryProblem", (error) =>
    Effect.andThen(
      Console.error(`check-build-library: ${error.message}`),
      Effect.sync(() => {
        process.exitCode = 1
      })
    )),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain
)
