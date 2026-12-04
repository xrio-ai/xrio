// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release list's writer: adds one build of Xrio Browser, from its
 * archives, one per platform, as the packing tool makes them, to the list of
 * the builds before it, as the Engine reads a list (`ReleaseList`).
 */
import { Clock, Effect, FileSystem, Option, PlatformError, Result, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Reader, type Response } from "mmdb-lib"
import { createHash } from "node:crypto"
import { basename } from "node:path"
import { gunzip } from "node:zlib"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"

/** A release list cannot be written, and why. */
export class ReleaseListProblem extends Schema.TaggedError<ReleaseListProblem>()("ReleaseListProblem", {
  message: Schema.String
}) {}

const problem = (message: string) => new ReleaseListProblem({ message })

/**
 * The platforms an archive is made for, as Node names them, each with the
 * browser's executable inside its archive and the ELF machine that
 * executable is built for: Chrome's own on Linux. A platform with no archive
 * yet has none, and its archive is refused rather than listed with a guess.
 */
const platforms: Readonly<Record<string, { readonly executable: string; readonly machine: number }>> = {
  // EM_X86_64 and EM_AARCH64.
  "linux-x64": { executable: "chrome", machine: 62 },
  "linux-arm64": { executable: "chrome", machine: 183 }
}

/** What an archive for `platform` holds (`platforms`), or none for a platform without archives. */
const layoutOf = (platform: string) => Object.hasOwn(platforms, platform) ? platforms[platform] : undefined

/** Why no archive for `platform` can be listed. */
const noArchives = (platform: string) =>
  `No archive of Xrio Browser is made for ${platform}: expected one of ${Object.keys(platforms).join(", ")}`

/** The file at the top of each archive that names its build: its version and identifier, among others. */
const buildFileName = "xrio-build.json"

/** What an archive's `xrio-build.json` gives that the list takes. */
const BuildFile = Schema.Struct({ version: ReleaseList.BuildVersion, build: ReleaseList.BuildIdentifier })

const decodeBuildFile = Schema.decodeUnknownEffect(Schema.fromJsonString(BuildFile))

/** One archive to list: the platform it is for, as Node names it, such as `linux-x64`, and its file. */
export interface Archive {
  readonly platform: string
  readonly path: string
}

/**
 * `argument`, an archive as the command line names it, `<platform>=<file>`,
 * or why it cannot be one: a platform an archive is made for (`platforms`),
 * and a file's path, which may hold `=` itself.
 */
export const archiveOf = (argument: string): Result.Result<Archive, string> => {
  const at = argument.indexOf("=")
  const [platform, path] = [argument.slice(0, at), argument.slice(at + 1)]
  if (at === -1 || path === "") return Result.fail(`Expected <platform>=<archive>, such as linux-x64=browser.tar.xz`)
  return layoutOf(platform) === undefined ? Result.fail(noArchives(platform)) : Result.succeed({ platform, path })
}

/**
 * Why `url` cannot be the folder a list's archives are downloaded from, or
 * none: a URL `ReleaseList` takes for a download (`releaseUrlProblem`), of a
 * folder, so that each archive's name read against it names the archive,
 * with no query or fragment to be dropped by that. The reason never quotes
 * the URL, which may hold a credential.
 */
const downloadsAtProblem = (value: string): string | undefined => {
  const url = URL.parse(value)
  if (url === null) return "Expected an absolute URL"
  return ReleaseList.releaseUrlProblem(url)
    ?? (url.pathname.endsWith("/") && url.search === "" && url.hash === ""
      ? undefined
      : "Expected the URL of a folder, ending in /, with no query or fragment")
}

/** One archive as the list gives it: the platform it is for, its build's version and its download. */
interface ArchiveRead {
  readonly platform: string
  readonly version: string
  readonly download: ReleaseList.Download
}

/**
 * A file as the writer reads it, an archive or the location database: the
 * file it was given, by which it is named and downloaded, and the writer's
 * own copy of it, from which every field of its download is read
 * (`copyFile`).
 */
export interface CopiedFile {
  readonly path: string
  readonly copy: string
}

/**
 * Copies the file at `path` into a folder of its own, made in `folder`
 * for this copy alone and removed with it when the scope closes. Whatever
 * is done to `path` afterward, the copy's bytes stay those every field is
 * read from, so that the list never pairs one build's identifier with
 * another's SHA-256 or length. Where `path` changes during the copy, the
 * list may give a SHA-256 of no file that is served, which a download is
 * refused by before it is used.
 */
