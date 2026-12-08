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
import { ReleaseList } from "@xrio-dev/engine"
import { Context, Effect, FileSystem, Option, Result, Schema, Struct } from "effect"
import { fileURLToPath } from "node:url"
import { PackageVersion } from "./Version.ts"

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
  channel: ReleaseList.Build.fields.channel,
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

const decodePin = Schema.decodeUnknownEffect(Schema.fromJsonString(PinnedBuild))

/** The package version still tells a nightly apart when its pin has gone missing. */
export const isNightlyPackage = Effect.fn("PinnedBuild.isNightlyPackage")(
  () => Effect.map(PackageVersion, (version) => /-next\.[0-9]{8}$/u.test(version))
)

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
  const nightlyPackage = yield* isNightlyPackage()
  if (Option.isNone(text)) {
    if (nightlyPackage) {
      return yield* new PinProblem({
        message: `This nightly package is missing its pinned browser. Reinstall the package to restore the pin. `
          + `Then run ${nightlyInstallCommand}`
      })
    }
    return Option.none<PinnedBuild>()
  }
  const pin = yield* decodePin(text.value).pipe(
    Effect.mapError((error) => new PinProblem({ message: `${file} is no pin of a build: ${error.message}` }))
  )
  if (nightlyPackage && pin.channel !== "next") {
    return yield* new PinProblem({
      message: `This nightly package needs a nightly pin. Reinstall the package to restore the pin. `
        + `Then run ${nightlyInstallCommand}`
    })
  }
  return Option.some(pin)
})

/** The package pin if it marks a nightly. An invalid or unreadable pin remains an error. */
export const readNightly = Effect.fn("PinnedBuild.readNightly")(
  () => read().pipe(Effect.map((pin) => Option.getOrUndefined(Option.filter(pin, ({ channel }) => channel === "next"))))
)

/** The command a nightly package gives when a user asks for a stable update. */
export const nightlyInstallCommand = "xrio browser install --release-list <signed-nightly-list-url>"

/** What `pin` pins for `platform`, if anything. */
export const pinnedFor = (pin: PinnedBuild, platform: string): PinnedDownload | undefined =>
  Object.hasOwn(pin.downloads, platform) ? pin.downloads[platform] : undefined

/**
 * The download for `platform` of the build `version` that `pinned` names,
 * in `list`, the list at `listUrl`, as `xrio browser install` can use it, or
 * why it cannot: the list's download of the pinned build's identifier
 * (`ReleaseList.downloadOfBuild`), taken only where its SHA-256 is the pin's
 * too, so that the archive verified before anything of it is used is the
 * one this release pins, and its length is the one the list gives.
 */
export const downloadIn = (
  list: ReleaseList.ReleaseList,
  listUrl: URL,
  version: string,
  pinned: PinnedDownload,
  platform: string,
  channel?: PinnedBuild["channel"]
): Result.Result<ReleaseList.Usable, string> => {
  const usable = ReleaseList.downloadOfBuild(list, listUrl, version, pinned.build, platform, channel)
  if (Result.isFailure(usable)) return usable
  return usable.success.download.sha256 === pinned.sha256
    ? usable
    : Result.fail(`the release list gives its build ${pinned.build} a SHA-256 other than the one this release pins`)
}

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
