// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The check of a draft release's signed release list before a person
 * publishes the release: the list is read as an Engine reads it, its
 * signature verified by a key this release of `xrio` trusts, and its newest
 * build must name the release's own files, each by its whole URL under the
 * release's folder and by its SHA-256 and length, while the build before it
 * must be the newest published release's. So a draft cannot be published
 * with a list that an Engine refuses, one written for other files, or one
 * written on another release than the one published before it.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Option, Result, Schema, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { createHash } from "node:crypto"
import { basename } from "node:path"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"

/** A release list is refused before its release is published, and why. */
class ReleaseListRefused extends Schema.TaggedError<ReleaseListRefused>()("ReleaseListRefused", {
  message: Schema.String
}) {}

const refused = (message: string) => new ReleaseListRefused({ message })

/**
 * Why `value` cannot name a release's folder of files, or none: a whole URL
 * (`ReleaseList.wholeUrlProblem`) of a folder, ending in `/`, with no query
 * or fragment, so that a file's URL in it is that text and the file's name.
 */
const folderProblem = (value: string): string | undefined => {
  const whole = ReleaseList.wholeUrlProblem(value)
  if (whole !== undefined) return `The URL ${whole}`
  const url = new URL(value)
  return url.pathname.endsWith("/") && url.search === "" && url.hash === ""
    ? undefined
    : "Expected the URL of a folder, ending in /, with no query or fragment"
}

/** One file of the release, as the list must name it: its URL, SHA-256 and length. */
interface ReleaseFile {
  readonly name: string
  readonly url: string
  readonly sha256: string
  readonly size: number
}

/** The SHA-256 and length of the file at `path`, read in one pass. */
const fileOf = Effect.fn("ReleaseListCheck.fileOf")(function*(path: string, downloadsAt: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const hash = createHash("sha256")
  let size = 0
  yield* fileSystem.stream(path).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        size += chunk.length
        hash.update(chunk)
      })
    ),
    Effect.mapError((error) => refused(`${path} cannot be read: ${error.message}`))
  )
  const name = basename(path)
  // As the list's writer names a file's URL, so that the two are compared as text.
  const url = new URL(encodeURIComponent(name), downloadsAt).href
  return { name, url, sha256: hash.digest("hex"), size } satisfies ReleaseFile
})

const decodeDownload = Schema.decodeUnknownOption(ReleaseList.Download)
const decodeDatabase = Schema.decodeUnknownOption(ReleaseList.LocationDatabaseDownload)

/**
 * Each record of `build` that names a file, its downloads' and its location
 * database's, as the list gives it, or why one does not read as a download.
 */
const recordsOf = (
  build: ReleaseList.Build
): Result.Result<ReadonlyArray<{ url: string; sha256: string; size: number }>, string> => {
  const records: Array<{ url: string; sha256: string; size: number }> = []
  for (const [platform, record] of Object.entries(build.downloads)) {
    const download = Option.getOrUndefined(decodeDownload(record))
    if (download === undefined) return Result.fail(`its download for ${platform} is not one an Engine installs`)
    records.push(download)
  }
  if (build.locationDatabase !== undefined) {
    const database = Option.getOrUndefined(decodeDatabase(build.locationDatabase))
    if (database === undefined) return Result.fail("its location database is not one an Engine downloads")
    records.push(database)
  }
  return Result.succeed(records)
}

/**
 * Why `build`, the newest of the list, does not name exactly `files`, or
 * none: each record's URL is one file's, written whole, with that file's
 * SHA-256 and length, and each file is named by one record. A list whose
 * newest build names a file of another release, or a file this draft does
 * not hold, is refused, however its SHA-256 compares.
 */
const newestProblem = (build: ReleaseList.Build, files: ReadonlyArray<ReleaseFile>): string | undefined => {
  const records = recordsOf(build)
  if (Result.isFailure(records)) return `Its newest build, ${build.version}: ${records.failure}`
  const named = new Set<string>()
  for (const record of records.success) {
    const file = files.find(({ url }) => url === record.url)
    if (file === undefined) {
      const whole = ReleaseList.wholeUrlProblem(record.url)
      return `Its newest build, ${build.version}, names a file that is not one of this release's: `
        + (whole === undefined ? record.url : `a URL that ${whole}`)
    }
    if (named.has(file.name)) return `Its newest build, ${build.version}, names ${file.name} twice`
    named.add(file.name)
    if (record.sha256 !== file.sha256 || record.size !== file.size) {
      return `Its newest build, ${build.version}, gives ${file.name} a SHA-256 or length other than the file's`
    }
  }
  const missing = files.filter(({ name }) => !named.has(name)).map(({ name }) => name)
  return missing.length === 0 ? undefined : `Its newest build, ${build.version}, does not name ${missing.join(", ")}`
}

/**
 * Why `builds`, the list's builds after its newest, are not those of the
 * list it was written on, or none: with `earlierAt` the folder of the newest
 * release published before this one, the build after the newest names files
 * in that folder alone; with none, as before the first release, the list
 * holds its newest build alone.
 */
