// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Writes the release list with one more build of Xrio Browser, from its
 * archives, one per platform, as `browser/tools/pack.py` makes them:
 *
 *   node scripts/write-release-list.ts --downloads-at URL --security yes|no
 *     [--previous LIST] --out LIST PLATFORM=ARCHIVE...
 *
 * Each archive's download is its file's name in the folder `--downloads-at`
 * names, with its length and SHA-256, and its build's version and identifier
 * from its `xrio-build.json`. The build goes first in the list, before every
 * build of `--previous`, kept as it was. `--out` must not exist. Nothing is
 * downloaded or uploaded.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Option, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { archiveOf, releaseList, ReleaseListProblem } from "./ReleaseListWriter.ts"

const run = Effect.fn("writeReleaseList")(function*(input: {
  readonly downloadsAt: string
  readonly security: "yes" | "no"
  readonly previous: Option.Option<string>
  readonly out: string
  readonly archives: ReadonlyArray<string>
}) {
  const fileSystem = yield* FileSystem.FileSystem
  const archives = yield* Effect.forEach(input.archives, (argument) => {
    const archive = archiveOf(argument)
    return Result.isSuccess(archive)
      ? Effect.succeed(archive.success)
      : Effect.fail(new ReleaseListProblem({ message: `${argument}: ${archive.failure}` }))
  })
  const previous = Option.isSome(input.previous)
    ? yield* fileSystem.readFileString(input.previous.value).pipe(
      Effect.mapError((error) =>
        new ReleaseListProblem({ message: `The earlier list cannot be read: ${error.message}` })
      )
    )
    : undefined
  const text = yield* releaseList({
    archives,
    downloadsAt: input.downloadsAt,
    security: input.security === "yes",
    previous
  })
  // A new file only: a list written before is never replaced.
  yield* fileSystem.writeFileString(input.out, text, { flag: "wx" }).pipe(
    Effect.mapError((error) => new ReleaseListProblem({ message: `${input.out} cannot be written: ${error.message}` }))
  )
  return yield* Console.log(`Wrote ${input.out}: ${archives.length} archives of one build, first of the list`)
})

const command = Command.make("write-release-list", {
  // Read as given and checked by the writer, whose refusal never quotes it: the CLI's own would, credential and all.
  downloadsAt: Flag.String("downloads-at").pipe(
    Flag.withDescription("The URL of the folder the archives are downloaded from, ending in /")
  ),
  security: Flag.Literals("security", ["yes", "no"]).pipe(
    Flag.withDescription("Whether the build fixes a security issue, as each weekly Chromium update does")
  ),
  previous: Flag.File("previous", { mustExist: true }).pipe(
    Flag.optional,
    Flag.withDescription("The release list the build is added to")
  ),
  out: Flag.File("out").pipe(Flag.withDescription("The release list to write, a file that does not exist")),
  archives: Argument.String("archive").pipe(
    Argument.variadic({ min: 1 }),
    Argument.withDescription("Each archive of the build, as <platform>=<file>, such as linux-x64=browser.tar.xz")
  )
}, run)

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.catchTag("ReleaseListProblem", (error) =>
    Effect.andThen(
      Console.error(`write-release-list: ${error.message}`),
      Effect.sync(() => {
        process.exitCode = 1
      })
    )),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain
)
