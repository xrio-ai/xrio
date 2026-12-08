// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release list: the public list of Xrio Browser builds, which the
 * Engine's daily release check reads and `xrio browser update` installs
 * from, each request over this machine's own connection with nothing about
 * its user in it.
 */
import { type Duration, Effect, Exit, Option, Result, Schema, Scope } from "effect"
import { isUtf8 } from "node:buffer"
import { type ClientRequest, type IncomingMessage, request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { BuildIdentifier as ContractBuildIdentifier, BuildVersion as ContractBuildVersion } from "xrio-contract"
import * as ReleaseKeys from "./ReleaseKeys.ts"

/**
 * Whether `hostname`, as the URL Standard writes a URL's host, is this
 * machine's loopback address: an IPv4 address in 127.0.0.0/8, or `[::1]`.
 * A name such as `localhost` is not, since a name can be made to resolve
 * elsewhere.
 */
const isLoopback = (hostname: string) => hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname)

/**
 * Why `url` cannot be where a release list or a build comes from, or none
 * when it can: an https URL, or an http one to this machine's loopback
 * address, without a user name or password. Plain http elsewhere would let
 * whoever is on the way change what comes.
 */
export const releaseUrlProblem = (url: URL): string | undefined => {
  if (url.username !== "" || url.password !== "") return "Expected a URL without a user name or password"
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))) return undefined
  return "Expected an https URL, or an http one to this machine's loopback address"
}

/**
 * Why `url`, a download's URL as a list's writer or the pin's writer reads
 * it, is not a whole URL, or none when it is: an `https` URL without a user
 * name or password, as `releaseUrlProblem` asks of one, and written exactly
 * as the URL Standard's parser writes it back. Such a URL names its scheme
 * and host itself, so it reads as itself against whatever address the list
 * is served from, and the writers, which do not have that address, read it
 * against none. Every other text, as `./a.tar.xz`, `https:/a.tar.xz` or a
 * host in capitals, is refused rather than resolved. The reason, worded to
 * follow "the URL", never quotes the URL, which may hold a credential.
 */
export const wholeUrlProblem = (url: string): string | undefined => {
  const parsed = URL.parse(url)
  if (parsed === null) return "is no absolute URL"
  if (parsed.protocol !== "https:") return "is not an https URL"
  if (parsed.username !== "" || parsed.password !== "") return "has a user name or password"
  return parsed.href === url ? undefined : "is not written as the URL Standard's parser writes it back"
}

const releaseListUrlFilter = Schema.makeFilter((value: string) => {
  if (value !== value.trim()) return "Expected a URL without surrounding whitespace"
  const url = URL.parse(value)
  return url === null ? "Expected an absolute URL" : releaseUrlProblem(url)
})

/**
 * The address of a release list: an https URL, or an http one to this
 * machine's loopback address, as for a mirror on the same machine, without
 * a user name or password.
 */
export const ReleaseListUrl = Schema.String.check(releaseListUrlFilter).pipe(Schema.brand("ReleaseListUrl"))
export type ReleaseListUrl = typeof ReleaseListUrl.Type

/**
 * A build's version, as Chromium numbers its releases: four whole numbers,
 * major first, such as `156.0.8078.80`. The contract's, so that a build
 * read here is one `GET /v1/engine` can name.
 */
export const BuildVersion = ContractBuildVersion

/** The four numbers of `version`, major first. */
const numbersOf = (version: string) => version.split(".").map(Number)

/** The major version of `version`, its first number. */
export const majorOf = (version: string): number => numbersOf(version)[0] ?? 0

/** Whether `version` is newer than `than`, comparing their numbers in order. */
export const isNewer = (version: string, than: string): boolean => {
  const [a, b] = [numbersOf(version), numbersOf(than)]
  for (let index = 0; index < a.length; index++) {
    const [x = 0, y = 0] = [a[index], b[index]]
    if (x !== y) return x > y
  }
  return false
}

/** One build of Xrio Browser. */
export const Build = Schema.Struct({
  version: BuildVersion,
  /** The nightly channel. Stable builds leave this field absent. */
  channel: Schema.optionalKey(Schema.Literal("next")),
  /** Whether the build fixes a security issue, as each weekly Chromium update does. */
  security: Schema.Boolean,
  /**
   * Its downloads, by platform as Node names it, the system and the
   * processor joined by a dash, such as `linux-x64` or `darwin-arm64`. What
   * each holds is read by what installs it, so that the check keeps working
   * whatever a download comes to hold.
   */
  downloads: Schema.Record(Schema.String, Schema.Unknown),
  /**
   * The location database its release is tested with, read where it is used
   * (`locationDatabaseOf`), as a download is: so one that does not read as
   * `LocationDatabaseDownload` stops only its own fetch, never the list or
   * the browser's install.
   */
  locationDatabase: Schema.optionalKey(Schema.Unknown)
})
export type Build = typeof Build.Type

/**
 * The release list, as its signed text holds it (`Signed`). Fields it gains
 * later are read by the Engine that knows them and left alone by one that
 * does not.
 */
export const ReleaseList = Schema.Struct({
  /**
   * When the list was written, in milliseconds since the Unix epoch, so
   * that an Engine can tell an earlier list from a later one: up to the
   * latest time a `Date` holds, so that each can be written as a date.
   */
  issuedAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
  builds: Schema.Array(Build)
})
export type ReleaseList = typeof ReleaseList.Type

/**
 * The release list as it is served: its text, the list's JSON as one
 * string, and the signatures of that string's bytes beside it. The Engine
 * checks the signatures over those bytes and then reads that same string,
 * so that what it checks is what it uses, with no form of the list to
 * rebuild.
 */
const Signed = Schema.Struct({
  list: Schema.String,
  signatures: Schema.Array(ReleaseKeys.Signature).check(
    Schema.isMaxLength(ReleaseKeys.maxSignatures, {
      message: `Expected at most ${ReleaseKeys.maxSignatures} signatures`
    })
  )
})

const decodeSigned = Schema.decodeUnknownResult(Schema.fromJsonString(Signed))
const decodeListText = Schema.decodeUnknownResult(Schema.fromJsonString(ReleaseList))