export const copyFile = Effect.fn("ReleaseListWriter.copyFile")(function*(path: string, folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const copy = yield* Effect.gen(function*() {
    // Made by `mkdtemp`, so that only this user may open it.
    const own = yield* fileSystem.makeTempDirectoryScoped({ directory: folder, prefix: ".release-list-" })
    yield* fileSystem.copyFile(path, `${own}/file`)
    return `${own}/file`
  }).pipe(Effect.mapError((error) => problem(`${path} cannot be copied into ${folder}: ${error.message}`)))
  return { path, copy } satisfies CopiedFile
})

/** All of `stream`'s bytes, joined. */
const collected = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Effect.map(Stream.runCollect(stream), (chunks) => Buffer.concat([...chunks]))

/**
 * Runs `tar` on `archive`'s copy, an xz archive given on its standard
 * input, with `args`, with `PATH` alone in its environment, so that no
 * variable of the user's, as `TAR_OPTIONS`, changes what it reads: its
 * standard output, or `refused` and what it said. With `limit`, it gives the first `limit` bytes
 * of its output, fewer where it writes fewer, as where it fails, and ends it
 * there, unread past them. Each name it is given matches that member alone,
 * not what a folder of that name holds (`--no-recursion`).
 */
const tar = Effect.fn("ReleaseListWriter.tar")(function*(
  archive: CopiedFile,
  args: ReadonlyArray<string>,
  refused: string,
  limit?: number
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fileSystem = yield* FileSystem.FileSystem
  const [stdout, stderr, exitCode] = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("tar", ["--xz", "-f", "-", "--no-recursion", ...args], {
        stdin: fileSystem.stream(archive.copy),
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        extendEnv: false
      })
    )
    // Taken without waiting for it to end, which it would not while its output goes unread: the scope ends it.
    if (limit !== undefined) {
      let taken = 0
      const head = yield* collected(handle.stdout.pipe(Stream.takeUntil((chunk) => (taken += chunk.length) >= limit)))
      return [head.subarray(0, limit), "", 0] as const
    }
    return yield* Effect.all(
      [collected(handle.stdout), handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: 3 }
    )
  })).pipe(Effect.mapError((error) => problem(`${refused}: ${error.message}`)))
  return exitCode === 0
    ? stdout
    : yield* problem(`${refused}: ${stderr.trim() || `tar exited with ${exitCode}`}`)
})

/** The ELF machine of an executable whose first bytes are `head`, or none when they are not a 64-bit ELF header. */
const elfMachine = (head: Buffer): number | undefined =>
  // Its magic, then 64-bit (2) and little-endian (1): the machine is at byte 18.
  head.length >= 20 && head.readUInt32BE(0) === 0x7f454c46 && head[4] === 2 && head[5] === 1
    ? head.readUInt16LE(18)
    : undefined

/**
 * What `archive`, an archive for `platform`, gives its download in the list:
 * its URL, its file's name in `downloadsAt`; and, all read from its copy
 * (`copyFile`), so that each is of the same bytes, its length and
 * SHA-256, its build's version and identifier, from its `xrio-build.json`,
 * and its executable, which must be one file at its place in the archive
 * that its user may run, built for the archive's platform (`platforms`).
 */
export const readCopy = Effect.fn("ReleaseListWriter.readCopy")(function*(
  archive: CopiedFile,
  platform: string,
  downloadsAt: string
) {
  const { path } = archive
  const layout = layoutOf(platform)
  if (layout === undefined) return yield* problem(noArchives(platform))
  const { executable } = layout
  const buildFile = yield* tar(archive, ["-xO", buildFileName], `${path} holds no ${buildFileName} that can be read`)
    .pipe(
      Effect.flatMap((bytes) => decodeBuildFile(bytes.toString("utf8"))),
      Effect.mapError((error) =>
        error._tag === "ReleaseListProblem"
          ? error
          : problem(`${path}'s ${buildFileName} cannot be read: ${error.message}`)
      )
    )
  // One line, as `-rwxr-xr-x 0/0 ... chrome`: a file, its user may run, listed once.
  const listed = (yield* tar(archive, ["-tv", executable], `${path} holds no ${executable}`)).toString("utf8")
    .trim().split("\n")
  if (listed.length !== 1 || !/^-..x/u.test(listed[0] ?? "")) {
    return yield* problem(`${path} holds ${executable} other than as one file its user may run`)
  }
  const machine = elfMachine(yield* tar(archive, ["-xO", executable], `${path}'s ${executable} cannot be read`, 20))
  if (machine !== layout.machine) {
    return yield* problem(`${path}'s ${executable} is not built for ${platform}`)
  }
  const { sha256, size } = yield* digestOf(archive)
  const download: ReleaseList.Download = {
    url: downloadUrl(path, downloadsAt),
    sha256,
    size,
    executable,
    build: buildFile.build
  }
  return { platform, version: buildFile.version, download } satisfies ArchiveRead
})

