// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The check of a browser release's draft list, its signed release list,
 * before a person publishes the release. The list is read as an Engine reads
 * it: no longer than an Engine reads, its signature verified by a key this
 * release of `xrio` trusts, and not refused by an Engine that kept the list
 * of the release published before it. Its newest build must name the
 * release's own files, each platform's archive as that platform's download
 * and the location database as the build's, by its whole URL under the
 * release's folder and by its SHA-256 and length; and the rest of the list
 * must be that earlier list's, as the list's writer keeps it. So the check
 * refuses a draft whose list an Engine would refuse, whose list was written
 * for other files, or whose list was written on another list than the one
 * published before it.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Option, Result, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { isDeepStrictEqual } from "node:util"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import { type Archive, archiveOf, digestOf, downloadsAtProblem, downloadUrl } from "./ReleaseListWriter.ts"

/** A draft's list is refused before its release is published, and why. */
class DraftListRefused extends Schema.TaggedError<DraftListRefused>()("DraftListRefused", {
  message: Schema.String
}) {}

const refused = (message: string) => new DraftListRefused({ message })

/** One file of the release, as its list must name it: its URL, SHA-256 and length. */
interface ReleaseFile {
  readonly name: string
  readonly url: string
  readonly sha256: string
  readonly size: number
}

/** The file at `path` as the list's writer names it under `downloadsAt`, with its SHA-256 and length. */
const releaseFileOf = Effect.fn("DraftListCheck.releaseFileOf")(function*(path: string, downloadsAt: string) {
  // The writer's own reading and naming, so that the two are compared as text.
  const { sha256, size } = yield* digestOf({ path, copy: path }).pipe(
    Effect.mapError((error) => refused(error.message))
  )
  return { name: path.slice(path.lastIndexOf("/") + 1), url: downloadUrl(path, downloadsAt), sha256, size }
})

/** Why `record`, a file's record as a list gives it, does not name `file`, or none. */
const namesProblem = (what: string, record: { url: string; sha256: string; size: number }, file: ReleaseFile) => {
  if (record.url !== file.url) {
    const whole = ReleaseList.wholeUrlProblem(record.url)
    return `${what} is not ${file.name} of this release, but ${
      whole === undefined ? record.url : `a URL that ${whole}`
    }`
  }
  return record.sha256 === file.sha256 && record.size === file.size
    ? undefined
    : `${what} gives ${file.name} a SHA-256 or length other than the file's`
}

const decodeDownload = Schema.decodeUnknownOption(ReleaseList.Download)
const decodeDatabase = Schema.decodeUnknownOption(ReleaseList.LocationDatabaseDownload)

/**
 * Why `build`, the newest of the list, does not name exactly the release's
 * files, or none: a download for each archive's platform and no other, each
 * that archive's, and the location database as the build's.
 */
const newestProblem = (
  build: ReleaseList.Build,
  archives: ReadonlyArray<{ readonly platform: string; readonly file: ReleaseFile }>,
  database: ReleaseFile
): string | undefined => {
  const named = Object.keys(build.downloads).toSorted()
  const given = archives.map(({ platform }) => platform).toSorted()
  if (!isDeepStrictEqual(named, given)) {
    return `Its newest build, ${build.version}, has downloads for ${named.join(", ") || "no platform"}, `
      + `not for ${given.join(", ")}, the platforms of this release's archives`
  }
  for (const { file, platform } of archives) {
    const download = Option.getOrUndefined(decodeDownload(build.downloads[platform]))
    if (download === undefined) return `Its newest build's download for ${platform} is not one an Engine installs`
    const problem = namesProblem(`Its newest build's download for ${platform}`, download, file)
    if (problem !== undefined) return problem
  }
  const listed = Option.getOrUndefined(decodeDatabase(build.locationDatabase))
  if (listed === undefined) return `Its newest build, ${build.version}, gives no location database an Engine downloads`
  return namesProblem("Its newest build's location database", listed, database)
}

/** The list a verified text holds, as JSON, with every field the Engine's decoder leaves out. */
const rawOf = (text: string): Record<string, unknown> => JSON.parse(text)

/**
 * Why `read`, the draft's list, was not written on `earlier`, the list of
 * the release published before it, or none: an Engine that kept `earlier`
 * refuses `read` (`VerifiedLists.refusalOf`), or `read` is not `earlier` with
 * one build added first, every other field and build kept as it was, as the
 * list's writer writes it. With no earlier list, as before the first
 * release, `read` must hold its newest build alone.
 */
const earlierProblem = (read: ReleaseList.Verified, earlier: ReleaseList.Verified | undefined): string | undefined => {
  if (earlier === undefined) {
    return read.list.builds.length === 1
      ? undefined
      : "It holds builds before its newest, though no release was published before this one"
  }
  const refusal = VerifiedLists.refusalOf(read, Option.some(earlier))
  if (refusal !== undefined) return `An Engine that kept the earlier list refuses it: ${refusal}`
  const { builds, issuedAt: _issuedAt, ...rest } = rawOf(read.text)
  const { issuedAt: _earlierIssuedAt, ...earlierRest } = rawOf(earlier.text)
  const kept = { ...rest, builds: Array.isArray(builds) ? builds.slice(1) : builds }
  return isDeepStrictEqual(kept, earlierRest)
    ? undefined
    : "It is not the earlier list with one build added first: a build or field of the earlier list was changed, "
      + "left out or added"
}

/**
 * `served`, a list as it is served, as an Engine reads it, or why it is
 * refused: no longer than an Engine reads (`ReleaseList.maxListBytes`), and
 * opened by a key this release trusts (`ReleaseList.opened`).
 */