/**
 * The release list as it is served, `text` as `list` and `signatures` beside
 * it: the form `opened` reads.
 */
export const servedText = (text: string, signatures: ReadonlyArray<ReleaseKeys.Signature>): string =>
  `${JSON.stringify({ list: text, signatures })}\n`

/**
 * `served`, bytes of a served list, as text, or why they are none: UTF-8
 * that no byte breaks, since a broken sequence would be read as U+FFFD and
 * other bytes than those signed would give the text read.
 */
export const textOf = (served: Uint8Array): Result.Result<string, string> =>
  isUtf8(served) ? Result.succeed(Buffer.from(served).toString("utf8")) : Result.fail("it is not UTF-8 text")

/** The text of a served list whose signature verified, and the keys this release trusts that signed it. */
interface Signed {
  readonly text: string
  readonly signedBy: ReadonlyArray<string>
}

/**
 * The text of the list `served` holds, its checks passed, with the keys of
 * `keys` that signed it, or why it is none this release of `xrio` takes: it
 * must be signed by one of `keys` (`ReleaseKeys.signersOf`), over its bytes
 * as UTF-8, and be text that UTF-8 holds as it is, so that those bytes are
 * the text read.
 */
const signedOf = (served: string, keys: ReadonlyArray<ReleaseKeys.TrustedKey>): Result.Result<Signed, string> => {
  const signed = decodeSigned(served)
  if (Result.isFailure(signed)) return Result.fail(`it is no signed release list: ${signed.failure.message}`)
  const { list: text, signatures } = signed.success
  // A lone surrogate has no UTF-8 of its own: Node would sign and check another character in its place.
  if (!text.isWellFormed()) return Result.fail("its list is not text that UTF-8 can hold")
  return Result.match(ReleaseKeys.signersOf(Buffer.from(text, "utf8"), signatures, keys), {
    onFailure: (problem) => Result.fail(`its signature is refused: ${problem}`),
    onSuccess: (signedBy) => Result.succeed({ text, signedBy })
  })
}

/**
 * The text of the list `served` holds, its checks passed, or why it is none
 * this release of `xrio` takes (`signedOf`).
 */
export const verifiedText = (
  served: string,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey>
): Result.Result<string, string> => Result.map(signedOf(served, keys), ({ text }) => text)

/** A release list whose signature verified, as `opened` gives it. */
export interface Verified {
  /** The list. */
  readonly list: ReleaseList
  /** The list as it was served, whose signature verified, read as text (`textOf`). */
  readonly served: string
  /** The list's text, as its signatures sign it. */
  readonly text: string
  /** The identifiers of the keys this release trusts whose signatures of it verify: one at least. */
  readonly signedBy: ReadonlyArray<string>
}

/**
 * The list `served`, the bytes of a served list, holds, or why it is none
 * this release of `xrio` uses: the bytes read as UTF-8 (`textOf`), the
 * list's text taken out once its signature verifies (`signedOf`), and that
 * text decoded as a list.
 */
export const opened = (
  served: Uint8Array,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey>
): Result.Result<Verified, string> =>
  Result.flatMap(
    textOf(served),
    (text) =>
      Result.flatMap(signedOf(text, keys), ({ signedBy, text: listText }) =>
        Result.match(decodeListText(listText), {
          onFailure: (error) => Result.fail(`it is no release list: ${error.message}`),
          onSuccess: (list) => Result.succeed({ list, served: text, text: listText, signedBy })
        }))
  )

/** This machine's platform, as the list names a download's: such as `linux-x64`. */
export const thisPlatform = (): string => `${process.platform}-${process.arch}`

/** What a list's download records give for one platform (`recordsOf`). */
interface Records {
  /** The versions of its security builds with a download for the platform, in the list's order. */
  readonly versions: Array<string>
  /** Each version's download records for the platform, in the list's order (`OfVersion`). */
  readonly byVersion: Map<string, OfVersion>
}

/** One version's download records for a platform, in the list's order. */
interface OfVersion {
  /** Those of its security builds, which the update chooses among. */
  readonly security: Array<unknown>
  /**
   * Those of its security builds and its others alike, which tell which of
   * two builds of the version is the later (`ListedBuilds.inOrder`).
   */
  readonly every: Array<unknown>
}

/**
 * For each platform any stable build of `list` has a download for, by Node's
 * platform name, what its records give (`Records`), in one pass over them:
 * the one way `downloadOf` and `foundIn` find a version's download, so
 * that the warning names the update only for a download the update takes.
 */
const recordsOf = (list: ReleaseList): Map<string, Records> => {
  const all = new Map<string, Records>()
  for (const build of list.builds) {
    if (build.channel === "next") continue
    for (const platform of Object.keys(build.downloads)) {
      const records: Records = all.get(platform) ?? { versions: [], byVersion: new Map<string, OfVersion>() }
      all.set(platform, records)
      const ofVersion = records.byVersion.get(build.version) ?? { security: [], every: [] }
      records.byVersion.set(build.version, ofVersion)
      ofVersion.every.push(build.downloads[platform])
      if (!build.security) continue
      records.versions.push(build.version)
      ofVersion.security.push(build.downloads[platform])
    }
  }
  return all
}

const decodeSchemaOf = Schema.decodeUnknownOption(Schema.Struct({ personaSchema: Schema.Unknown }))

/**
 * Of `records`, one version's download records in the list's order, the one
 * the update takes: the first whose Persona schema is `personaSchema`, the
 * one the release reads, as where the list names a rebuild of the version in
 * another schema before the build it replaces; else the first.
 */
const chosenOf = (records: ReadonlyArray<unknown>, personaSchema: number | undefined): unknown =>
  records.find((record) =>
    personaSchema !== undefined
    && Option.exists(decodeSchemaOf(record), (fields) => fields.personaSchema === personaSchema)
  ) ?? records[0]

/** The newest of `versions` that `keep` keeps, if any. */
const newestOf = (versions: ReadonlyArray<string>, keep: (version: string) => boolean) =>
  versions.filter(keep).reduce<string | undefined>(
    (newest, version) => newest === undefined || isNewer(version, newest) ? version : newest,
    undefined
  )

