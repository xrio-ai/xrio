// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The check of a published browser release's list before it is written to
 * the repository's `release-list` branch, the address the Engine's release
 * check is to read the list from.
 *
 * The list is read as an Engine of this checkout reads it, its signature
 * verified by a key this release of `xrio` trusts. It must sign, byte for
 * byte, the text the list's writer wrote in the release's run. Its newest
 * build must be the release's own version, and each of its files, every
 * download and the location database, must be a file of the folder the
 * release's tag names that the release holds, of the SHA-256 and size the
 * list gives: so the branch serves no list but the one written for this
 * release's files as they are. A list carried over from another release of
 * the same version, as a rebuild's, names that release's folder; a file
 * removed or replaced since the release was checked is not the one listed.
 *
 * An Engine that kept the list the branch serves now must take it: a list
 * issued earlier, or at once with the lesser signed text, is refused, so
 * that publishing an older release again never takes the branch back. The
 * same list as the branch's is taken, and the branch is then left as it is.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { Console, Effect, Option, Result, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import { keptBuildsProblem, openedOf, passedLine, readFile, refused, runCheck } from "./ListCheck.ts"
import { downloadsAtProblem } from "./ReleaseListWriter.ts"

/** A file of a release, as GitHub gives it among the release's assets. */
const Asset = Schema.Struct({
  name: Schema.String,
  /** `sha256:` and the file's SHA-256, which GitHub keeps for each file it holds. */
  digest: Schema.NullOr(Schema.String),
  size: Schema.Number
})
type Asset = typeof Asset.Type

/** The assets of a release, as GitHub gives them in its JSON. */
const decodeAssets = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Array(Asset)))

const decodeDownload = Schema.decodeUnknownResult(ReleaseList.Download)
const decodeDatabase = Schema.decodeUnknownResult(ReleaseList.LocationDatabaseDownload)

/** A file the newest build gives: what it is, its URL, SHA-256 and size. */
interface Listed {
  readonly what: string
  readonly url: string
  readonly sha256: string
  readonly size: number
}

/**
 * The files `newest` gives, each download and its location database, as the
 * Engine reads them, or why it gives none it can: a download or a database
 * that does not read so, or no download at all.
 */
const listedOf = (newest: ReleaseList.Build): Result.Result<ReadonlyArray<Listed>, string> => {
  const platforms = Object.keys(newest.downloads)
  if (platforms.length === 0) return Result.fail("gives no download")
  const listed: Array<Listed> = []
  for (const platform of platforms) {
    const download = decodeDownload(newest.downloads[platform])
    if (Result.isFailure(download)) return Result.fail(`gives a download for ${platform} that is none`)
    listed.push({ what: `its download for ${platform}`, ...download.success })
  }
  if (newest.locationDatabase !== undefined) {
    const database = decodeDatabase(newest.locationDatabase)
    if (Result.isFailure(database)) return Result.fail("gives a location database that is none")
    listed.push({ what: "its location database", ...database.success })
  }
  return Result.succeed(listed)
}

/**
 * Why `file` is not one of `assets`, a file of the folder `folder`, or none:
 * its URL must name a file of the folder itself, which the release holds
 * once, of the SHA-256 and size the list gives.
 */
const fileProblem = (file: Listed, folder: string, assets: ReadonlyArray<Asset>): string | undefined => {
  const name = file.url.startsWith(folder) ? file.url.slice(folder.length) : ""
  if (name === "" || name.includes("/")) {
    return `gives ${file.what} at ${file.url}, not a file of ${folder}, the folder of the release's own files`
  }
  const held = assets.filter((asset) => asset.name === name)
  return held.length === 1 && held[0]?.digest === `sha256:${file.sha256}` && held[0].size === file.size
    ? undefined
    : `gives ${file.what} as ${name}, of SHA-256 ${file.sha256} and ${file.size} bytes, which the release does not `
      + "hold once as that file"
}

/** What `checkedPublished` checks. */
export interface PublishedOptions {
  /** The release's list as it is served, signed: the bytes of its `release-list.json`. */
  readonly served: Uint8Array
  /**
   * The list's text as the list's writer wrote it in the release's run: the
   * bytes of the release's `release-list.unsigned.json`.
   */
  readonly unsigned: Uint8Array
  /** The version of the build the release is of, as its tag names it. */
  readonly version: string
  /** Whether to check a nightly list. */
  readonly nightly?: boolean
  /** The URL of the folder the release's files are downloaded from, which its tag names, ending in `/`. */
  readonly downloadsAt: string
  /** The release's files, as GitHub gives them among its assets: the bytes of their JSON. */
  readonly assets: Uint8Array
  /** The list the branch serves now, as it is served, or none before the branch is made. */
  readonly branch: Uint8Array | undefined
}

/**
 * The release's list `options.served` holds, or why it is refused: read as
 * an Engine reads it (`openedOf`), signing the writer's text unchanged, its
 * newest build of the release's version with its files the release's own
 * (`listedOf`, `fileProblem`), and not refused by an Engine that kept the
 * branch's list (`VerifiedLists.refusalOf`), which must itself be one an
 * Engine reads.
 */
