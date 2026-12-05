// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The check of a published browser release's list before it is written to
 * the repository's `release-list` branch, the address the Engine's release
 * check is to read the list from. The
 * list is read as an Engine of this checkout reads it, its signature verified
 * by a key this release of `xrio` trusts; it must sign, byte for byte, the
 * text the list's writer wrote in the release's run, and its newest build
 * must be the release's own version, with every file of it in the folder of
 * the release's own files, which the release's tag names, so that the branch
 * serves no list but the one written for this release: a list carried over
 * from another release of the same version, as a rebuild's, names that
 * release's folder. An Engine that kept the list the branch
 * serves now must take it: a list issued earlier, or at once with the lesser
 * signed text, is refused, so that publishing an older release again never
 * takes the branch back. The same list as the branch's is taken, and the
 * branch is then left as it is.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Option, Result, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as VerifiedLists from "../src/VerifiedLists.ts"
import { fieldsOf, openedOf, rawOf } from "./DraftListCheck.ts"
import { downloadsAtProblem } from "./ReleaseListWriter.ts"

/** A published release's list is not served from the branch, and why. */
class PublishedListRefused extends Schema.TaggedError<PublishedListRefused>()("PublishedListRefused", {
  message: Schema.String
}) {}

const refused = (message: string) => new PublishedListRefused({ message })

/**
 * What of `newest`, the newest build as the list's text gives it, is not a
 * file of `folder`, or none: each download's URL and its location
 * database's must name a file of the folder itself, and it must give one
 * download at least.
 */
const outsideOf = (newest: unknown, folder: string): string | undefined => {
  const build = fieldsOf(newest)
  const downloads = Object.values(fieldsOf(build.downloads)).map((download) => fieldsOf(download).url)
  if (downloads.length === 0) return "no download"
  const urls = build.locationDatabase === undefined
    ? downloads
    : [...downloads, fieldsOf(build.locationDatabase).url]
  const outside = urls.find((url) => {
    if (typeof url !== "string" || !url.startsWith(folder)) return true
    const name = url.slice(folder.length)
    return name === "" || name.includes("/")
  })
  return outside === undefined ? undefined : `a file at ${typeof outside === "string" ? outside : "no URL"}`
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
  /** The URL of the folder the release's files are downloaded from, which its tag names, ending in `/`. */
  readonly downloadsAt: string
  /** The list the branch serves now, as it is served, or none before the branch is made. */
  readonly branch: Uint8Array | undefined
}

/**
 * The release's list `options.served` holds, or why it is refused: read as
 * an Engine reads it (`openedOf`), signing the writer's text unchanged, its
 * newest build of the release's version with its files in the release's
 * folder (`outsideOf`), and not refused by an Engine that
 * kept the branch's list (`VerifiedLists.refusalOf`), which must itself be
 * one an Engine reads.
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
  const newest = read.success.list.builds[0]?.version
  if (newest !== options.version) {
    return yield* refused(
      `The release's list gives ${newest ?? "no build"} as its newest build, not ${options.version}, `
        + "the version of the release's tag"
    )
  }
  const builds = rawOf(read.success.text).builds
  const outside = outsideOf(Array.isArray(builds) ? builds[0] : undefined, options.downloadsAt)
  if (outside !== undefined) {
    return yield* refused(
      `The release's list gives its newest build ${outside}, not a file of ${options.downloadsAt}, `
        + "the folder of the release's own files"
    )
  }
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
  return refusal === undefined
    ? read.success
    : yield* refused(`An Engine that kept the list the branch serves now refuses it: ${refusal}`)
})

const readFile = Effect.fn("PublishedListCheck.readFile")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.readFile(path).pipe(
    Effect.mapError((error) => refused(`${path} cannot be read: ${error.message}`))
  )
})

const run = Effect.fn("checkPublishedList")(function*(input: {
  readonly unsigned: string
  readonly version: string
  readonly downloadsAt: string
  readonly branch: Option.Option<string>
  readonly list: string
}) {
  const { list, signedBy } = yield* checkedPublished({
    served: yield* readFile(input.list),
    unsigned: yield* readFile(input.unsigned),
    version: input.version,
    downloadsAt: input.downloadsAt,
    branch: Option.isSome(input.branch) ? yield* readFile(input.branch.value) : undefined
  })
  return yield* Console.log(
    `${input.list} passed: signed by ${signedBy.join(", ")}, issued ${new Date(list.issuedAt).toISOString()}, `
      + `its newest build ${input.version}`
  )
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
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.catchTag("PublishedListRefused", (error) =>
      Effect.andThen(
        Console.error(`check-published-list: ${error.message}`),
        Effect.sync(() => {
          process.exitCode = 1
        })
      )),
    (effect) => keys === undefined ? effect : Effect.provideService(effect, ReleaseKeys.Trusted, keys),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
  )
