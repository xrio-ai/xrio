// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The pin's writer: writes the build of Xrio Browser a release of `xrio`
 * pins (`PinnedBuild`) from the release list of that release, which the
 * package's build is given (`build.ts --release-list`).
 */
import { ReleaseList, SessionPool } from "@xrio-dev/engine"
import { Effect, FileSystem, Result, Schema } from "effect"
import type * as PinnedBuild from "../src/PinnedBuild.ts"

/** The pin cannot be written from the release list, and why. */
class PinNotWritten extends Schema.TaggedError<PinNotWritten>()("PinNotWritten", { message: Schema.String }) {}

const notWritten = (message: string) => new PinNotWritten({ message })

/**
 * A build of the list as the pin takes it: each of its downloads read as
 * `xrio browser install` reads one (`ReleaseList.Download`), and its location
 * database, where it gives one, as the list's writer gives it.
 */
const PinnableBuild = Schema.Struct({
  version: ReleaseList.BuildVersion,
  downloads: Schema.Record(Schema.String, ReleaseList.Download),
  locationDatabase: Schema.optionalKey(ReleaseList.LocationDatabaseDownload)
})

/** The list's builds as its text gives them, with the fields the Engine's reading of a build leaves out. */
const ListedBuilds = Schema.Struct({ builds: Schema.Array(Schema.Unknown) })

const decodeList = Schema.decodeUnknownResult(Schema.fromJsonString(ReleaseList.ReleaseList))
const decodeBuilds = Schema.decodeUnknownResult(Schema.fromJsonString(ListedBuilds))
const decodeBuild = Schema.decodeUnknownResult(PinnableBuild)

/**
 * The pin of the release list `text`: its first build, the one the list's
 * writer adds for the release the list is written for, with the identifier
 * and SHA-256 of its download for each platform, and its location
 * database's SHA-256, length and build time where it gives one. Or why there
 * is none: the text is no list the Engine reads, it names no build, or its
 * first build has no download, a download `xrio browser install` cannot
 * read, or a location database that cannot be read.
 */
const pinOf = (text: string): Result.Result<PinnedBuild.PinnedBuild, string> => {
  const listed = Result.flatMap(decodeList(text), () => decodeBuilds(text))
  if (Result.isFailure(listed)) return Result.fail(`it is no release list: ${listed.failure.message}`)
  const [first] = listed.success.builds
  if (first === undefined) return Result.fail("it names no build")
  const pinnable = decodeBuild(first)
  if (Result.isFailure(pinnable)) return Result.fail(`its first build cannot be pinned: ${pinnable.failure.message}`)
  const { downloads, locationDatabase, version } = pinnable.success
  if (Object.keys(downloads).length === 0) return Result.fail(`its first build, ${version}, has no download`)
  return Result.succeed({
    version,
    downloads: Object.fromEntries(
      Object.entries(downloads).map(([platform, { build, sha256 }]) => [platform, { build, sha256 }])
    ),
    ...(locationDatabase === undefined ? {} : {
      locationDatabase: {
        sha256: locationDatabase.sha256,
        size: locationDatabase.size,
        buildEpoch: locationDatabase.buildEpoch
      }
    })
  })
}

/** The systems a platform of the list may be of, as Node names them, a platform being one joined with a processor. */
const systems: ReadonlyArray<NodeJS.Platform> = ["linux", "darwin", "win32"]

/** The system of `platform`, as `ReleaseList.thisPlatform` writes one, if Node names it. */
const systemOf = (platform: string): NodeJS.Platform | undefined =>
  systems.find((system) => platform.startsWith(`${system}-`))

/**
 * Writes the pin of the release list at `listFile` (`pinOf`) to `pinFile`,
 * a file that must not exist, and gives it. A first build this release of
 * `xrio` does not run on one of its platforms (`SessionPool.runnableBuilds`)
 * is refused, since `xrio browser install` would refuse to install it there.
 */
export const writePin = Effect.fn("PinnedBuildWriter.writePin")(function*(listFile: string, pinFile: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const text = yield* fileSystem.readFileString(listFile).pipe(
    Effect.mapError((error) => notWritten(`The release list cannot be read: ${error.message}`))
  )
  const pin = pinOf(text)
  if (Result.isFailure(pin)) return yield* notWritten(`The release list cannot be pinned: ${pin.failure}`)
  const { downloads, version } = pin.success
  for (const platform of Object.keys(downloads)) {
    const system = systemOf(platform)
    if (system === undefined) {
      return yield* notWritten(
        `The release list's first build has a download for ${platform}, a platform of no system`
          + ` Node names: expected ${systems.map((known) => `${known}-<processor>`).join(", ")}`
      )
    }
    const runnable = yield* SessionPool.runnableBuilds(system).pipe(
      Effect.mapError((error) => notWritten(`What this release of xrio runs cannot be told: ${error.message}`))
    )
    if (!ReleaseList.runs(runnable, version)) {
      return yield* notWritten(
        `The release list's first build, ${version}, is not one this release of xrio runs on `
          + platform
      )
    }
  }
  // A new file only, so that no pin of an earlier build is written over unseen.
  yield* fileSystem.writeFileString(pinFile, `${JSON.stringify(pin.success, null, 2)}\n`, { flag: "wx" }).pipe(
    Effect.mapError((error) => notWritten(`${pinFile} cannot be written: ${error.message}`))
  )
  return pin.success
})
