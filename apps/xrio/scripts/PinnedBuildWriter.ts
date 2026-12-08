// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The pin's writer: writes the build of Xrio Browser a release of `xrio`
 * pins (`PinnedBuild`) from the release list of that release, which the
 * package's build is given (`build.ts --release-list`): the list's text as
 * the list's writer writes it, the text that is signed before it is served.
 * It reads that text, not the list as served, since a signature it does not
 * check would vouch for nothing, and the release's own list is what it pins.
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
  channel: ReleaseList.Build.fields.channel,
  downloads: Schema.Record(Schema.String, ReleaseList.Download),
  locationDatabase: Schema.optionalKey(ReleaseList.LocationDatabaseDownload)
})

/** The list's builds as its text gives them, with the fields the Engine's reading of a build leaves out. */
const ListedBuilds = Schema.Struct({ builds: Schema.Array(Schema.Unknown) })

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const decodeBuilds = Schema.decodeUnknownResult(ListedBuilds)
const decodeList = Schema.decodeUnknownResult(ReleaseList.ReleaseList)
const decodeBuild = Schema.decodeUnknownResult(PinnableBuild)

/**
 * The pin of the release list `text`: its first build, the one the list's
 * writer adds for the release the list is written for, with the identifier
 * and SHA-256 of its download for each platform, and its location
 * database's SHA-256, length and build time where it gives one; with the
 * Persona schema of each download's library, which `pinOfListFile` holds to
 * the one this release reads. Or why there
 * is none: the text is no list the Engine reads, it names no build, or its
 * first build is from a different channel, has no download, has a download `xrio browser install` cannot
 * read, has a location database that cannot be read, or has a URL of either that
 * cannot be pinned, one that is not whole (`ReleaseList.wholeUrlProblem`), so
 * that `xrio browser install` reads it alike, and takes it, whatever address
 * the list is served from.
 */
const pinOf = (
  text: string,
  nightly: boolean
): Result.Result<
  { readonly pin: PinnedBuild.PinnedBuild; readonly personaSchemas: Record<string, number> },
  string
> => {
  const listed = Result.flatMap(
    decodeJson(text),
    (parsed) => Result.flatMap(decodeList(parsed), () => decodeBuilds(parsed))
  )
  if (Result.isFailure(listed)) return Result.fail(`it is no release list: ${listed.failure.message}`)
  const [first] = listed.success.builds
  if (first === undefined) return Result.fail("it names no build")
  const pinnable = decodeBuild(first)
  if (Result.isFailure(pinnable)) return Result.fail(`its first build cannot be pinned: ${pinnable.failure.message}`)
  const { channel, downloads, locationDatabase, version } = pinnable.success
  if (!nightly && channel === "next") return Result.fail("its first build is for the next channel")
  if (nightly && channel !== "next") return Result.fail("its first build is for the stable channel")
  if (Object.keys(downloads).length === 0) return Result.fail(`its first build, ${version}, has no download`)
  const urls = [
    ...Object.entries(downloads).map(([platform, { url }]) => [`its download for ${platform}`, url] as const),
    ...(locationDatabase === undefined ? [] : [["its location database", locationDatabase.url] as const])
  ]
  for (const [what, url] of urls) {
    const problem = ReleaseList.wholeUrlProblem(url)
    if (problem !== undefined) return Result.fail(`the URL of ${what} ${problem}`)
  }
  const pin: PinnedBuild.PinnedBuild = {
    version,
    ...(channel === undefined ? {} : { channel }),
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
  }
  const personaSchemas = Object.fromEntries(
    Object.entries(downloads).map(([platform, { personaSchema }]) => [platform, personaSchema])
  )
  return Result.succeed({ pin, personaSchemas })
}

/** The systems a platform of the list may be of, as Node names them (`process.platform`). */
const systems: ReadonlyArray<NodeJS.Platform> = ["linux", "darwin", "win32"]

/**
 * The processors a platform of the list may be for, as Node names them
 * (`process.arch`): every one, which the compiler holds the record to.
 */
const processors = Object.keys(
  {
    arm: true,
    arm64: true,
    ia32: true,
    loong64: true,
    mips: true,
    mipsel: true,
    ppc64: true,
    riscv64: true,
    s390x: true,
    x64: true
  } satisfies Record<NodeJS.Architecture, true>
)