/**
 * Why `executable`, a path a download gives inside its archive, cannot be
 * used, or none: its text must stay inside the archive's folder.
 */
export const executableProblem = (executable: string): string | undefined =>
  // A NUL ends no path the system reads: Node refuses one that holds it. Each of its parts must name a file or a
  // folder inside the archive: none may be empty, as a leading slash, two slashes or a trailing one make one, nor
  // `.` or `..`, which name a folder or lead out.
  executable.includes("\\") || executable.includes("\u0000")
    || executable.split("/").some((part) => part === "" || part === "." || part === "..")
    ? "its executable is not a path inside its archive"
    : undefined

/** A browser's executable inside a build's folder: a path whose text stays inside it (`executableProblem`). */
export const Executable = Schema.String.check(Schema.makeFilter((executable: string) => executableProblem(executable)))

/**
 * A build's identifier, as its archive's `xrio-build.json` gives it: 16
 * lowercase hexadecimal digits, a hash of what the build was made from and of
 * every other file its archive holds. So a rebuild of one version, as with a
 * corrected Persona library, has an identifier of its own, and so does each
 * platform's archive of one build. The contract's, so that a build read here
 * is one `GET /v1/engine` can name.
 */
export const BuildIdentifier = ContractBuildIdentifier

/**
 * The version of the Persona schema a build's library is written in, as its
 * archive's `xrio-build.json` gives it: the `schemaVersion` of every device
 * in it. A release reads one, its own library's.
 */
export const PersonaSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))

/**
 * The fields of a build's `xrio-build.json` (`Files.buildFileName`), as
 * `browser/tools/pack.py` writes them, that the Engine's scripts read: the
 * build's version, its identifier, its variant, by which no DCHECK build
 * reaches a user, and the Persona schema its library is in. The list's
 * writer and the library's check each decode the fields they need from this
 * one shape. The Engine reads the identifier of the build it runs from the
 * file for itself, as its browser starts, with nothing else of it
 * (`SessionPool.buildIdentifierOf`). Two shell tools read the file for
 * themselves: `infra/release/release-files.sh` its version and the build's
 * inputs, which the packer also writes and no script here reads, and
 * `infra/ci-runner/stage-browser.sh` its identifier.
 */
export const BuildFile = Schema.Struct({
  version: BuildVersion,
  build: BuildIdentifier,
  variant: Schema.String,
  personaSchema: PersonaSchema
})

/** A downloaded file's SHA-256, an archive's or the location database's: 64 lowercase hexadecimal digits. */
export const Sha256 = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/u, { message: "Expected a SHA-256 of 64 lowercase hexadecimal digits" })
)

/**
 * One build's download for one platform, as this release of `xrio` reads
 * it to install the build: a build whose download does not read so is still
 * told of, and not installed.
 */
export const Download = Schema.Struct({
  /** Where the archive is: a URL, read against the list's own when it is relative. */
  url: Schema.String,
  /** The archive's SHA-256, which the download must match before anything of it is used. */
  sha256: Sha256,
  /** The archive's length in bytes, past which a download is stopped. */
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  /** The browser's executable inside the archive, a path relative to its top. */
  executable: Executable,
  /** The identifier of the build the archive holds, the archive's own (`BuildIdentifier`). */
  build: BuildIdentifier,
  /**
   * The Persona schema of the library the archive holds (`PersonaSchema`), so
   * that a release that reads another is told so from the list, before
   * anything is downloaded.
   */
  personaSchema: PersonaSchema
})
export type Download = typeof Download.Type

/**
 * The location database a build's release was tested with, as a build of
 * the list gives it under `locationDatabase`: DB-IP Lite City, the file DB-IP
 * publishes, a MaxMind DB file compressed with gzip, unchanged, so that it
 * can be checked against DB-IP's own. It goes beside the build as a file of
 * its own, not inside the browser's archive or the `xrio` package, so that a
 * release refreshes it without changing either.
 */
export const LocationDatabaseDownload = Schema.Struct({
  /** Where the file is: a URL, read against the list's own when it is relative. */
  url: Schema.String,
  /** The file's SHA-256, which the download must match before anything of it is used. */
  sha256: Sha256,
  /** The file's length in bytes, past which a download is stopped. */
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  /**
   * When the database was built, in whole seconds since 1970 UTC, as its own
   * metadata gives it (`build_epoch`): so a database on disk is told older
   * than this one by reading that file alone.
   */
  buildEpoch: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
})
export type LocationDatabaseDownload = typeof LocationDatabaseDownload.Type

/** A build's download as `xrio browser install` and `xrio browser update` use it: what the list gives, and its URL. */
export interface Usable {
  readonly download: Download
  readonly url: URL
}

/** A build's location database as `xrio browser update` fetches it: what the list gives, and its URL. */
export interface UsableDatabase {
  readonly database: LocationDatabaseDownload
  readonly url: URL
}

/**
 * The download for `platform` of a stable security build of `version` in `list`,
 * the list at `listUrl`, as `xrio browser update` can use it, or why it
 * cannot: from the first such build that has one in `personaSchema`, the
 * Persona schema the release reads, else from the first that has one, so
 * that a version listed once for each platform is found for each (`chosenOf`);
 * read as `Download`; and its URL, read against the list's, held to the rule
 * for a download's first request (`hopProblem`), as `openDownload` holds it.
 */
export const downloadOf = (
  list: ReleaseList,
  listUrl: URL,
  version: string,
  platform: string,
  personaSchema: number | undefined
): Result.Result<Usable, string> => {
  const records = recordsOf(list).get(platform)?.byVersion.get(version)?.security ?? []
  if (records.length === 0) return Result.fail(`the list gives no download of it for ${platform}`)
  return usableOf(chosenOf(records, personaSchema), listUrl, platform)
}

const decodeIdentified = Schema.decodeUnknownOption(Schema.Struct({ build: BuildIdentifier }))