const openedOf = (what: string, served: Uint8Array, keys: ReadonlyArray<ReleaseKeys.TrustedKey>) => {
  if (served.length > ReleaseList.maxListBytes) {
    return Result.fail(
      `${what} is ${served.length} bytes long, past the ${ReleaseList.maxListBytes} an Engine reads`
    )
  }
  return Result.mapError(
    ReleaseList.opened(served, keys),
    (problem) => `${what} is refused, as an Engine refuses it: ${problem}`
  )
}

/** What `checkedList` checks. */
export interface CheckOptions {
  /** The draft's list as it is served, signed: the bytes of its `release-list.json`. */
  readonly served: Uint8Array
  /** The list of the release published before this one, as it is served, or none before the first release. */
  readonly earlier: Uint8Array | undefined
  /** The URL of the folder this release's files are downloaded from, ending in `/`. */
  readonly downloadsAt: string
  /** The release's archives, each with its platform. */
  readonly archives: ReadonlyArray<Archive>
  /** The release's location database. */
  readonly locationDatabase: string
}

/**
 * The draft's list `options.served` holds, or why it is refused: read as an
 * Engine reads it (`openedOf`), and the earlier list too; written on the
 * earlier list (`earlierProblem`); and its newest build naming the release's
 * files (`newestProblem`).
 */
export const checkedList = Effect.fn("DraftListCheck.checkedList")(function*(options: CheckOptions) {
  const atProblem = downloadsAtProblem(options.downloadsAt)
  if (atProblem !== undefined) return yield* refused(`The downloads' folder cannot be used: ${atProblem}`)
  if (options.archives.length === 0) return yield* refused("No archive of the release was given")
  const keys = yield* ReleaseKeys.Trusted
  const read = openedOf("The draft's list", options.served, keys)
  if (Result.isFailure(read)) return yield* refused(read.failure)
  const earlier = options.earlier === undefined
    ? Result.succeed(undefined)
    : openedOf("The earlier list", options.earlier, keys)
  if (Result.isFailure(earlier)) return yield* refused(earlier.failure)
  const archives = yield* Effect.forEach(
    options.archives,
    ({ path, platform }) => Effect.map(releaseFileOf(path, options.downloadsAt), (file) => ({ platform, file }))
  )
  const database = yield* releaseFileOf(options.locationDatabase, options.downloadsAt)
  const [newest] = read.success.list.builds
  if (newest === undefined) return yield* refused("The draft's list names no build")
  const problem = earlierProblem(read.success, earlier.success) ?? newestProblem(newest, archives, database)
  return problem === undefined ? read.success : yield* refused(problem)
})

const readFile = (path: string) =>
  Effect.flatMap(
    FileSystem.FileSystem,
    (fileSystem) =>
      fileSystem.readFile(path).pipe(Effect.mapError((error) => refused(`${path} cannot be read: ${error.message}`)))
  )

const run = Effect.fn("checkDraftList")(function*(input: {
  readonly downloadsAt: string
  readonly earlier: Option.Option<string>
  readonly locationDatabase: string
  readonly list: string
  readonly archives: ReadonlyArray<string>
}) {
  const archives = yield* Effect.forEach(input.archives, (argument) => {
    const archive = archiveOf(argument)
    return Result.isSuccess(archive)
      ? Effect.succeed(archive.success)
      : Effect.fail(refused(`${argument}: ${archive.failure}`))
  })
  const { list, signedBy } = yield* checkedList({
    served: yield* readFile(input.list),
    earlier: Option.isSome(input.earlier) ? yield* readFile(input.earlier.value) : undefined,
    downloadsAt: input.downloadsAt,
    archives,
    locationDatabase: input.locationDatabase
  })
  return yield* Console.log(
    `${input.list} passed: signed by ${signedBy.join(", ")}, issued ${new Date(list.issuedAt).toISOString()}, `
      + `its newest build ${list.builds[0]?.version} naming the ${archives.length} archives and the location database`
  )
})

const command = Command.make("check-draft-list", {
  downloadsAt: Flag.String("downloads-at").pipe(
    Flag.withDescription("The URL of the folder this release's files are downloaded from, ending in /")
  ),
  earlier: Flag.String("earlier").pipe(
    Flag.optional,
    Flag.withDescription("The list of the release published before this one, as it is served, signed, if any")
  ),
  locationDatabase: Flag.String("location-database").pipe(
    Flag.withDescription("The release's location database, which the newest build must give as its own")
  ),
  list: Argument.String("list").pipe(
    Argument.withDescription("The draft's release list as it is served, signed: its release-list.json")
  ),
  archives: Argument.String("archive").pipe(
    Argument.variadic({ min: 1 }),
    Argument.withDescription("Each archive of the release, as <platform>=<file>, such as linux-x64=browser.tar.xz")
  )
}, run)

/**
 * Runs the check as the command `process.argv` gives, trusting this
 * release's keys, or `keys` where a test of the scripts that run it gives
 * its own; a refusal is printed, and the process exits 1.
 */
export const main = (keys?: ReadonlyArray<ReleaseKeys.TrustedKey>) =>
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.catchTag("DraftListRefused", (error) =>
      Effect.andThen(
        Console.error(`check-draft-list: ${error.message}`),
        Effect.sync(() => {
          process.exitCode = 1
        })
      )),
    (effect) => keys === undefined ? effect : Effect.provideService(effect, ReleaseKeys.Trusted, keys),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
  )
