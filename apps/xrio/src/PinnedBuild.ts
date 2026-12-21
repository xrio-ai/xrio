// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The build of Xrio Browser a release of `xrio` pins: one version, and for
 * each platform the identifier and the SHA-256 of that build's archive, as
 * the release list of that release gives them, with the location database
 * that build's release is tested with. The package's build writes it to
 * `pinned-build.json` at the package's root, from that list
 * (`scripts/PinnedBuildWriter.ts`), and `xrio browser install` installs it,
 * so that a release installs the build it was made and tested with, whatever
 * the list says later.
 */
import { ReleaseList } from "@xrio-ai/engine"
import { Context, Effect, FileSystem, Option, Result, Schema, Struct } from "effect"
import { fileURLToPath } from "node:url"

/** One platform's archive of the pinned build: the identifier of the build it holds, and its SHA-256. */
export const PinnedDownload = Schema.Struct({
  build: ReleaseList.BuildIdentifier,
  sha256: ReleaseList.Sha256
})
export type PinnedDownload = typeof PinnedDownload.Type

/**
 * The location database the pinned build's release is tested with: its
 * SHA-256, length and build time, as the list gives them. Not its URL, which
 * is the list's to give, as an archive's is.
 */
const PinnedDatabase = Schema.Struct(
  Struct.pick(ReleaseList.LocationDatabaseDownload.fields, ["sha256", "size", "buildEpoch"])
)
export type PinnedDatabase = typeof PinnedDatabase.Type

/**
 * The pinned build: its version, its archive for each platform, by Node's
 * platform name, as the list names it, and its location database, where its
 * build in the list gives one. A list whose first build gives none, as one
 * written by hand, gives a pin with none.
 */
export const PinnedBuild = Schema.Struct({
  version: ReleaseList.BuildVersion,
  downloads: Schema.Record(Schema.String, PinnedDownload),
  locationDatabase: Schema.optionalKey(PinnedDatabase)
})
export type PinnedBuild = typeof PinnedBuild.Type

/** The name of the pin's file, at the package's root. */
export const pinFileName = "pinned-build.json"

/**
 * The file this release's pin is read from: `pinned-build.json` at the
 * package's root, found from this module's own file as `../package.json` is
 * found, which reaches the root from the bundled command as from the source.
 */
export const PinFile = Context.Reference<string>("xrio/xrio/PinFile", {
  defaultValue: () => fileURLToPath(new URL(`../${pinFileName}`, import.meta.url))
})

/** This release's pin cannot be read, and why. */
class PinProblem extends Schema.TaggedError<PinProblem>()("PinProblem", { message: Schema.String }) {}

// The channel field identifies a pin from a retired nightly package.
const decodePin = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  ...PinnedBuild.fields,
  channel: Schema.optionalKey(Schema.Never)
})))

/** The pin `text` holds, as `pinned-build.json` holds it, or why it holds none. */
export const fromText = Effect.fn("PinnedBuild.fromText")(function*(text: string) {
  return yield* decodePin(text).pipe(
    Effect.mapError((error) => new PinProblem({ message: `it is no pin of a build: ${error.message}` }))
  )
})

/**
 * This release's pin, from the file `PinFile` names: none where there is no
 * such file, as for `xrio` run from a checkout where no build was given a
 * release list; refused where the file cannot be read or holds no pin.
 */
export const read = Effect.fn("PinnedBuild.read")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const file = yield* PinFile
  const text = yield* fileSystem.readFileString(file).pipe(
    Effect.map(Option.some),
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(Option.none<string>())
        : Effect.fail(new PinProblem({ message: `${file} cannot be read: ${error.message}` })))
  )
  if (Option.isNone(text)) return Option.none<PinnedBuild>()
  return Option.some(
    yield* decodePin(text.value).pipe(
      Effect.mapError((error) => new PinProblem({ message: `${file} is no pin of a build: ${error.message}` }))
    )
  )
})

/** What `pin` pins for `platform`, if anything. */
export const pinnedFor = (pin: PinnedBuild, platform: string): PinnedDownload | undefined =>
  Object.hasOwn(pin.downloads, platform) ? pin.downloads[platform] : undefined

/** The list gives no download of the pinned build that `xrio browser install` can use, and why. */
class PinnedDownloadRefused extends Schema.TaggedError<PinnedDownloadRefused>()("PinnedDownloadRefused", {
  reason: Schema.String
}) {}

/**
 * The download for `platform` of the build `version` that `pinned` names,
 * in `list`, the list at `listUrl`, as `xrio browser install` can use it, or
 * why it cannot (`PinnedDownloadRefused`): the list's download of the pinned
 * build's identifier (`ReleaseList.downloadOfBuild`), taken only where its
 * SHA-256 is the pin's too, so that the archive verified before anything of
 * it is used is the one this release pins, and its length is the one the
 * list gives. An operation of its own, so that a trace shows the install
 * taking this step.
 */
export const downloadIn = Effect.fn("PinnedBuild.downloadIn")(function*(
  list: ReleaseList.ReleaseList,
  listUrl: URL,
  version: string,
  pinned: PinnedDownload,
  platform: string
) {
  const usable = ReleaseList.downloadOfBuild(list, listUrl, version, pinned.build, platform)
  if (Result.isFailure(usable)) return yield* new PinnedDownloadRefused({ reason: usable.failure })
  return usable.success.download.sha256 === pinned.sha256
    ? usable.success
    : yield* new PinnedDownloadRefused({
      reason: `the release list gives its build ${pinned.build} a SHA-256 other than the one this release pins`
    })
})

/**
 * Whether `listed`, the location database a release list gives the pinned
 * build, is the one this release pins, `pinned`: of the same SHA-256, length
 * and build time, so that a list cannot give the pinned build another
 * database than the one this release is tested with.
 */
export const isPinnedDatabase = (listed: ReleaseList.LocationDatabaseDownload, pinned: PinnedDatabase): boolean =>
  listed.sha256 === pinned.sha256 && listed.size === pinned.size && listed.buildEpoch === pinned.buildEpoch

/** Whether `installed` is the build `version` that `pinned` names: of its version, identifier and SHA-256. */
export const isPinned = (
  installed: { readonly version: string; readonly build: string | undefined; readonly sha256: string | undefined },
  version: string,
  pinned: PinnedDownload
): boolean => installed.version === version && installed.build === pinned.build && installed.sha256 === pinned.sha256