/**
 * `list` without its downloads for `platform` that hold a build `builds`
 * names by its identifier (`BuildIdentifier`), each build's other platforms'
 * kept: so that `xrio browser update`, having passed over a build, goes on to
 * every other, the next record of the same version among them, as where a
 * rebuild of that version is listed before the build it replaces.
 */
export const withoutBuilds = (list: ReleaseList, platform: string, builds: ReadonlySet<string>): ReleaseList => ({
  ...list,
  builds: list.builds.map((build) => {
    if (!Object.hasOwn(build.downloads, platform)) return build
    const identified = decodeIdentified(build.downloads[platform])
    if (Option.isNone(identified) || !builds.has(identified.value.build)) return build
    const { [platform]: _passedOver, ...downloads } = build.downloads
    return { ...build, downloads }
  })
})

/**
 * What `judge` makes of the first build of `version` and `channel` in `list` whose
 * download for `platform` holds the build identified as `build`, and that it
 * takes, or why none: the reason of the first it refused, where no later one
 * is taken, or else `none`. So a rebuild of the version, and a record of that
 * identifier that cannot be used, are passed over alike.
 */
const firstOfBuild = <A>(
  list: ReleaseList,
  version: string,
  build: string,
  platform: string,
  judge: (listed: Build, record: unknown) => Result.Result<A, string>,
  none: string,
  channel: Build["channel"]
): Result.Result<A, string> => {
  let refused: Result.Result<A, string> | undefined
  for (const listed of list.builds) {
    if (listed.channel !== channel || listed.version !== version || !Object.hasOwn(listed.downloads, platform)) continue
    const record = listed.downloads[platform]
    const identified = decodeIdentified(record)
    if (Option.isNone(identified) || identified.value.build !== build) continue
    const judged = judge(listed, record)
    if (Result.isSuccess(judged)) return judged
    refused ??= judged
  }
  return refused ?? Result.fail(none)
}

/**
 * The download for `platform` of the build of `version` and `channel` (stable by default) whose identifier is
 * `build` in `list`, the list at `listUrl`, as `xrio browser install` can
 * use it, or why it cannot: the first such download that can be used, as
 * `usableOf` judges each for the install and the update alike, of a
 * security build or not, past any rebuild of the version and past a record
 * of that identifier that cannot be used, whose reason is given where no
 * later one can (`firstOfBuild`).
 */
export const downloadOfBuild = (
  list: ReleaseList,
  listUrl: URL,
  version: string,
  build: string,
  platform: string,
  channel?: Build["channel"]
): Result.Result<Usable, string> =>
  firstOfBuild(
    list,
    version,
    build,
    platform,
    (_, record) => usableOf(record, listUrl, platform),
    `the release list gives no download of its build ${build} for ${platform}`,
    channel
  )

/**
 * The location database of the build of `version` and `channel` (stable by default) whose download for
 * `platform` holds the build identified as `build`, in `list`, the list at
 * `listUrl`, as `xrio browser update` can fetch it, or why it cannot: found
 * as `downloadOfBuild` finds the build (`firstOfBuild`), read as
 * `LocationDatabaseDownload`, and its URL held to the rule a download's is
 * (`urlOf`). A build its release gives no database is told as such.
 */
export const locationDatabaseOf = (
  list: ReleaseList,
  listUrl: URL,
  version: string,
  build: string,
  platform: string,
  channel?: Build["channel"]
): Result.Result<UsableDatabase, string> =>
  firstOfBuild(
    list,
    version,
    build,
    platform,
    (listed) => {
      if (listed.locationDatabase === undefined) {
        return Result.fail(
          "the release list gives its build no location database"
        )
      }
      const decoded = Schema.decodeUnknownResult(LocationDatabaseDownload)(listed.locationDatabase)
      if (Result.isFailure(decoded)) {
        return Result.fail(`its location database cannot be read: ${decoded.failure.message}`)
      }
      return Result.map(urlOf(decoded.success.url, listUrl, "its location database"), (url) => ({
        database: decoded.success,
        url
      }))
    },
    `the release list gives no download of its build ${build} for ${platform}`,
    channel
  )

/**
 * `url`, the URL of `what`, read against `listUrl`'s when it is relative and
 * held to the rule for a download's first request (`hopProblem`), as
 * `openDownload` holds it, or why it cannot be used.
 */
const urlOf = (url: string, listUrl: URL, what: string): Result.Result<URL, string> => {
  const parsed = URL.parse(url, listUrl.href)
  if (parsed === null) return Result.fail(`${what}'s URL is no URL`)
  const problem = hopProblem(parsed, listUrl)
  return problem === undefined ? Result.succeed(parsed) : Result.fail(`${what}'s URL cannot be used: ${problem}`)
}

/**
 * `record`, a build's download for `platform` in the list at `listUrl`, as
 * the update can use it, or why not: the one judgement of a download, which
 * the update, the warning (`foundIn`) and `xrio browser install`
 * (`downloadOfBuild`) all go by.
 */
const usableOf = (record: unknown, listUrl: URL, platform: string): Result.Result<Usable, string> => {
  const decoded = Schema.decodeUnknownResult(Download)(record)
  if (Result.isFailure(decoded)) {
    return Result.fail(`its download for ${platform} cannot be read: ${decoded.failure.message}`)
  }
  return Result.map(urlOf(decoded.success.url, listUrl, "its download"), (url) => ({ download: decoded.success, url }))
}

/**
 * The stable security builds a list names for a platform, as an Engine of this
 * release judges them (`foundIn`): their versions; of those the versions
 * whose download `xrio browser update` can install, as `downloadOf` judges
 * it; for each of those, the Persona schema its archive's library is in; and
 * for each version, the builds its records hold (`ListedBuilds`).
 */
export interface Found {
  readonly versions: ReadonlyArray<string>
  readonly installable: ReadonlyArray<string>
  readonly personaSchemas: ReadonlyMap<string, number>
  readonly builds: ReadonlyMap<string, ListedBuilds>
}

/**
 * The stable builds a list's records of one version hold for a platform, by their
 * identifiers (`BuildIdentifier`): the one the update takes (`chosenOf`) of
 * its security builds, where its record gives one, and every one its
 * records give, of a security build or not, in the list's order, newest
 * first, as the list's writer puts a rebuild of a version before the build
 * it replaces. So a security rebuild listed before a build that fixed no
 * security issue is told as the later of the two.
 */
