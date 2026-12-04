// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release list's writer: adds one build of Xrio Browser, from its
 * archives, one per platform, as the packing tool makes them, to the list of
 * the builds before it, as the Engine reads a list (`ReleaseList`).
 */
import { Effect, Option, PlatformError, Result, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import { type FileHandle, open } from "node:fs/promises"
import { basename } from "node:path"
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

/** How many bytes of an archive each read takes. */
const chunkSize = 1024 * 1024

/** Why `path` cannot be read, from what the system said. */
const unreadable = (path: string, error: unknown) =>
  problem(`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`)

/**
 * An archive opened for reading, until its scope closes: its file, and its
 * state as opened (`stateOf`), against which every read of it is checked
 * once all are done.
 */
export interface OpenedArchive {
  readonly path: string
  readonly handle: FileHandle
  readonly state: string
}

/**
 * What of the file `handle` changes when its bytes do: its length and the
 * time it was last written, to the nanosecond. Not the time its inode last
 * changed, which another file renamed over its path changes too, though its
 * bytes stay as they were.
 */
const stateOf = (handle: FileHandle, path: string) =>
  Effect.tryPromise({ try: () => handle.stat({ bigint: true }), catch: (error) => unreadable(path, error) }).pipe(
    Effect.map((info) => `${info.size} ${info.mtimeNs}`)
  )

/** Opens the archive at `path` for reading until the scope closes, with its state as opened (`OpenedArchive`). */
export const openArchive = Effect.fn("ReleaseListWriter.openArchive")(function*(path: string) {
  const handle = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => open(path, "r"), catch: (error) => unreadable(path, error) }),
    (opened) => Effect.ignore(Effect.tryPromise(() => opened.close()))
  )
  return { path, handle, state: yield* stateOf(handle, path) } satisfies OpenedArchive
})

/**
 * `opened`'s bytes from its start, each read at its position: so that every
 * read of an archive is of the one file opened, whatever its path names
 * meanwhile, and each can start again from the start.
 */
const bytesOf = ({ handle, path }: OpenedArchive) =>
  Stream.unfold(0, (position) =>
    Effect.tryPromise({
      try: async () => {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(chunkSize), 0, chunkSize, position)
        return bytesRead === 0 ? undefined : [buffer.subarray(0, bytesRead), position + bytesRead] as const
      },
      catch: (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileHandle",
          method: "read",
          pathOrDescriptor: path,
          cause
        })
    }))

/** All of `stream`'s bytes, joined. */
const collected = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Effect.map(Stream.runCollect(stream), (chunks) => Buffer.concat([...chunks]))

/**
 * Runs `tar` on `opened`, an xz archive given on its standard input, with
 * `args`, with `PATH` alone in its environment, so that no variable of the
 * user's, as `TAR_OPTIONS`, changes what it reads: its standard output, or
 * `refused` and what it said. With `limit`, it gives the first `limit` bytes
 * of its output, fewer where it writes fewer, as where it fails, and ends it
 * there, unread past them. Each name it is given matches that member alone,
 * not what a folder of that name holds (`--no-recursion`).
 */
const tar = Effect.fn("ReleaseListWriter.tar")(function*(
  opened: OpenedArchive,
  args: ReadonlyArray<string>,
  refused: string,
  limit?: number
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [stdout, stderr, exitCode] = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("tar", ["--xz", "-f", "-", "--no-recursion", ...args], {
        stdin: bytesOf(opened),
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
 * What `opened`, an archive for `platform`, gives its download in the list,
 * all read from the file opened (`bytesOf`), whatever its path names
 * meanwhile: its length and SHA-256; its build's version and identifier, from
 * its `xrio-build.json`; its URL, its file's name in `downloadsAt`; and its
 * executable, which must be one file at its place in the archive that its
 * user may run, built for the archive's platform (`platforms`). Refused when
 * the file's bytes changed after it was opened (`stateOf`), as where another
 * archive was copied over it, so that every field is of the same bytes.
 */
export const readOpened = Effect.fn("ReleaseListWriter.readOpened")(function*(
  opened: OpenedArchive,
  platform: string,
  downloadsAt: string
) {
  const { path } = opened
  const layout = layoutOf(platform)
  if (layout === undefined) return yield* problem(noArchives(platform))
  const { executable } = layout
  const buildFile = yield* tar(opened, ["-xO", buildFileName], `${path} holds no ${buildFileName} that can be read`)
    .pipe(
      Effect.flatMap((bytes) => decodeBuildFile(bytes.toString("utf8"))),
      Effect.mapError((error) =>
        error._tag === "ReleaseListProblem"
          ? error
          : problem(`${path}'s ${buildFileName} cannot be read: ${error.message}`)
      )
    )
  // One line, as `-rwxr-xr-x 0/0 ... chrome`: a file, its user may run, listed once.
  const listed = (yield* tar(opened, ["-tv", executable], `${path} holds no ${executable}`)).toString("utf8")
    .trim().split("\n")
  if (listed.length !== 1 || !/^-..x/u.test(listed[0] ?? "")) {
    return yield* problem(`${path} holds ${executable} other than as one file its user may run`)
  }
  const machine = elfMachine(yield* tar(opened, ["-xO", executable], `${path}'s ${executable} cannot be read`, 20))
  if (machine !== layout.machine) {
    return yield* problem(`${path}'s ${executable} is not built for ${platform}`)
  }
  const hash = createHash("sha256")
  let size = 0
  yield* bytesOf(opened).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        size += chunk.length
        hash.update(chunk)
      })
    ),
    Effect.mapError((error) => problem(`${path} cannot be read: ${error.message}`))
  )
  if ((yield* stateOf(opened.handle, path)) !== opened.state) {
    return yield* problem(`${path} changed while it was read: list it again once nothing writes to it`)
  }
  const download: ReleaseList.Download = {
    url: new URL(encodeURIComponent(basename(path)), downloadsAt).href,
    sha256: hash.digest("hex"),
    size,
    executable,
    build: buildFile.build
  }
  return { platform, version: buildFile.version, download } satisfies ArchiveRead
})

