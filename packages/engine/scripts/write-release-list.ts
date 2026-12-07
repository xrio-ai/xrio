// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Writes the release list with one more build of Xrio Browser, from its
 * archives, one per platform, as `browser/tools/pack.py` makes them:
 *
 *   node scripts/write-release-list.ts --downloads-at URL --security yes|no
 *     --location-database FILE [--channel stable|next] [--previous LIST] --out LIST PLATFORM=ARCHIVE...
 *
 * Each archive's download is its file's name in the folder `--downloads-at`
 * names, with its length and SHA-256, and its build's version and identifier
 * from its `xrio-build.json`, which must name a release build: CI stages
 * DCHECK builds from archives of their own, which no user may be given. The
 * build gives its location database, the file `--location-database` names,
 * DB-IP Lite City as DB-IP publishes it, which
 * `tools/fetch-location-database.sh --download` keeps: its name in the same
 * folder, its length, SHA-256 and build time. Each file is copied first, one
 * at a time, into a new folder beside `--out` that is removed once the copy
 * is read, so that every field of its download is of the same bytes: that
 * folder needs room for the largest file. The build goes first in the list,
 * before every build of `--previous`, kept as it was. `--previous` is
 * the list as it is served, signed, and its signature must verify by a key
 * this release trusts, so that a list changed since it was signed is never
 * signed again. `--out`, which must not exist, gets the list's text, issued
 * now, which is signed before it is served. Nothing is downloaded or
 * uploaded.
 *
 * On Linux, each download's executable is `chrome` at the archive's top. A
 * Linux build's executable must stay there, where an AppArmor profile for a
 * host that restricts unprivileged user namespaces is to cover it: a `chrome`
 * at the top of a build's own folder in the browser directory. A build whose
 * executable is elsewhere would not be covered by that profile.
 *
 * On macOS, each download's executable is the app bundle's,
 * `Chromium.app/Contents/MacOS/Chromium` (the writer's table,
 * `ReleaseListWriter.ts`), with the build's file and library beside the
 * bundle at the archive's top.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Option, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { dirname } from "node:path"
import { archiveOf, releaseList, ReleaseListProblem } from "./ReleaseListWriter.ts"

const run = Effect.fn("writeReleaseList")(function*(input: {
  readonly downloadsAt: string
  readonly security: "yes" | "no"
  readonly channel: "stable" | "next"
  readonly locationDatabase: string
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
    ? yield* fileSystem.readFile(input.previous.value).pipe(
      Effect.mapError((error) =>
        new ReleaseListProblem({ message: `The earlier list cannot be read: ${error.message}` })
      )
    )
    : undefined
  const text = yield* releaseList({
    archives,
    locationDatabase: input.locationDatabase,
    downloadsAt: input.downloadsAt,
    security: input.security === "yes",
    channel: input.channel === "next" ? "next" : undefined,
    previous,
    copiesIn: dirname(input.out)
  })
  // A new file only: a list written before is never replaced.
  yield* fileSystem.writeFileString(input.out, text, { flag: "wx" }).pipe(
    Effect.mapError((error) => new ReleaseListProblem({ message: `${input.out} cannot be written: ${error.message}` }))
  )
  return yield* Console.log(
    `Wrote ${input.out}: ${archives.length} archives of one build, with its location database, first of the list`
  )
})

const command = Command.make("write-release-list", {
  // Read as given and checked by the writer, whose refusal never quotes it: the CLI's own would, credential and all.
  downloadsAt: Flag.String("downloads-at").pipe(
    Flag.withDescription(
      "The URL of the folder the archives and the location database are downloaded from, ending in /"
    )
  ),
  security: Flag.Literals("security", ["yes", "no"]).pipe(
    Flag.withDescription("Whether the build fixes a security issue, as each weekly Chromium update does")
  ),
  channel: Flag.Literals("channel", ["stable", "next"]).pipe(
    Flag.withDefault("stable"),
    Flag.withDescription("The channel of the build added to the release list")
  ),
  locationDatabase: Flag.File("location-database", { mustExist: true }).pipe(
    Flag.withDescription("The location database the build's release is tested with, DB-IP Lite City's .mmdb.gz")
  ),
  previous: Flag.File("previous", { mustExist: true }).pipe(
    Flag.optional,
    Flag.withDescription("The release list the build is added to, as it is served, signed")
  ),
  out: Flag.File("out").pipe(
    Flag.withDescription("The release list's text to write, to be signed, a file that does not exist")
  ),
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
