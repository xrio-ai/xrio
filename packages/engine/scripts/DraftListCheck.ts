// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The check of a browser release's draft list, its signed release list,
 * before a person publishes the release. The list is read as an Engine reads
 * it: no longer than an Engine reads, its signature verified by a key this
 * release of `xrio` trusts, and not refused by an Engine that kept the list
 * of the release published before it. It must sign, byte for byte, the text
 * the list's writer wrote in the release's run, so that every field the
 * writer wrote, as whether the build fixes a security issue, is the one
 * signed. Its newest build must be the one the list's writer writes from the
 * release's own files: each platform's archive as that platform's download
 * and the location database as the build's, each read as the writer reads
 * it, with its whole URL under the release's folder, its SHA-256 and length,
 * the archive's version, build identifier and executable, and the database's
 * build time; and the rest of the list must be that earlier list's, as the
 * list's writer keeps it. So the check refuses a draft whose list an Engine
 * would refuse, whose list was written for other files or gives them fields
 * they do not have, or whose list was written on another list than the one
 * published before it.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Option, Result, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { basename } from "node:path"
import { isDeepStrictEqual } from "node:util"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import {
  type Archive,
  archiveOf,
  type ArchiveRead,
  downloadsAtProblem,
  readArchive,
  readDatabase
} from "./ReleaseListWriter.ts"

/** A draft's list is refused before its release is published, and why. */
class DraftListRefused extends Schema.TaggedError<DraftListRefused>()("DraftListRefused", {
  message: Schema.String
}) {}

const refused = (message: string) => new DraftListRefused({ message })

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

/** `value` as an object's fields, or none where it is no object. */
export const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  Option.getOrElse(decodeRecord(value), () => ({}))

/**
 * Why `listed`, a record of the newest build as the list gives it, is not
 * `written`, the record the list's writer gives the file `name`, or none:
 * the fields in which the two differ, or, where its URL differs, that URL.
 */
const recordProblem = (what: string, name: string, listed: unknown, written: Readonly<Record<string, unknown>>) => {
  const record = fieldsOf(listed)
  const fields = [...new Set([...Object.keys(record), ...Object.keys(written)])]
    .filter((field) => !isDeepStrictEqual(record[field], written[field]))
    .toSorted()
  if (fields.length === 0) return undefined
  if (fields.includes("url") && typeof record.url === "string") {
    const whole = ReleaseList.wholeUrlProblem(record.url)
    return `${what} is not ${name} of this release, but ${whole === undefined ? record.url : `a URL that ${whole}`}`
  }
  return `${what} gives ${name} other ${fields.join(", ")} than the list's writer reads from the file`
}

/** An archive of the release as the list's writer reads it, with its file's name. */
interface ArchiveFound extends ArchiveRead {
  readonly name: string
}

/**
 * Why `newest`, the newest build as the list gives it, is not the build the
 * list's writer writes from the release's files, or none: its version is
 * each archive's build's; it has a download for each archive's platform and
 * no other, each the record the writer gives that archive, with its URL,
 * SHA-256, length, executable and build identifier; and its location
 * database is the record the writer gives the database, with its build
 * time. So a list that names a file in another's place, or gives a file
 * fields the file does not have, is refused, though its URLs and digests be
 * right.
 */
const newestProblem = (
  newest: Readonly<Record<string, unknown>>,
  archives: ReadonlyArray<ArchiveFound>,
  database: { readonly name: string; readonly record: ReleaseList.LocationDatabaseDownload }
): string | undefined => {
  const other = archives.find(({ version }) => version !== newest.version)
  if (other !== undefined) {
    return `Its newest build is ${String(newest.version)}, but ${other.name} holds a build of ${other.version}`
  }
  const downloads = fieldsOf(newest.downloads)
  const named = Object.keys(downloads).toSorted()
  const given = archives.map(({ platform }) => platform).toSorted()
  if (!isDeepStrictEqual(named, given)) {
    return `Its newest build has downloads for ${named.join(", ") || "no platform"}, `
      + `not for ${given.join(", ")}, the platforms of this release's archives`
  }
  for (const { download, name, platform } of archives) {
    const problem = recordProblem(`Its newest build's download for ${platform}`, name, downloads[platform], download)
    if (problem !== undefined) return problem
  }
  return recordProblem("Its newest build's location database", database.name, newest.locationDatabase, database.record)
}

/** The list a verified text holds, as JSON, with every field the Engine's decoder leaves out. */
export const rawOf = (text: string): Record<string, unknown> => JSON.parse(text)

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
export const openedOf = (what: string, served: Uint8Array, keys: ReadonlyArray<ReleaseKeys.TrustedKey>) => {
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
  /**
   * The list's text as the list's writer wrote it in the release's run: the
   * bytes of the draft's `release-list.unsigned.json`, which the signed list
   * must sign unchanged.
   */
  readonly unsigned: Uint8Array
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
  // Every field the writer wrote, `security` among them, which no other file of the draft states.
  if (!Buffer.from(read.success.text, "utf8").equals(options.unsigned)) {
    return yield* refused(
      "The draft's list does not sign, byte for byte, the text the list's writer wrote in the run, "
        + "its release-list.unsigned.json"
    )
  }
  const earlier = options.earlier === undefined
    ? Result.succeed(undefined)
    : openedOf("The earlier list", options.earlier, keys)
  if (Result.isFailure(earlier)) return yield* refused(earlier.failure)
  // As the list's writer reads them, each from a copy of its own, so that what is compared is what it would write.
  const fileSystem = yield* FileSystem.FileSystem
  const copiesIn = yield* fileSystem.makeTempDirectoryScoped().pipe(
    Effect.mapError((error) => refused(`No folder for the files' copies can be made: ${error.message}`))
  )
  const archives = yield* Effect.forEach(
    options.archives,
    (archive) =>
      readArchive(archive, options.downloadsAt, copiesIn).pipe(
        Effect.map((found) => ({ ...found, name: basename(archive.path) })),
        Effect.mapError((error) => refused(error.message))
      )
  )
  const database = {
    name: basename(options.locationDatabase),
    record: yield* readDatabase(options.locationDatabase, options.downloadsAt, copiesIn).pipe(
      Effect.mapError((error) => refused(error.message))
    )
  }
  if (read.success.list.builds.length === 0) return yield* refused("The draft's list names no build")
  const builds = rawOf(read.success.text).builds
  const problem = earlierProblem(read.success, earlier.success)
    ?? newestProblem(fieldsOf(Array.isArray(builds) ? builds[0] : undefined), archives, database)
  return problem === undefined ? read.success : yield* refused(problem)
}, Effect.scoped)

const readFile = (path: string) =>
  Effect.flatMap(
    FileSystem.FileSystem,
    (fileSystem) =>
      fileSystem.readFile(path).pipe(Effect.mapError((error) => refused(`${path} cannot be read: ${error.message}`)))
  )

const run = Effect.fn("checkDraftList")(function*(input: {
  readonly downloadsAt: string
  readonly earlier: Option.Option<string>
  readonly unsigned: string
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
    unsigned: yield* readFile(input.unsigned),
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
  unsigned: Flag.String("unsigned").pipe(
    Flag.withDescription(
      "The list's text as the list's writer wrote it in the run: the draft's release-list.unsigned.json"
    )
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