/** The URL a file given as `path` is downloaded from: its name in the folder `downloadsAt` names. */
const downloadUrl = (path: string, downloadsAt: string) => new URL(encodeURIComponent(basename(path)), downloadsAt).href

/** The SHA-256 and length of `file`'s copy, read in one pass. */
const digestOf = Effect.fn("ReleaseListWriter.digestOf")(function*(file: CopiedFile) {
  const fileSystem = yield* FileSystem.FileSystem
  const hash = createHash("sha256")
  let size = 0
  yield* fileSystem.stream(file.copy).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        size += chunk.length
        hash.update(chunk)
      })
    ),
    Effect.mapError((error) => problem(`${file.path} cannot be read: ${error.message}`))
  )
  return { sha256: hash.digest("hex"), size }
})

/**
 * The longest a location database may be unpacked, in bytes: DB-IP Lite City
 * of 2026-12 is 125,263,009, and a file that unpacks past 1 GiB, over eight
 * times as much, is not one.
 */
const maxDatabaseBytes = 1024 * 1024 * 1024

/**
 * The database type DB-IP Lite City's metadata states. A release ships DB-IP's
 * database alone, whose license lets it be passed on with its credit; any
 * other, as MaxMind's, is the user's own to obtain under its own terms. The
 * type is what the file says of itself: it keeps another kind of database
 * out of a list by mistake, and proves nothing of where the bytes came from.
 */
const dbIpCityLite = "DBIP-City-Lite"

/**
 * What the writer reads of a database's metadata, as the MaxMind DB reader
 * gives it, which checks none of it: the database's type, its IP version, 4
 * or 6 as the Engine opens a database, and when it was built, which the
 * reader gives as a date of the metadata's value read as a number, so that a
 * value that is not one, as an empty string, is read as 0.
 */
const DatabaseMetadata = Schema.Struct({
  databaseType: Schema.String,
  ipVersion: Schema.Literals([4, 6]),
  buildEpoch: Schema.Date
})

const decodeMetadata = Schema.decodeUnknownEffect(DatabaseMetadata)

/**
 * The earliest build time a listed database may state, in seconds since 1970
 * UTC: 2000-01-01. A time before it names no database a release would ship,
 * as 0, which the reader gives for a value that is no number.
 */
const earliestBuild = 946_684_800

/**
 * What the location database at `file`'s copy gives the list
 * (`ReleaseList.LocationDatabaseDownload`): its URL, its file's name in
 * `downloadsAt`; and, all read from the copy, its length and SHA-256, and its
 * build time from its metadata. The file must unpack as gzip into a MaxMind
 * DB file that opens, whose metadata states DB-IP Lite City's type
 * (`dbIpCityLite`) and a build time from 2000 on (`earliestBuild`): so a
 * list names no file cut short, nor another kind of database by mistake. Its
 * records are not read. That the bytes are DB-IP's own is the release's to
 * make sure of, by downloading them from DB-IP with
 * `tools/fetch-location-database.sh --download`.
 */
export const readLocationDatabase = Effect.fn("ReleaseListWriter.readLocationDatabase")(function*(
  file: CopiedFile,
  downloadsAt: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { path } = file
  const packed = yield* fileSystem.readFile(file.copy).pipe(
    Effect.mapError((error) => problem(`${path} cannot be read: ${error.message}`))
  )
  // gzip checks its own checksum, so a file cut short is refused here.
  const bytes = yield* Effect.tryPromise({
    try: () => gunzipped(packed),
    catch: (cause) => problem(`${path} is no gzip file that can be unpacked: ${messageOf(cause)}`)
  })
  const reader = yield* Effect.try({
    try: () => new Reader<Response>(bytes),
    catch: (cause) => problem(`${path} holds no MaxMind DB file: ${messageOf(cause)}`)
  })
  const { buildEpoch, databaseType } = yield* decodeMetadata(reader.metadata).pipe(
    Effect.mapError((error) => problem(`${path}'s metadata cannot be read: ${error.message}`))
  )
  if (databaseType !== dbIpCityLite) {
    return yield* problem(`${path} is a database of type ${databaseType}, not DB-IP Lite City (${dbIpCityLite})`)
  }
  const seconds = buildEpoch.getTime() / 1000
  if (!Number.isSafeInteger(seconds)) return yield* problem(`${path}'s metadata gives no build time`)
  if (seconds < earliestBuild) {
    return yield* problem(`${path}'s metadata gives a build time before 2000, ${buildEpoch.toISOString()}`)
  }
  const { sha256, size } = yield* digestOf(file)
  return {
    url: downloadUrl(path, downloadsAt),
    sha256,
    size,
    buildEpoch: seconds
  } satisfies ReleaseList.LocationDatabaseDownload
})