export interface ListedBuilds {
  readonly chosen: string | undefined
  /**
   * The newest security build of the version, its first record, whatever its
   * Persona schema: its identifier and its library's schema, where its record
   * gives them, so that a rebuild in a schema this release does not read is
   * told of as needing its release (`nextBuild`).
   */
  readonly newest: { readonly build: string | undefined; readonly personaSchema: number | undefined }
  readonly inOrder: ReadonlyArray<string>
}

/**
 * A build as the release check and `xrio browser update` compare it with the
 * list: its version, and its identifier (`BuildIdentifier`) where that is
 * known, as from the `xrio-build.json` of a build unpacked from its archive,
 * or the default file of one `xrio` installed. Chrome, a build run from its
 * output directory and a build installed before its identifier was recorded
 * have none, and are compared by their version alone.
 */
export interface KnownBuild {
  readonly version: string
  readonly build: string | undefined
}

/**
 * What stable builds `list`, the list at `listUrl`, names for `platform`, as
 * `Found`, for a release that reads `personaSchema`.
 * Each version's download is found as `downloadOf` finds it (`chosenOf`) and
 * judged once by the same rule (`usableOf`), so that the work is linear in
 * the list's download records, as a list of many builds and platforms within
 * its bound needs.
 */
export const foundIn = (
  list: ReleaseList,
  listUrl: URL,
  platform: string,
  personaSchema: number | undefined
): Found => {
  const records = recordsOf(list).get(platform)
  if (records === undefined) return { versions: [], installable: [], personaSchemas: new Map(), builds: new Map() }
  const { byVersion, versions } = records
  const personaSchemas = new Map<string, number>()
  const builds = new Map<string, ListedBuilds>()
  for (const [version, { every, security }] of byVersion) {
    // A version of no security build is none the update or the check names.
    if (security.length === 0) continue
    const chosen = chosenOf(security, personaSchema)
    const usable = usableOf(chosen, listUrl, platform)
    if (Result.isSuccess(usable)) personaSchemas.set(version, usable.success.download.personaSchema)
    const [newest] = security
    builds.set(version, {
      chosen: identifierOf(chosen),
      newest: { build: identifierOf(newest), personaSchema: personaSchemaOf(newest) },
      inOrder: every.flatMap((record) => identifierOf(record) ?? [])
    })
  }
  return {
    versions,
    installable: versions.filter((version) => personaSchemas.has(version)),
    personaSchemas,
    builds
  }
}

/** The identifier of the build a download record holds, where it gives one that reads as one. */
const identifierOf = (record: unknown): string | undefined =>
  Option.getOrUndefined(Option.map(decodeIdentified(record), ({ build }) => build))

const decodePersonaSchema = Schema.decodeUnknownOption(Schema.Struct({ personaSchema: PersonaSchema }))

/** The Persona schema of the library a download record's archive holds, where it gives one that reads as one. */
const personaSchemaOf = (record: unknown): number | undefined =>
  Option.getOrUndefined(Option.map(decodePersonaSchema(record), ({ personaSchema }) => personaSchema))

/**
 * Whether the build of `version` that the update takes from `found`
 * (`ListedBuilds.chosen`) is a rebuild that replaces `running`, a build of
 * that version: its identifier is another, and `running`'s is listed after
 * it, as the list puts a rebuild before the build it replaces. A running
 * build whose identifier is unknown, or that the list does not name, as one
 * packed by hand, is replaced by none of its version, since the list does
 * not say which of the two came later.
 */
const rebuildReplaces = (found: Found, version: string, running: KnownBuild): boolean => {
  const listed = found.builds.get(version)
  return version === running.version && listed !== undefined
    && listedBefore(listed.inOrder, listed.chosen, running.build)
}

/**
 * Whether `inOrder`, the identifiers of one version's builds in the list's
 * order (`ListedBuilds.inOrder`), names both `later` and `earlier`, `later`
 * first: the list's writer puts a rebuild first, so `later` was made after.
 * Neither unknown nor unlisted comes before or after anything.
 */
export const listedBefore = (
  inOrder: ReadonlyArray<string>,
  later: string | undefined,
  earlier: string | undefined
): boolean => {
  if (later === undefined || earlier === undefined) return false
  const [first, second] = [inOrder.indexOf(later), inOrder.indexOf(earlier)]
  return first !== -1 && second !== -1 && first < second
}

/**
 * Whether the build of `version` that the update takes from `found` is newer
 * than `running`: of a newer version, or a rebuild of its version that
 * replaces it (`rebuildReplaces`).
 */
export const isNewerBuild = (found: Found, version: string, running: KnownBuild): boolean =>
  isNewer(version, running.version) || rebuildReplaces(found, version, running)

/**
 * Which builds of Xrio Browser this release of `xrio` runs
 * (`SessionPool.runnableBuilds`): any of the major version of the version it
 * is made for, its own Persona library's, if that can be told, whose library
 * is in the Persona schema it reads, its own library's.
 */
export interface Runnable {
  /** The version of Xrio Browser this release is made for, its Persona library's: none when that cannot be told. */
  readonly madeFor: string | undefined
  /** The Persona schema this release reads, its own library's: none when that cannot be told. */
  readonly personaSchema: number | undefined
}

/**
 * Whether this release, as `runnable` says, runs a build of `version` by its
 * version alone: none when what it is made for is unknown. Whether it reads
 * the build's library is `runsBuild`'s, from the list.
 */
export const runs = (runnable: Runnable, version: string): boolean =>
  runnable.madeFor !== undefined && majorOf(version) === majorOf(runnable.madeFor)

/**
 * Whether this release, as `runnable` says, runs the build of `version` that
 * `found` names: one it runs by its version (`runs`), whose library, where
 * the list's download says its schema, is in the one this release reads. A
 * download that cannot be read says none, and its build is judged by its
 * version, as one the update cannot install.
 */