/**
 * The system of `platform`, where it is a platform as `ReleaseList.thisPlatform`
 * writes one: a system and a processor Node names, joined by a dash. A name
 * Node never gives, as `linux-x86_64`, is one `xrio browser install` would
 * never look up.
 */
const systemOf = (platform: string): NodeJS.Platform | undefined =>
  systems.find((system) => processors.some((processor) => platform === `${system}-${processor}`))

/**
 * The pin of the release list at `listFile` (`pinOf`), read whole and
 * checked before anything is written, so that the package's build takes it
 * before removing its outputs, among which the list may be. The list's bytes
 * must be UTF-8 as they stand (`ReleaseList.textOf`), as the Engine reads a
 * list, and the list, served with as many signatures as a list carries
 * (`ReleaseList.fullySignedLength`), within the length the Engine reads
 * (`ReleaseList.maxListBytes`). Each platform of its first build must be
 * one Node names (`systemOf`). A first build this release of `xrio` does not
 * run (`SessionPool.runnableBuilds`) is refused, since `xrio browser
 * install` would refuse to install it, and so is one whose download for a
 * platform where Sessions present Personas has a library in another Persona
 * schema than this release reads, which the install there would refuse.
 */
export const pinOfListFile = Effect.fn("PinnedBuildWriter.pinOfListFile")(
  function*(listFile: string, nightly: boolean = false) {
    const fileSystem = yield* FileSystem.FileSystem
    const bytes = yield* fileSystem.readFile(listFile).pipe(
      Effect.mapError((error) => notWritten(`The release list cannot be read: ${error.message}`))
    )
    const text = ReleaseList.textOf(bytes)
    if (Result.isFailure(text)) return yield* notWritten(`The release list cannot be read: ${text.failure}`)
    const served = ReleaseList.fullySignedLength(text.success)
    if (served > ReleaseList.maxListBytes) {
      return yield* notWritten(
        `The release list would be ${served} bytes long as served, signed, past the ${ReleaseList.maxListBytes} the `
          + "Engine reads"
      )
    }
    const pin = pinOf(text.success, nightly)
    if (Result.isFailure(pin)) return yield* notWritten(`The release list cannot be pinned: ${pin.failure}`)
    const { pin: pinned, personaSchemas } = pin.success
    const { downloads, version } = pinned
    for (const platform of Object.keys(downloads)) {
      if (systemOf(platform) === undefined) {
        return yield* notWritten(
          `The release list's first build has a download for ${platform}, which is not a platform as Node names one: `
            + `expected <system>-<processor>, of ${systems.join(", ")} and ${processors.join(", ")}`
        )
      }
    }
    const runnable = yield* SessionPool.runnableBuilds().pipe(
      Effect.mapError((error) => notWritten(`What this release of xrio runs cannot be told: ${error.message}`))
    )
    if (!ReleaseList.runs(runnable, version)) {
      return yield* notWritten(`The release list's first build, ${version}, is not one this release of xrio runs`)
    }
    // Where Sessions present Personas, `xrio browser install` refuses a build whose library this release cannot read.
    for (const [platform, personaSchema] of Object.entries(personaSchemas)) {
      const system = systemOf(platform)
      if (system !== undefined && SessionPool.presentsPersonasOn(system) && personaSchema !== runnable.personaSchema) {
        return yield* notWritten(
          `The release list's first build's download for ${platform} has a Persona library in Persona schema `
            + `${personaSchema}, and this release of xrio reads schema ${
              runnable.personaSchema ?? "none that can be told"
            }`
        )
      }
    }
    return pinned
  }
)

/** Writes `pin`, as `pinOfListFile` gives it, to `pinFile`, a file that must not exist. */
export const writePin = Effect.fn("PinnedBuildWriter.writePin")(function*(
  pin: PinnedBuild.PinnedBuild,
  pinFile: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  // A new file only, so that no pin of an earlier build is written over unseen.
  yield* fileSystem.writeFileString(pinFile, `${JSON.stringify(pin, null, 2)}\n`, { flag: "wx" }).pipe(
    Effect.mapError((error) => notWritten(`${pinFile} cannot be written: ${error.message}`))
  )
})