export const checkedPublished = Effect.fn("PublishedListCheck.checkedPublished")(function*(
  options: PublishedOptions
) {
  const atProblem = downloadsAtProblem(options.downloadsAt)
  if (atProblem !== undefined) return yield* refused(`The release's folder cannot be used: ${atProblem}`)
  const keys = yield* ReleaseKeys.Trusted
  const read = openedOf("The release's list", options.served, keys)
  if (Result.isFailure(read)) return yield* refused(read.failure)
  if (!Buffer.from(read.success.text, "utf8").equals(options.unsigned)) {
    return yield* refused(
      "The release's list does not sign, byte for byte, the text the list's writer wrote in its run, "
        + "its release-list.unsigned.json"
    )
  }
  const newest = read.success.list.builds[0]
  if (newest?.version !== options.version) {
    return yield* refused(
      `The release's list gives ${newest?.version ?? "no build"} as its newest build, not ${options.version}, `
        + "the version of the release's tag"
    )
  }
  if (options.nightly === true) {
    if (options.branch !== undefined) {
      return yield* refused("A nightly list cannot update the stable release-list branch")
    }
    if (read.success.list.builds.some(({ channel }) => channel !== "next")) {
      return yield* refused("The nightly release's list contains a stable build")
    }
  } else if (read.success.list.builds.some(({ channel }) => channel === "next")) {
    return yield* refused("The stable release's list contains a nightly build")
  }
  const assets = decodeAssets(Buffer.from(options.assets).toString("utf8"))
  if (Result.isFailure(assets)) return yield* refused("The release's files cannot be read as GitHub gives them")
  const listed = listedOf(newest)
  const problem = Result.isFailure(listed)
    ? listed.failure
    : listed.success.map((file) => fileProblem(file, options.downloadsAt, assets.success)).find((each) =>
      each !== undefined
    )
  if (problem !== undefined) return yield* refused(`The release's list's newest build ${problem}`)
  if (options.branch === undefined) return read.success
  const branch = openedOf("The list the branch serves now", options.branch, keys)
  if (Result.isFailure(branch)) {
    // Taking it for no list would let a release whose keys are older than the branch's put its list back.
    return yield* refused(
      `${branch.failure}. Where its keys are ones this release no longer trusts, as after a key was replaced `
        + "with no list signed by both, a person sets the branch by hand or removes it, and runs the workflow again"
    )
  }
  const refusal = VerifiedLists.refusalOf(read.success, Option.some(branch.success))
  if (refusal !== undefined) {
    return yield* refused(`An Engine that kept the list the branch serves now refuses it: ${refusal}`)
  }
  const omitted = keptBuildsProblem(read.success, branch.success)
  return omitted === undefined ? read.success : yield* refused(omitted)
})

const run = Effect.fn("checkPublishedList")(function*(input: {
  readonly unsigned: string
  readonly version: string
  readonly downloadsAt: string
  readonly assets: string
  readonly nightly: boolean
  readonly branch: Option.Option<string>
  readonly list: string
}) {
  const read = yield* checkedPublished({
    served: yield* readFile(input.list),
    unsigned: yield* readFile(input.unsigned),
    version: input.version,
    nightly: input.nightly,
    downloadsAt: input.downloadsAt,
    assets: yield* readFile(input.assets),
    branch: Option.isSome(input.branch) ? yield* readFile(input.branch.value) : undefined
  })
  return yield* Console.log(`${passedLine(input.list, read)}, its newest build ${input.version}`)
})

const command = Command.make("check-published-list", {
  unsigned: Flag.String("unsigned").pipe(
    Flag.withDescription(
      "The list's text as the list's writer wrote it in the run: the release's release-list.unsigned.json"
    )
  ),
  version: Flag.String("version").pipe(
    Flag.withDescription("The version of the build the release is of, as its tag names it")
  ),
  downloadsAt: Flag.String("downloads-at").pipe(
    Flag.withDescription("The URL of the folder the release's files are downloaded from, ending in /")
  ),
  assets: Flag.String("assets").pipe(
    Flag.withDescription("The release's files, as GitHub gives them among its assets, as JSON")
  ),
  nightly: Flag.Boolean("nightly").pipe(Flag.withDefault(false), Flag.withDescription("Check a nightly release list")),
  branch: Flag.String("branch").pipe(
    Flag.optional,
    Flag.withDescription("The list the release-list branch serves now, as it is served, signed, if the branch exists")
  ),
  list: Argument.String("list").pipe(
    Argument.withDescription("The release's list as it is served, signed: its release-list.json")
  )
}, run)

/**
 * Runs the check as the command `process.argv` gives, trusting this
 * release's keys, or `keys` where a test of the scripts that run it gives
 * its own; a refusal is printed, and the process exits 1.
 */
export const main = (keys?: ReadonlyArray<ReleaseKeys.TrustedKey>) =>
  runCheck("check-published-list", Command.run(command, { version: "0.0.0" }), keys)
