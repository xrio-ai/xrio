// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release list's writer: adds one build of Xrio Browser, from its
 * archives, one per platform, as the packing tool makes them, to the list of
 * the builds before it, as the Engine reads a list (`ReleaseList`). Each
 * archive's executable is where the packing tool puts it for its platform,
 * and built for that platform's processor (`platforms`): on Linux, `chrome`
 * at the archive's top, an ELF executable; on macOS,
 * `Chromium.app/Contents/MacOS/Chromium`, the app bundle's executable, a
 * 64-bit Mach-O executable for arm64; on Windows, `chrome.exe` at the
 * archive's top, a PE32+ executable for x86-64.
 */
import { Clock, Effect, FileSystem, Match, Option, PlatformError, Result, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import { basename } from "node:path"
import { buildFileName } from "../src/Files.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"

/** A release list cannot be written, and why. */
export class ReleaseListProblem extends Schema.TaggedError<ReleaseListProblem>()("ReleaseListProblem", {
  message: Schema.String
}) {}

const problem = (message: string) => new ReleaseListProblem({ message })

/** The machine an executable whose first bytes are `head` is built for, or none when it is no executable of its format. */
type MachineReader = (head: Buffer) => number | undefined

/**
 * How the machine an executable is built for is read from its first bytes,
 * as many as `headLength` gives, for each format a platform's executable is
 * in. Each needs its format's whole header, so that a file cut short within
 * it, which no system loads, is none.
 */
export const machineOf = {
  /**
   * A 64-bit little-endian ELF file, whose header is 64 bytes: its magic,
   * then 64-bit (2) and little-endian (1), and its machine at byte 18.
   */
  ELF: (head) =>
    head.length >= 64 && head.readUInt32BE(0) === 0x7f454c46 && head[4] === 2 && head[5] === 1
      ? head.readUInt16LE(18)
      : undefined,
  /**
   * A 64-bit little-endian Mach-O executable, whose header is 32 bytes: its
   * magic, `MH_MAGIC_64` written little-endian, its file type `MH_EXECUTE`
   * (2) at byte 12, and its CPU type at byte 4. A universal file, which
   * holds one such file for each processor, is none: the packing tool
   * refuses one.
   */
  "Mach-O": (head) =>
    head.length >= 32 && head.readUInt32LE(0) === 0xfeedfacf && head.readUInt32LE(12) === 2
      ? head.readUInt32LE(4)
      : undefined,
  /**
   * A PE32+ executable, the format of a 64-bit Windows program: the DOS
   * header's `MZ`, whose 32-bit little-endian field at byte 0x3c gives where
   * the PE header starts; there, `PE\0\0`, then the COFF header and the
   * optional header, each field's byte counted from the signature's first:
   * the machine at byte 4, the optional header's length at byte 20 and, at
   * byte 22, characteristics that mark an executable image (0x0002) and no
   * DLL (0x2000); then the optional header, at byte 24, whose magic is
   * PE32+'s 0x20b and whose length holds at least PE32+'s fixed fields, 112
   * bytes.
   * The whole PE header, the optional header to the length the COFF header
   * gives, must be within the bytes read. The section table after it is not
   * read, as ELF's program headers are not.
   */
  PE: (head) => {
    if (head.length < 64 || head.readUInt16LE(0) !== 0x5a4d) return undefined
    const at = head.readUInt32LE(0x3c)
    if (at > head.length - 24 || head.readUInt32BE(at) !== 0x50450000) return undefined
    const optionalHeader = head.readUInt16LE(at + 20)
    return optionalHeader >= 112 && at + 24 + optionalHeader <= head.length
        && (head.readUInt16LE(at + 22) & 0x2002) === 0x0002 && head.readUInt16LE(at + 24) === 0x20b
      ? head.readUInt16LE(at + 4)
      : undefined
  }
} satisfies Record<string, MachineReader>

/**
 * How much of an executable `machineOf` reads: the first 1024 bytes. They
 * hold ELF's and Mach-O's whole headers, and a PE file's DOS header with the
 * PE header it points to, which linkers put right after the DOS stub, a few
 * hundred bytes in (lld, which builds Chromium for Windows, at 0x78). So a
 * wrong file whose DOS header points far makes the writer read no further.
 */
export const headLength = 1024

/** What an archive for a platform holds: its browser's executable, the format it is in, and the machine it is built for. */
interface Layout {
  readonly executable: string
  readonly format: keyof typeof machineOf
  readonly machine: number
}

/**
 * The platforms an archive is made for, as Node names them, each with the
 * browser's executable inside its archive, as the packing tool puts it, and
 * what that executable is built for: on Linux, Chrome's own executable at
 * the archive's top; on macOS, the executable of the app bundle at the
 * archive's top, which loads the framework inside it; on Windows, Chrome's
 * own executable at the archive's top, which loads `chrome.dll` beside it.
 * A platform with no archive yet has none, as Windows on arm64, and its
 * archive is refused rather than listed with a guess.
 */
const platforms: Readonly<Record<string, Layout>> = {
  // EM_X86_64 and EM_AARCH64.
  "linux-x64": { executable: "chrome", format: "ELF", machine: 62 },
  "linux-arm64": { executable: "chrome", format: "ELF", machine: 183 },
  // CPU_TYPE_ARM64.
  "darwin-arm64": { executable: "Chromium.app/Contents/MacOS/Chromium", format: "Mach-O", machine: 0x0100000c },
  // IMAGE_FILE_MACHINE_AMD64.
  "win32-x64": { executable: "chrome.exe", format: "PE", machine: 0x8664 }
}

/** What an archive for `platform` holds (`platforms`), or none for a platform without archives. */
const layoutOf = (platform: string) => Object.hasOwn(platforms, platform) ? platforms[platform] : undefined

/** Why no archive for `platform` can be listed. */
const noArchives = (platform: string) =>
  `No archive of Xrio Browser is made for ${platform}: expected one of ${Object.keys(platforms).join(", ")}`

// The fields of `ReleaseList.BuildFile`: what the list takes, and the variant of its build, since CI stages DCHECK
// builds from archives too, which no user may be given.
const decodeBuildFile = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseList.BuildFile))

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
export const downloadsAtProblem = (value: string): string | undefined => {
  const url = URL.parse(value)
  if (url === null) return "Expected an absolute URL"
  return ReleaseList.releaseUrlProblem(url)
    ?? (url.pathname.endsWith("/") && url.search === "" && url.hash === ""
      ? undefined
      : "Expected the URL of a folder, ending in /, with no query or fragment")
}