export const runsBuild = (runnable: Runnable, found: Found, version: string): boolean => {
  const schema = found.personaSchemas.get(version)
  return runs(runnable, version) && (schema === undefined || schema === runnable.personaSchema)
}

/**
 * Whether `installed`, a build there already, stands for `chosen`, the build
 * chosen: as new, and one this release runs. Of one version, it does unless
 * `inOrder`, the identifiers the list gives that version's builds in its
 * order (`ListedBuilds.inOrder`), puts `chosen` before it (`listedBefore`),
 * as a rebuild of the build installed: so a rebuild is installed in place of
 * the build it replaces, and a later rebuild another install made the
 * default meanwhile is kept in place of an earlier one. Where the build
 * installed stands for the chosen one, `xrio browser update` downloads
 * nothing, and an install keeps it where another made it current meanwhile;
 * a build this release does not run is installed over, whatever its version.
 */
export const standsFor = (
  runnable: Runnable,
  installed: KnownBuild,
  chosen: KnownBuild,
  inOrder: ReadonlyArray<string>
): boolean =>
  !isNewer(chosen.version, installed.version)
  && runs(runnable, installed.version)
  && !(chosen.version === installed.version && listedBefore(inOrder, chosen.build, installed.build))

/**
 * The builds this release runs, as `runnable` says, as a name: its major
 * version; none when what it is made for cannot be told. Releases of one
 * name run the same builds by their version, so that they may share a
 * default build where releases of other names may not; whether one of them
 * reads the library of the build another made the default is its own to
 * judge (`BrowserBuilds.current`).
 */
export const runsName = (runnable: Runnable): string | undefined =>
  runnable.madeFor === undefined ? undefined : String(majorOf(runnable.madeFor))

/**
 * What a browser is to be told of a list's builds (`nextBuild`): a build
 * that replaces it, newer or, for a browser this release does not run, of
 * any version, and whether `xrio browser update` can install it; or one
 * this release does not run, and why: it is of a later major version than
 * this release is made for, so the release made for it is newer, or of an
 * earlier one, so that release is earlier; its library is in a later
 * Persona schema than this release reads, or an earlier one, with the same
 * meaning; or this release is made for no version that can be told.
 */
export type Next =
  | {
    readonly _tag: "Replaces"
    /** The build's version. */
    readonly version: string
    /** The build's identifier, as the record the update takes gives it (`ListedBuilds.chosen`), where it does. */
    readonly build: string | undefined
    /** Whether `xrio browser update` can install its download (`Found.installable`). */
    readonly installable: boolean
  }
  | {
    /** A rebuild of the browser's own version, which the list puts before the build it runs (`isNewerBuild`). */
    readonly _tag: "Rebuild"
    /** The version of both builds. */
    readonly version: string
    /** The rebuild's identifier, as the record the update takes gives it (`ListedBuilds.chosen`). */
    readonly build: string
    /** The identifier of the build the browser runs, which the rebuild replaces. */
    readonly replaces: string
    /** Whether `xrio browser update` can install its download (`Found.installable`). */
    readonly installable: boolean
  }
  | {
    readonly _tag: "NeedsRelease"
    /** The build's version. */
    readonly version: string
    /** This release is made for no version that can be told, so it runs no build. */
    readonly reason: "Unknown"
  }
  | {
    readonly _tag: "NeedsRelease"
    /** The build's version. */
    readonly version: string
    /** Why this release does not run it: of a later or an earlier major version. */
    readonly reason: "LaterMajor" | "EarlierMajor"
    /** The version this release is made for, which the build is measured against. */
    readonly madeFor: string
  }
  | {
    readonly _tag: "NeedsRelease"
    /** The build's version. */
    readonly version: string
    /** Why this release does not run it: its library is in a later or an earlier Persona schema than it reads. */
    readonly reason: "LaterSchema" | "EarlierSchema"
    /** The Persona schema of the build's library. */
    readonly personaSchema: number
    /** The Persona schema this release reads. */
    readonly reads: number
    /**
     * Where the build is a rebuild of the browser's own version, which the
     * list puts before the build it runs, the rebuild's identifier and the
     * running build's, which it replaces; none for a build of another version.
     */
    readonly rebuild: { readonly build: string; readonly replaces: string } | undefined
  }

/**
 * Whether the release of `xrio` that `next`, a build this release does not
 * run, needs is newer than this one, as for a later major version or Persona
 * schema, or earlier: none where this release is made for no version that
 * can be told.
 */
export const releaseNeeded = (
  next: Extract<Next, { readonly _tag: "NeedsRelease" }>
): "newer" | "earlier" | undefined =>
  next.reason === "Unknown"
    ? undefined
    : next.reason === "LaterMajor" || next.reason === "LaterSchema"
    ? "newer"
    : "earlier"

/**
 * Why this release does not run the build of `version` that `found` names
 * (`runsBuild`), as `nextBuild` tells it: of a later or an earlier major
 * version than this release is made for; of its major version, with a
 * library in a later or an earlier Persona schema than it reads; or made for
 * no version that can be told.
 */
export const needsRelease = (
  version: string,
  runnable: Runnable,
  found: Found
): Extract<Next, { readonly _tag: "NeedsRelease" }> => {
  const { madeFor, personaSchema: reads } = runnable
  if (madeFor === undefined) return { _tag: "NeedsRelease", version, reason: "Unknown" }
  const personaSchema = found.personaSchemas.get(version)
  if (majorOf(version) === majorOf(madeFor) && personaSchema !== undefined && reads !== undefined) {
    const reason = personaSchema > reads ? "LaterSchema" : "EarlierSchema"
    return { _tag: "NeedsRelease", version, reason, personaSchema, reads, rebuild: undefined }
  }
  const reason = majorOf(version) > majorOf(madeFor) ? "LaterMajor" : "EarlierMajor"
  return { _tag: "NeedsRelease", version, reason, madeFor }
}

/** The newest of `found`'s security builds newer than `running`, whether this release runs it or not, or none. */
export const newestNewer = (found: Found, running: string): string | undefined =>
  newestOf(found.versions, (version) => isNewer(version, running))