/** `packed` unpacked as gzip, refused past `maxDatabaseBytes`. */
const gunzipped = (packed: Uint8Array) =>
  new Promise<Buffer>((resolve, reject) =>
    gunzip(packed, { maxOutputLength: maxDatabaseBytes }, (error, bytes) => error ? reject(error) : resolve(bytes))
  )

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

/** What the location database at `path` gives the list (`readLocationDatabase`), read from a copy made in `copiesIn`. */
const readDatabase = Effect.fn("ReleaseListWriter.readDatabase")(function*(
  path: string,
  downloadsAt: string,
  copiesIn: string
) {
  return yield* readLocationDatabase(yield* copyFile(path, copiesIn), downloadsAt)
}, Effect.scoped)

/** What `archive` gives its download in the list (`readCopy`), read from a copy made in `copiesIn` and removed after. */
const readArchive = Effect.fn("ReleaseListWriter.readArchive")(function*(
  archive: Archive,
  downloadsAt: string,
  copiesIn: string
) {
  return yield* readCopy(yield* copyFile(archive.path, copiesIn), archive.platform, downloadsAt)
}, Effect.scoped)

/**
 * The earlier list as its JSON gives it: each build, and the list's own
 * fields, with every field the Engine does not read yet, which its decoder
 * leaves out.
 */
const EarlierList = Schema.StructWithRest(
  Schema.Struct({ builds: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)

const decodeEarlier = Schema.decodeUnknownResult(Schema.fromJsonString(EarlierList))

/** As many signatures as a list carries, each as long as any: what a list's length is measured with, signed. */
const fullySigned: ReadonlyArray<ReleaseKeys.Signature> = Array.from(
  { length: ReleaseKeys.maxSignatures },
  () => ({ key: "0".repeat(16), signature: `${"A".repeat(86)}==` })
)
const decodeList = Schema.decodeUnknownResult(ReleaseList.ReleaseList)

/**
 * What the writer reads of a download the earlier list gives, a build's
 * archive's or its location database's: its URL, identifier and SHA-256,
 * each whatever it holds, so that one field of another type, as a SHA-256 of
 * `null`, never hides the others from the comparison (`listedProblem`).
 */
const decodeListed = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.optionalKey(Schema.Unknown),
    build: Schema.optionalKey(Schema.Unknown),
    sha256: Schema.optionalKey(Schema.Unknown)
  })
)

/** What the writer reads of an earlier build's location database, where it gives one. */
const decodeWithDatabase = Schema.decodeUnknownOption(Schema.Struct({ locationDatabase: Schema.Unknown }))

/**
 * Why `url`, a download's URL as the earlier list gives it, cannot be
 * compared with these archives' URLs, or none: it must be an `https` URL
 * written exactly as the URL Standard's parser writes it back. Such a URL
 * names its scheme and host itself, so it reads alike against whatever
 * address the list is served from, and is read here against none. Every
 * other text, as `./a.tar.xz`, `https:/a.tar.xz` or a host in capitals,
 * is refused rather than resolved, since the writer does not have the
 * list's address the Engine resolves it against. The reason never quotes
 * the URL, which may hold a credential.
 */
export const listedUrlProblem = (url: string): string | undefined => {
  const parsed = URL.parse(url)
  if (parsed === null) return "is no absolute URL"
  if (parsed.protocol !== "https:") return "is not an https URL"
  return parsed.href === url ? undefined : "is not written as the URL Standard's parser writes it back"
}

/**
 * What the Engine requests for `url`, a whole URL: its scheme, its host and
 * port, and the target it sends, its path and query. So an empty query and
 * a fragment, which no request sends, make no other.
 */