/** What `archive` gives its download in the list (`readOpened`), opened once. */
const readArchive = Effect.fn("ReleaseListWriter.readArchive")(function*(archive: Archive, downloadsAt: string) {
  return yield* readOpened(yield* openArchive(archive.path), archive.platform, downloadsAt)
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
const decodeList = Schema.decodeUnknownResult(ReleaseList.ReleaseList)

/** What the writer reads of a download the earlier list gives: its URL and identifier, where it gives them. */
const decodeListed = Schema.decodeUnknownOption(
  Schema.Struct({ url: Schema.optionalKey(Schema.String), build: Schema.optionalKey(Schema.String) })
)

/**
 * The resource `url`, a download's URL as the earlier list gives it, names:
 * the URL as the URL Standard writes it, which the Engine requests, so with
 * the host's case and a default port written one way, and without a
 * fragment, which no request sends. None for a URL relative to the list,
 * which cannot be resolved without the list's own address.
 */
const resourceOf = (url: string): string | undefined => {
  const parsed = URL.parse(url)
  if (parsed === null) return undefined
  parsed.hash = ""
  return parsed.href
}

/**
 * Why `archives` cannot be added to `list`, or none: one of their
 * identifiers is listed already, or one of their URLs names a resource a
 * download listed already names (`resourceOf`), since a URL can serve one
 * archive, and each archive has an identifier of its own. A list that gives
 * a download a URL relative to it is refused too, as its resource cannot be
 * told: the writer writes each URL whole.
 */
const listedProblem = (list: ReleaseList.ReleaseList, archives: ReadonlyArray<ArchiveRead>): string | undefined => {
  for (const build of list.builds) {
    for (const download of Object.values(build.downloads)) {
      const listed = Option.getOrUndefined(decodeListed(download))
      if (listed === undefined) continue
      const resource = listed.url === undefined ? undefined : resourceOf(listed.url)
      if (listed.url !== undefined && resource === undefined) {
        return `The earlier list gives ${build.version} a download whose URL is not whole, which this writer cannot `
          + "compare with these archives' URLs"
      }
      const same = archives.find(({ download: { build: identifier, url } }) =>
        listed.build === identifier || resource === url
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
 *   URLs (`listedProblem`).
 * - The list must stay within the length the Engine reads
 *   (`ReleaseList.maxListBytes`).
 */
const withBuild = (
  previous: string | undefined,
  archives: ReadonlyArray<ArchiveRead>,
  security: boolean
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
  const earlier = previous === undefined ? Result.succeed({ builds: [] }) : decodeEarlier(previous)
  if (Result.isFailure(earlier)) return Result.fail(`The earlier list is no release list: ${earlier.failure.message}`)
  const list = decodeList(earlier.success)
  if (Result.isFailure(list)) return Result.fail(`The earlier list is no release list: ${list.failure.message}`)
  const listed = listedProblem(list.success, archives)
  if (listed !== undefined) return Result.fail(listed)
  const build = {
    version: first.version,
    security,
    downloads: Object.fromEntries(archives.map(({ download, platform }) => [platform, download]))
  }
  const text = `${JSON.stringify({ ...earlier.success, builds: [build, ...earlier.success.builds] }, null, 2)}\n`
  const bytes = Buffer.byteLength(text)
  return bytes > ReleaseList.maxListBytes
    ? Result.fail(`The list would be ${bytes} bytes long, past the ${ReleaseList.maxListBytes} the Engine reads`)
    : Result.succeed(text)
}

/** What a release list is written from. */
export interface WriteOptions {
  /** The build's archives, one per platform. */
  readonly archives: ReadonlyArray<Archive>
  /** The URL of the folder its archives are downloaded from, ending in `/` (`downloadsAtProblem`). */
  readonly downloadsAt: string
  /** Whether the build fixes a security issue, as each weekly Chromium update does. */
  readonly security: boolean
  /** The text of the list it is added to, if any. */
  readonly previous?: string | undefined
}

/**
 * The text of the release list `options` give (`withBuild`): each archive
 * read (`readArchive`), and the build they hold added to the earlier list.
 */
export const releaseList = Effect.fn("ReleaseListWriter.releaseList")(function*(options: WriteOptions) {
  const atProblem = downloadsAtProblem(options.downloadsAt)
  if (atProblem !== undefined) return yield* problem(`The downloads' folder cannot be used: ${atProblem}`)
  const archives = yield* Effect.forEach(options.archives, (archive) => readArchive(archive, options.downloadsAt))
  const text = withBuild(options.previous, archives, options.security)
  return Result.isSuccess(text) ? text.success : yield* problem(text.failure)
})