const earlierProblem = (
  builds: ReadonlyArray<ReleaseList.Build>,
  earlierAt: string | undefined
): string | undefined => {
  const [earlier] = builds
  if (earlierAt === undefined) {
    return earlier === undefined
      ? undefined
      : `It holds builds before its newest, ${earlier.version} first, though no release was published before this one`
  }
  if (earlier === undefined) return `It holds its newest build alone, though it is to be written on ${earlierAt}`
  const records = recordsOf(earlier)
  if (Result.isFailure(records)) return `Its build before the newest, ${earlier.version}: ${records.failure}`
  const inFolder = (url: string) =>
    ReleaseList.wholeUrlProblem(url) === undefined && url.startsWith(earlierAt)
    && /^[^/?#]+$/u.test(url.slice(earlierAt.length))
  if (records.success.length === 0 || !records.success.every(({ url }) => inFolder(url))) {
    return `Its build before the newest, ${earlier.version}, is not the build of ${earlierAt}: `
      + "the list was not written on the newest published release"
  }
  return undefined
}

/** What `checkedList` checks. */
export interface CheckOptions {
  /** The list as it is served, signed: the bytes of the draft's `release-list.json`. */
  readonly served: Uint8Array
  /** The URL of the folder this release's files are downloaded from, ending in `/`. */
  readonly downloadsAt: string
  /** The URL of the folder of the newest release published before this one, or none before the first release. */
  readonly earlierAt: string | undefined
  /** The files the newest build must name, each once: the release's archives and its location database. */
  readonly files: ReadonlyArray<string>
}

/**
 * The list `options.served` holds, or why it is refused: read as an Engine
 * reads it (`ReleaseList.opened`), its signature verified by a key this
 * release trusts (`ReleaseKeys.Trusted`); its newest build naming exactly
 * `options.files` (`newestProblem`); and the build after it that of the
 * release published before this one (`earlierProblem`).
 */
export const checkedList = Effect.fn("ReleaseListCheck.checkedList")(function*(options: CheckOptions) {
  for (const [what, at] of [["--downloads-at", options.downloadsAt], ["--earlier-at", options.earlierAt]] as const) {
    const problem = at === undefined ? undefined : folderProblem(at)
    if (problem !== undefined) return yield* refused(`${what} cannot be used: ${problem}`)
  }
  if (options.files.length === 0) return yield* refused("No file of the release was given")
  const keys = yield* ReleaseKeys.Trusted
  const opened = ReleaseList.opened(options.served, keys)
  if (Result.isFailure(opened)) return yield* refused(`The list is refused, as an Engine refuses it: ${opened.failure}`)
  const { list, signedBy } = opened.success
  const files = yield* Effect.forEach(options.files, (path) => fileOf(path, options.downloadsAt))
  const [newest, ...earlier] = list.builds
  if (newest === undefined) return yield* refused("It names no build")
  const problem = newestProblem(newest, files) ?? earlierProblem(earlier, options.earlierAt)
  return problem === undefined ? { list, signedBy } : yield* refused(problem)
})

const run = Effect.fn("checkReleaseList")(function*(input: {
  readonly downloadsAt: string
  readonly earlierAt: Option.Option<string>
  readonly list: string
  readonly files: ReadonlyArray<string>
}) {
  const fileSystem = yield* FileSystem.FileSystem
  const served = yield* fileSystem.readFile(input.list).pipe(
    Effect.mapError((error) => refused(`${input.list} cannot be read: ${error.message}`))
  )
  const { list, signedBy } = yield* checkedList({
    served,
    downloadsAt: input.downloadsAt,
    earlierAt: Option.getOrUndefined(input.earlierAt),
    files: input.files
  })
  const [newest] = list.builds
  return yield* Console.log(
    `${input.list} passed: signed by ${signedBy.join(", ")}, issued ${new Date(list.issuedAt).toISOString()}, `
      + `its newest build ${newest?.version} naming each of the ${input.files.length} files given`
  )
})

const command = Command.make("check-release-list", {
  downloadsAt: Flag.String("downloads-at").pipe(
    Flag.withDescription("The URL of the folder this release's files are downloaded from, ending in /")
  ),
  earlierAt: Flag.String("earlier-at").pipe(
    Flag.optional,
    Flag.withDescription("The URL of the folder of the newest release published before this one, if any")
  ),
  list: Argument.String("list").pipe(
    Argument.withDescription("The release list as it is served, signed: the draft's release-list.json")
  ),
  files: Argument.String("file").pipe(
    Argument.variadic({ min: 1 }),
    Argument.withDescription("Each file the newest build must name: the release's archives and its location database")
  )
}, run)

/**
 * Runs the check as the command `process.argv` gives, trusting this
 * release's keys, or `keys` where a test of the scripts that run it gives
 * its own; a refusal is printed, and the process exits 1.
 */
export const main = (keys?: ReadonlyArray<ReleaseKeys.TrustedKey>) =>
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.catchTag("ReleaseListRefused", (error) =>
      Effect.andThen(
        Console.error(`check-release-list: ${error.message}`),
        Effect.sync(() => {
          process.exitCode = 1
        })
      )),
    (effect) => keys === undefined ? effect : Effect.provideService(effect, ReleaseKeys.Trusted, keys),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
  )