/**
 * What a browser, the build `running`, is to be told of `found`, its security
 * builds, where this release runs the builds `runnable` says (`runsBuild`):
 * the newest build it runs that is newer than the browser (`isNewerBuild`),
 * which replaces it, and whether the update can install it, a rebuild of the
 * browser's own version told as a `Rebuild`, with both identifiers. A
 * browser this release does not run is replaced by the newest build it runs
 * of any version, an earlier one among them, since its patches are made for
 * another major version; so is none, where no build is installed for this
 * release. Otherwise the newest newer build of all, or, with no browser to
 * compare with, the newest of all, which needs the release of `xrio` made
 * for it, with why (`needsRelease`), or else a rebuild of the browser's own
 * version that needs it (`rebuildNeedsRelease`); or none. The release
 * check's warning and `xrio browser update` both go by it, each with its own
 * inputs: its browser, its read of the list and the builds its release runs.
 * So the two apply one rule, and may choose differently where those inputs
 * differ.
 */
export const nextBuild = (
  found: Found,
  running: KnownBuild | undefined,
  runnable: Runnable
): Next | undefined => {
  // Any build it runs replaces none, or a browser it does not run; otherwise a newer one alone.
  const replaces = newestOf(
    found.versions,
    (version) =>
      runsBuild(runnable, found, version)
      && (running === undefined || !runs(runnable, running.version) || isNewerBuild(found, version, running))
  )
  if (replaces !== undefined) {
    const build = found.builds.get(replaces)?.chosen
    const installable = found.installable.includes(replaces)
    // Of the browser's own version only as a rebuild of it (`isNewerBuild`), which gives both identifiers.
    return running?.version === replaces && running.build !== undefined && build !== undefined
      ? { _tag: "Rebuild", version: replaces, build, replaces: running.build, installable }
      : { _tag: "Replaces", version: replaces, build, installable }
  }
  const needs = running === undefined ? newestOf(found.versions, () => true) : newestNewer(found, running.version)
  if (needs !== undefined) return needsRelease(needs, runnable, found)
  return running === undefined ? undefined : rebuildNeedsRelease(found, running, runnable)
}

/**
 * The newest security build of the version `running` is of, where it is a
 * rebuild of it in a Persona schema this release, as `runnable` says, does
 * not read, which the list puts before `running`: told as needing the
 * release of `xrio` that reads its schema, with both identifiers. None
 * otherwise, as for a browser this release does not run, whose own version
 * nothing replaces.
 */
const rebuildNeedsRelease = (
  found: Found,
  running: KnownBuild,
  runnable: Runnable
): Extract<Next, { readonly _tag: "NeedsRelease" }> | undefined => {
  const listed = found.builds.get(running.version)
  const { build, personaSchema } = listed?.newest ?? {}
  const reads = runnable.personaSchema
  if (
    listed === undefined || !runs(runnable, running.version) || build === undefined || running.build === undefined
    || personaSchema === undefined || reads === undefined || personaSchema === reads
    || !listedBefore(listed.inOrder, build, running.build)
  ) return undefined
  return {
    _tag: "NeedsRelease",
    version: running.version,
    reason: personaSchema > reads ? "LaterSchema" : "EarlierSchema",
    personaSchema,
    reads,
    rebuild: { build, replaces: running.build }
  }
}

/**
 * A release list cannot be read: it cannot be reached, answered other than
 * 200, or sent something that is no release list. The reason never quotes
 * the URL's path or query; Node's own messages, which it passes on, can
 * name its host and port, as `connect ECONNREFUSED 127.0.0.1:8080` does.
 */
export class ReleaseUnavailable extends Schema.TaggedError<ReleaseUnavailable>()("ReleaseUnavailable", {
  reason: Schema.String
}) {}

const unavailable = (reason: string) => new ReleaseUnavailable({ reason })

/**
 * The headers every request sends, and no others: the host, which HTTP
 * needs, and that the connection closes after its one request. So the
 * request says nothing of the machine, the user or the Engine: no user
 * agent, version, cookie, language or identifier.
 */
export const sentHeaders = ["Host", "Connection"] as const

/**
 * One GET of `url`, its response once its headers have come, open until the
 * scope closes. Waiting for them can be interrupted, which destroys the
 * request, as at a timeout or as the Engine closes.
 */
const get = (url: URL): Effect.Effect<IncomingMessage, ReleaseUnavailable, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<{ readonly outbound: ClientRequest; readonly response: IncomingMessage }, ReleaseUnavailable>(
      (resume) => {
        const headers: Record<(typeof sentHeaders)[number], string> = { Host: url.host, Connection: "close" }
        // Without an agent, so that no connection is kept or shared, and
        // with no host of Node's own, so that it sends just these.
        const outbound = (url.protocol === "https:" ? httpsRequest : httpRequest)(
          url,
          { agent: false, headers, setHost: false },
          (response) => resume(Effect.succeed({ outbound, response }))
        )
        outbound.on("error", (error) => resume(Effect.fail(unavailable(error.message))))
        outbound.end()
        return Effect.sync(() => outbound.destroy())
      }
    ),
    ({ outbound }) => Effect.sync(() => outbound.destroy()),
    { interruptible: true }
  ).pipe(Effect.map(({ response }) => response))

/**
 * Why a download may not go to `next` from `previous`, the URL that named
 * it, or none: `next` is held to `releaseUrlProblem`, which lets plain http
 * reach this machine alone, and where `next` is plain http, it must have
 * `previous`'s host as the URL Standard writes it, which shows the port only
 * where that is not its scheme's default, so `https://127.0.0.1/` may still
 * lead to `http://127.0.0.1/`. So no URL of another host leads straight to
 * plain http here, though an https URL on this machine, which any URL may
 * lead to, may lead on to plain http at its own host.
 */
const hopProblem = (next: URL, previous: URL): string | undefined =>
  releaseUrlProblem(next) ??
    (next.protocol === "http:" && next.host !== previous.host
      ? "Expected no URL of another host to lead to plain http on this machine"
      : undefined)

/** How many redirects a download follows, as a release host's download takes one or two. */
const maxRedirects = 5