const requestOf = (url: URL) => `${url.protocol}//${url.host}${url.pathname}${url.search}`

/**
 * Why `archives` and `database` cannot be added to `list`, or none: one of
 * the archives' identifiers is listed already, or one of their URLs is
 * requested as a download listed already is (`requestOf`), since a request
 * can serve one file, and each archive has an identifier of its own. The
 * database's URL may be listed already for an earlier build's database of
 * the same SHA-256 alone, as when two releases of one month share DB-IP's
 * file. A list that gives a download a URL this writer cannot compare
 * (`listedUrlProblem`) is refused too. `databases` holds each earlier build's
 * location database as the list's text gives it, by the build's place, none
 * where it gives none, since the Engine's reading of a list leaves it out.
 */
const listedProblem = (
  list: ReleaseList.ReleaseList,
  databases: ReadonlyArray<unknown>,
  archives: ReadonlyArray<ArchiveRead>,
  database: ReleaseList.LocationDatabaseDownload
): string | undefined => {
  const databaseRequest = requestOf(new URL(database.url))
  for (const [index, build] of list.builds.entries()) {
    const listedDatabase = databases[index]
    const records = [
      ...Object.values(build.downloads).map((record) => ({ record, isDatabase: false })),
      ...(listedDatabase === undefined ? [] : [{ record: listedDatabase, isDatabase: true }])
    ]
    for (const { isDatabase, record } of records) {
      const listed = Option.getOrUndefined(decodeListed(record))
      if (listed === undefined) continue
      // A URL that is no text names no file a request is sent for, as the Engine reads a download.
      const listedUrl = typeof listed.url === "string" ? listed.url : undefined
      const urlProblem = listedUrl === undefined ? undefined : listedUrlProblem(listedUrl)
      if (urlProblem !== undefined) {
        return `The earlier list gives ${build.version} a download whose URL ${urlProblem}, which this writer cannot `
          + "compare with this build's URLs"
      }
      const request = listedUrl === undefined ? undefined : requestOf(new URL(listedUrl))
      if (request === databaseRequest && !(isDatabase && listed.sha256 === database.sha256)) {
        return `The earlier list names ${database.url} already, for ${build.version}, as another file: `
          + "name the location database otherwise"
      }
      const same = archives.find(({ download: { build: identifier, url } }) =>
        listed.build === identifier || request === requestOf(new URL(url))
      )
      if (same === undefined) continue
      return listed.build === same.download.build
        ? `The earlier list names the build ${same.download.build} already, of ${build.version}`
        : `The earlier list names ${same.download.url} already, for ${build.version}: name the archive otherwise`
    }
  }
  return undefined
}

/**
 * The text of the release list `previous`, the text of the list so far if
 * any, with the build `archives` give, its archives, one per platform, all of
 * one version, first, or why it cannot be written:
 *
 * - First, since the Engine takes a version's first security build with a
 *   download for a platform: so that, of two security builds of one version,
 *   as a rebuild and the build it replaces, the newer is the one whose
 *   download `xrio browser update` takes.
 * - Every earlier build is kept as it was, with every field of it and of the
 *   list, those the Engine does not read yet among them; the list must be
 *   one the Engine reads, and name none of these archives' identifiers or
 *   URLs, nor the database's URL for another file (`listedProblem`).
 * - The build gives `database`, the location database its release is tested
 *   with, as its `locationDatabase`, at a URL none of its archives has.
 * - `issuedAt` is `now`, which must be later than the earlier list's, so
 *   that an Engine that has read that list takes this one as the later.
 * - The list, once signed, must stay within the length the Engine reads
 *   (`ReleaseList.maxListBytes`), with as many signatures as a list carries
 *   (`ReleaseKeys.maxSignatures`).
 */
