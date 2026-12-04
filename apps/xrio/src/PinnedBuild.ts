// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The build of Xrio Browser a release of `xrio` pins: one version, and for
 * each platform the identifier and the SHA-256 of that build's archive, as
 * the release list of that release gives them. The package's build writes it
 * to `pinned-build.json` at the package's root, and `xrio browser install`
 * installs it, so that a release installs the build it was made and tested
 * with, whatever the list says later.
 */
import { ReleaseList } from "@xrio-dev/engine"
import { Context, Effect, FileSystem, Option, Result, Schema } from "effect"
import { fileURLToPath } from "node:url"

/** One platform's archive of the pinned build: the identifier of the build it holds, and its SHA-256. */
export const PinnedDownload = Schema.Struct({
  build: ReleaseList.BuildIdentifier,
  sha256: ReleaseList.Sha256
})
export type PinnedDownload = typeof PinnedDownload.Type

/** The pinned build: its version, and its archive for each platform, by Node's platform name, as the list names it. */
export const PinnedBuild = Schema.Struct({
  version: ReleaseList.BuildVersion,
  downloads: Schema.Record(Schema.String, PinnedDownload)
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
export class PinProblem extends Schema.TaggedError<PinProblem>()("PinProblem", { message: Schema.String }) {}

const decodePin = Schema.decodeUnknownEffect(Schema.fromJsonString(PinnedBuild))

/**
 * This release's pin, from the file `PinFile` names: none where there is no
 * such file, as for `xrio` run from its source, which no package's build
 * pinned; refused where the file cannot be read or holds no pin.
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

/**
 * The download for `platform` of the build `version` that `pinned` names,
 * in `list`, the list at `listUrl`, as `xrio browser install` can use it, or
 * why it cannot. It is the first of the list's downloads for `platform` of a
 * build of `version`, a security build or not, whose build's identifier is
 * the pin's, judged as `xrio browser update` judges a download
 * (`ReleaseList.usableOf`), and taken only where its SHA-256 is the pin's
 * too: so the archive verified before anything of it is used is the one this
 * release pins, and its length is the one the list gives.
 */
export const downloadIn = (
  list: ReleaseList.ReleaseList,
  listUrl: URL,
  version: string,
  pinned: PinnedDownload,
  platform: string
): Result.Result<ReleaseList.Usable, string> => {
  const record = list.builds
    .filter((build) => build.version === version && Object.hasOwn(build.downloads, platform))
    .map((build) => build.downloads[platform])
    .find((download) =>
      typeof download === "object" && download !== null && "build" in download && download.build === pinned.build
    )
  if (record === undefined) {
    return Result.fail(`the release list gives no download of its build ${pinned.build} for ${platform}`)
  }
  const usable = ReleaseList.usableOf(record, listUrl, platform)
  if (Result.isFailure(usable)) return usable
  return usable.success.download.sha256 === pinned.sha256
    ? usable
    : Result.fail(`the release list gives its build ${pinned.build} a SHA-256 other than the one this release pins`)
}