/** One archive as the list gives it: the platform it is for, its build's version and its download. */
export interface ArchiveRead {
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

/**
 * What `archive`, an archive for `platform`, gives its download in the list:
 * its URL, its file's name in `downloadsAt`; and, all read from its copy
 * (`copyFile`), so that each is of the same bytes, its length and
 * SHA-256, its build's version and identifier and its library's Persona
 * schema, from its `xrio-build.json`,
 * which must name a release build, and its executable, which must be one
 * file at its place in the archive that its user may run, built for the
 * archive's platform (`platforms`).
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
  if (buildFile.variant !== "release") {
    return yield* problem(
      `${path} is the archive of a ${buildFile.variant} build, which CI alone tests: list a release build's`
    )
  }
  // One line, as `-rwxr-xr-x 0/0 ... chrome`: a file, its user may run, listed once.
  const listed = (yield* tar(archive, ["-tv", executable], `${path} holds no ${executable}`)).toString("utf8")
    .trim().split("\n")
  if (listed.length !== 1 || !/^-..x/u.test(listed[0] ?? "")) {
    return yield* problem(`${path} holds ${executable} other than as one file its user may run`)
  }
  const head = yield* tar(archive, ["-xO", executable], `${path}'s ${executable} cannot be read`, headLength)
  if (machineOf[layout.format](head) !== layout.machine) {
    return yield* problem(`${path}'s ${executable} is no ${layout.format} executable built for ${platform}`)
  }
  const { sha256, size } = yield* digestOf(archive)
  const download: ReleaseList.Download = {
    url: downloadUrl(path, downloadsAt),
    sha256,
    size,
    executable,
    build: buildFile.build,
    personaSchema: buildFile.personaSchema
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
 * The database type DB-IP Lite City's metadata states. A release ships DB-IP's
 * database alone, whose license lets it be passed on with its credit; any
 * other, as MaxMind's, is the user's own to obtain under its own terms. The
 * type is what the file says of itself: it keeps another kind of database
 * out of a list by mistake, and proves nothing of where the bytes came from.
 */
const dbIpCityLite = "DBIP-City-Lite"

/**
 * The earliest build time a listed database may state, in seconds since 1970
 * UTC: 2000-01-01. A time before it names no database a release would ship,
 * as 0, which the reader gives for a value that is no number.
 */
const earliestBuild = 946_684_800

/** Why the gzip file at `path` holds no location database (`LocationDatabase.unpacked`), in the writer's words. */
const noDatabase = (path: string, { refusal }: LocationDatabase.LocationDatabaseNotUnpacked): string =>
  Match.valueTags(refusal, {
    // gzip checks its own checksum, so a file cut short is refused here.
    NotGzip: ({ cause }) => `${path} is no gzip file that can be unpacked: ${cause}`,
    NotMaxMindDb: ({ cause }) => `${path} holds no MaxMind DB file: ${cause}`,
    NoIpVersion: () => `${path}'s metadata cannot be read: it gives no IP version, 4 or 6`
  })

/**
 * What the location database at `file`'s copy gives the list
 * (`ReleaseList.LocationDatabaseDownload`): its URL, its file's name in
 * `downloadsAt`; and, all read from the copy, its length and SHA-256, and its
 * build time from its metadata. The file must unpack as gzip into a location
 * database (`LocationDatabase.unpacked`), held to the writer's own bar: its
 * metadata states DB-IP Lite City's type (`dbIpCityLite`) and a build time
 * from 2000 on (`earliestBuild`), so that a list names no file cut short,
 * nor another kind of database by mistake. Its records are not read. That
 * the bytes are DB-IP's own is the release's to make sure of, by downloading
 * them from DB-IP with `tools/fetch-location-database.sh --download`.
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
  const { facts } = yield* LocationDatabase.unpacked(packed).pipe(
    Effect.mapError((error) => problem(noDatabase(path, error)))
  )
  const { buildEpoch, databaseType } = facts
  // The writer's bar.
  if (databaseType === undefined) return yield* problem(`${path}'s metadata cannot be read: it gives no database type`)
  if (databaseType !== dbIpCityLite) {
    return yield* problem(`${path} is a database of type ${databaseType}, not DB-IP Lite City (${dbIpCityLite})`)
  }
  if (buildEpoch === undefined) return yield* problem(`${path}'s metadata gives no build time`)
  if (buildEpoch < earliestBuild) {
    return yield* problem(
      `${path}'s metadata gives a build time before 2000, ${new Date(buildEpoch * 1000).toISOString()}`
    )
  }
  const { sha256, size } = yield* digestOf(file)
  return {
    url: downloadUrl(path, downloadsAt),
    sha256,
    size,
    buildEpoch
  } satisfies ReleaseList.LocationDatabaseDownload
})

/** What the location database at `path` gives the list (`readLocationDatabase`), read from a copy made in `copiesIn`. */
export const readDatabase = Effect.fn("ReleaseListWriter.readDatabase")(function*(
  path: string,
  downloadsAt: string,
  copiesIn: string
) {
  return yield* readLocationDatabase(yield* copyFile(path, copiesIn), downloadsAt)
}, Effect.scoped)

/** What `archive` gives its download in the list (`readCopy`), read from a copy made in `copiesIn` and removed after. */
export const readArchive = Effect.fn("ReleaseListWriter.readArchive")(function*(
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

/** Reads a release list's JSON without dropping fields unknown to this Engine. */
export const decodeReleaseListRecords = Schema.decodeUnknownResult(Schema.fromJsonString(EarlierList))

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
 * (`ReleaseList.wholeUrlProblem`) is refused too. Each earlier build's
 * location database is read as the list gives it, unchecked, as its
 * downloads are.
 */
const listedProblem = (
  list: ReleaseList.ReleaseList,
  archives: ReadonlyArray<ArchiveRead>,
  database: ReleaseList.LocationDatabaseDownload
): string | undefined => {
  const databaseRequest = requestOf(new URL(database.url))
  for (const build of list.builds) {
    const listedDatabase = build.locationDatabase
    const records = [
      ...Object.values(build.downloads).map((record) => ({ record, isDatabase: false })),
      ...(listedDatabase === undefined ? [] : [{ record: listedDatabase, isDatabase: true }])
    ]
    for (const { isDatabase, record } of records) {
      const listed = Option.getOrUndefined(decodeListed(record))
      if (listed === undefined) continue
      // A URL that is no text names no file a request is sent for, as the Engine reads a download.
      const listedUrl = typeof listed.url === "string" ? listed.url : undefined
      const urlProblem = listedUrl === undefined ? undefined : ReleaseList.wholeUrlProblem(listedUrl)
      if (urlProblem !== undefined) {
        return `The earlier list gives ${build.version} a download whose URL ${urlProblem}: this writer compares `
          + "only https URLs without a user name or password, written as the URL Standard's parser writes them back"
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
 *   (`ReleaseList.fullySignedLength`).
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
  const earlier = previous === undefined
    ? Result.succeed({ issuedAt: 0, builds: [] })
    : decodeReleaseListRecords(previous)
  if (Result.isFailure(earlier)) return Result.fail(`The earlier list is no release list: ${earlier.failure.message}`)
  const list = decodeList(earlier.success)
  if (Result.isFailure(list)) return Result.fail(`The earlier list is no release list: ${list.failure.message}`)
  if (list.success.builds.some(({ channel }) => channel === "next")) {
    return Result.fail("The earlier list contains a nightly build")
  }
  const listed = listedProblem(list.success, archives, database)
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
  const bytes = ReleaseList.fullySignedLength(text)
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