/**
 * Asks for a download at `url`, a build's archive or its location database,
 * which the list at `from` named, following up to `maxRedirects` redirects:
 * the response of 200 it ends at, open until the scope closes. Each hop, the
 * first among them, is held to `hopProblem` against the URL before it. Each
 * redirect's request is closed before the next is sent. The wait for each
 * answer is bounded by `maxWait`. What the download holds is the caller's to
 * verify, against the list's SHA-256 for an archive or a database, or
 * against the trusted keys for the explicit nightly list.
 */
export const openDownload = Effect.fn("ReleaseList.openDownload")(function*(
  url: URL,
  from: URL,
  maxWait: Duration.Input
) {
  const first = hopProblem(url, from)
  if (first !== undefined) return yield* unavailable(`its URL cannot be used: ${first}`)
  const outer = yield* Scope.Scope
  let target = url
  for (let redirects = 0;; redirects++) {
    // Within the caller's scope from the start, so that nothing of a hop outlives it.
    const scope = yield* Scope.fork(outer)
    const response = yield* get(target).pipe(
      Effect.timeoutOrElse({ duration: maxWait, orElse: () => Effect.fail(unavailable("it did not answer in time")) }),
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void))
    )
    const status = response.statusCode ?? 0
    if (status === 200) return response
    yield* Scope.close(scope, Exit.void)
    const location = response.headers.location
    if (![301, 302, 303, 307, 308].includes(status) || location === undefined) {
      return yield* unavailable(`it answered ${status}`)
    }
    if (redirects === maxRedirects) return yield* unavailable(`it redirected more than ${maxRedirects} times`)
    const next = URL.parse(location, target.href)
    if (next === null) return yield* unavailable("it redirected to no URL")
    const problem = hopProblem(next, target)
    if (problem !== undefined) return yield* unavailable(`it redirected to a URL that cannot be used: ${problem}`)
    target = next
  }
})

/**
 * The longest release list read, in bytes: a list of every build for years,
 * with its downloads, takes a few hundred kilobytes, and a longer answer is
 * not one.
 */
export const maxListBytes = 1024 * 1024

/** As many signatures as a list may carry, each as long as one is. */
const fullySigned: ReadonlyArray<ReleaseKeys.Signature> = Array.from(
  { length: ReleaseKeys.maxSignatures },
  () => ({ key: "0".repeat(16), signature: `${"A".repeat(86)}==` })
)

/**
 * How many bytes the list whose text is `text` takes as it is served
 * (`servedText`) with as many signatures as a list may carry: the length a
 * writer holds to `maxListBytes` before the list is signed, so that no
 * signing of it makes it longer than the Engine reads.
 */
export const fullySignedLength = (text: string): number => Buffer.byteLength(servedText(text, fullySigned))

/** How long the list may take to answer by default, and again to send its answer. */
export const defaultMaxWait: Duration.Input = "30 seconds"

/** The whole body of `response`, failing past `maxBytes`. */
const bodyOf = (response: IncomingMessage, maxBytes: number) =>
  Effect.callback<Buffer, ReleaseUnavailable>((resume) => {
    const chunks: Array<Buffer> = []
    let length = 0
    response.on("data", (chunk: Buffer) => {
      length += chunk.length
      if (length > maxBytes) {
        response.destroy()
        resume(Effect.fail(unavailable(`its answer is longer than ${maxBytes} bytes`)))
        return
      }
      chunks.push(chunk)
    })
    response.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))))
    response.on("error", (error) => resume(Effect.fail(unavailable(error.message))))
    return Effect.sync(() => response.destroy())
  })

/** Read the same bounded, signed bytes for every list delivery path. */
const verifyResponse = Effect.fn("ReleaseList.verifyResponse")(function*(
  response: IncomingMessage,
  maxWait: Duration.Input
) {
  const body = yield* bodyOf(response, maxListBytes).pipe(
    Effect.timeoutOrElse({
      duration: maxWait,
      orElse: () => Effect.fail(unavailable("its answer did not end in time"))
    })
  )
  // The schema's own message names the field and never the list's URL.
  const signed = opened(body, yield* ReleaseKeys.Trusted)
  return Result.isSuccess(signed) ? signed.success : yield* unavailable(signed.failure)
})

/**
 * Reads the release list at `url`, within `maxWait`, the default if not
 * given, for its answer to begin and again for it to end. It is read where
 * it is named: a redirect is refused, so that the server cannot have the
 * request carry back anything of its own, such as an identifier in a path.
 * A list not signed by a key this release trusts (`ReleaseKeys.Trusted`) is
 * none (`opened`). Whether it is earlier than a list read before is the
 * caller's to judge (`VerifiedLists.refusalOf`). Only the explicit nightly
 * installer uses `readNightly`, because the signed prerelease asset is
 * served through a redirect.
 */
export const read = Effect.fn("ReleaseList.read")(
  function*(url: ReleaseListUrl, maxWait: Duration.Input = defaultMaxWait) {
    const response = yield* get(new URL(url)).pipe(
      Effect.timeoutOrElse({ duration: maxWait, orElse: () => Effect.fail(unavailable("it did not answer in time")) })
    )
    const status = response.statusCode ?? 0
    if (status !== 200) {
      return yield* unavailable(
        status >= 300 && status < 400
          ? `it answered ${status}, a redirect, which a release list may not answer: name the URL it is at`
          : `it answered ${status}`
      )
    }
    return yield* verifyResponse(response, maxWait)
  },
  Effect.scoped
)

/** Read a signed list for explicit nightly installation, including one served as a prerelease asset. */
export const readNightly = Effect.fn("ReleaseList.readNightly")(
  function*(url: ReleaseListUrl, maxWait: Duration.Input = defaultMaxWait) {
    const address = new URL(url)
    const response = yield* openDownload(address, address, maxWait).pipe(
      Effect.timeoutOrElse({ duration: maxWait, orElse: () => Effect.fail(unavailable("it did not answer in time")) })
    )
    const signed = yield* verifyResponse(response, maxWait)
    if (signed.list.builds.some(({ channel }) => channel !== "next")) {
      return yield* unavailable("the release list for a nightly install must contain only next builds")
    }
    return signed
  },
  Effect.scoped
)