const withBuild = (
  previous: string | undefined,
  archives: ReadonlyArray<ArchiveRead>,
  database: ReleaseList.LocationDatabaseDownload,
  security: boolean,
  now: number
): Result.Result<string, string> => {
  const [first] = archives
  if (first === undefined) return Result.fail("Name at least one archive")
  const other = archives.find(({ version }) => version !== first.version)
  if (other !== undefined) {
    return Result.fail(`The archives are of more than one build: ${first.version} and ${other.version}`)
  }
  if (new Set(archives.map(({ platform }) => platform)).size !== archives.length) {
    return Result.fail("Name one archive for each platform")
  }
  // Each is downloaded by its file's name in one folder.
  if (new Set(archives.map(({ download }) => download.url)).size !== archives.length) {
    return Result.fail("Name archives of different file names")
  }
  if (archives.some(({ download }) => download.url === database.url)) {
    return Result.fail("Name the location database and the archives by different file names")
  }
  const earlier = previous === undefined ? Result.succeed({ issuedAt: 0, builds: [] }) : decodeEarlier(previous)
  if (Result.isFailure(earlier)) return Result.fail(`The earlier list is no release list: ${earlier.failure.message}`)
  const list = decodeList(earlier.success)
  if (Result.isFailure(list)) return Result.fail(`The earlier list is no release list: ${list.failure.message}`)
  const databases = earlier.success.builds.map((build) =>
    Option.match(decodeWithDatabase(build), { onNone: () => undefined, onSome: (some) => some.locationDatabase })
  )
  const listed = listedProblem(list.success, databases, archives, database)
  if (listed !== undefined) return Result.fail(listed)
  if (now <= list.success.issuedAt) {
    return Result.fail(
      `The earlier list was issued at ${new Date(list.success.issuedAt).toISOString()}, not before this one, at `
        + `${new Date(now).toISOString()}: check this machine's clock`
    )
  }
  const build = {
    version: first.version,
    security,
    downloads: Object.fromEntries(archives.map(({ download, platform }) => [platform, download])),
    locationDatabase: database
  }
  const text = `${
    JSON.stringify({ ...earlier.success, issuedAt: now, builds: [build, ...earlier.success.builds] }, null, 2)
  }\n`
  const bytes = Buffer.byteLength(ReleaseList.servedText(text, fullySigned))
  return bytes > ReleaseList.maxListBytes
    ? Result.fail(`The list would be ${bytes} bytes long, past the ${ReleaseList.maxListBytes} the Engine reads`)
    : Result.succeed(text)
}

/** What a release list is written from. */
export interface WriteOptions {
  /** The build's archives, one per platform. */
  readonly archives: ReadonlyArray<Archive>
  /**
   * The location database its release is tested with, DB-IP Lite City as
   * DB-IP publishes it, a gzip file (`readLocationDatabase`), downloaded
   * from the same folder as the archives.
   */
  readonly locationDatabase: string
  /** The URL of the folder its archives and its location database are downloaded from, ending in `/` (`downloadsAtProblem`). */
  readonly downloadsAt: string
  /** Whether the build fixes a security issue, as each weekly Chromium update does. */
  readonly security: boolean
  /** The bytes of the list it is added to, as it is served, signed (`ReleaseList.verifiedText`), if any. */
  readonly previous?: Uint8Array | undefined
  /**
   * The folder where each archive and the location database are copied, one
   * at a time, each in a folder of its own that is removed once it is read
   * (`copyFile`): with room for the largest of them.
   */
  readonly copiesIn: string
}

/**
 * The text of the release list `options` give (`withBuild`), issued now, to
 * be signed: each archive and the location database read from a copy of it
 * (`readArchive`, `readDatabase`), and the build they hold, with its
 * database, added to the earlier list, whose signature must verify by a key
 * this release trusts (`ReleaseKeys.Trusted`).
 */
export const releaseList = Effect.fn("ReleaseListWriter.releaseList")(function*(options: WriteOptions) {
  const atProblem = downloadsAtProblem(options.downloadsAt)
  if (atProblem !== undefined) return yield* problem(`The downloads' folder cannot be used: ${atProblem}`)
  // As the Engine reads it, so that a list no Engine of this release would take is never signed again; before any
  // archive is copied, so that a wrong list fails at once.
  const keys = yield* ReleaseKeys.Trusted
  const previous = options.previous === undefined
    ? Result.succeed(undefined)
    : Result.flatMap(ReleaseList.textOf(options.previous), (served) => ReleaseList.verifiedText(served, keys))
  if (Result.isFailure(previous)) return yield* problem(`The earlier list cannot be used: ${previous.failure}`)
  const archives = yield* Effect.forEach(
    options.archives,
    (archive) => readArchive(archive, options.downloadsAt, options.copiesIn)
  )
  const database = yield* readDatabase(options.locationDatabase, options.downloadsAt, options.copiesIn)
  const text = withBuild(previous.success, archives, database, options.security, yield* Clock.currentTimeMillis)
  return Result.isSuccess(text) ? text.success : yield* problem(text.failure)
})
