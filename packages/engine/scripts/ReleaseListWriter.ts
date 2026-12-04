// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release list's writer: adds one build of Xrio Browser, from its
 * archives, one per platform, as the packing tool makes them, to the list of
 * the builds before it, as the Engine reads a list (`ReleaseList`).
 */
import { Effect, FileSystem, Option, Result, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import { basename } from "node:path"
import * as ReleaseList from "../src/ReleaseList.ts"

/** A release list cannot be written, and why. */
export class ReleaseListProblem extends Schema.TaggedError<ReleaseListProblem>()("ReleaseListProblem", {
  message: Schema.String
}) {}

const problem = (message: string) => new ReleaseListProblem({ message })

/**
 * The browser's executable inside each system's archive, by the system's
 * name as Node gives it: Chrome's own on Linux. A system with no archive yet
 * has none, and its archive is refused rather than listed with a guess.
 */
const executables: Readonly<Record<string, string>> = { linux: "chrome" }

/** The executable inside an archive for `platform`, as Node names it (`executables`), or none for a system without. */
const executableOf = (platform: string): string | undefined => {
  const system = /^([a-z0-9]+)-[a-z0-9]+$/u.exec(platform)?.[1]
  return system !== undefined && Object.hasOwn(executables, system) ? executables[system] : undefined
}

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
 * or why it cannot be one: the platform as Node names it, of a system whose
 * archive this writer knows (`executables`), and a file's path, which may
 * hold `=` itself.
 */
export const archiveOf = (argument: string): Result.Result<Archive, string> => {
  const at = argument.indexOf("=")
  const [platform, path] = [argument.slice(0, at), argument.slice(at + 1)]
  if (at === -1 || path === "") return Result.fail(`Expected <platform>=<archive>, such as linux-x64=browser.tar.xz`)
  if (!/^[a-z0-9]+-[a-z0-9]+$/u.test(platform)) {
    return Result.fail(`Expected a platform as Node names one, such as linux-x64`)
  }
  return executableOf(platform) === undefined
    ? Result.fail(`No archive of Xrio Browser is made for ${platform} yet`)
    : Result.succeed({ platform, path })
}

/**
 * Why `url` cannot be the folder a list's archives are downloaded from, or
 * none: a URL `ReleaseList` takes for a download (`releaseUrlProblem`), of a
 * folder, so that each archive's name read against it names the archive,
 * with no query or fragment to be dropped by that.
 */
const downloadsAtProblem = (value: string): string | undefined => {
  const url = URL.parse(value)
  if (url === null) return "Expected an absolute URL"
  return ReleaseList.releaseUrlProblem(url)
    ?? (url.pathname.endsWith("/") && url.search === "" && url.hash === ""
      ? undefined
      : "Expected the URL of a folder, ending in /, with no query or fragment")
}

/** The folder a list's archives are downloaded from (`downloadsAtProblem`). */
export const DownloadsAt = Schema.String.check(Schema.makeFilter(downloadsAtProblem))

/** One archive as the list gives it: the platform it is for, its build's version and its download. */
interface Packed {
  readonly platform: string
  readonly version: string
  readonly download: ReleaseList.Download
}

/**
 * Runs `tar` with `args`, with `PATH` alone in its environment, so that no
 * variable of the user's, as `TAR_OPTIONS`, changes what it reads: its
 * standard output, or `refused` and what it said.
 */
const tar = Effect.fn("ReleaseListWriter.tar")(function*(args: ReadonlyArray<string>, refused: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [stdout, stderr, exitCode] = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("tar", args, {
        stdin: "ignore",
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        extendEnv: false
      })
    )
    return yield* Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode
      ],
      { concurrency: 3 }
    )
  })).pipe(Effect.mapError((error) => problem(`${refused}: ${error.message}`)))
  return exitCode === 0
    ? stdout
    : yield* problem(`${refused}: ${stderr.trim() || `tar exited with ${exitCode}`}`)
})

/**
 * What `archive` gives its download in the list: its length and SHA-256; its
 * build's version and identifier, from its `xrio-build.json`; its URL, its
 * file's name in `downloadsAt`; and its executable, which must be a file at
 * its place in the archive (`executables`) that its user may run.
 */
const read = Effect.fn("ReleaseListWriter.read")(function*(archive: Archive, downloadsAt: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const { path, platform } = archive
  const named = yield* tar(["-xOf", path, buildFileName], `${path} holds no ${buildFileName} that can be read`).pipe(
    Effect.flatMap(decodeBuildFile),
    Effect.mapError((error) =>
      error._tag === "ReleaseListProblem"
        ? error
        : problem(`${path}'s ${buildFileName} cannot be read: ${error.message}`)
    )
  )
  const executable = executableOf(platform)
  if (executable === undefined) return yield* problem(`No archive of Xrio Browser is made for ${platform} yet`)
  // One line, as `-rwxr-xr-x 0/0 ... chrome`: a file, its user may run, listed once.
  const listed = (yield* tar(["-tvf", path, executable], `${path} holds no ${executable}`)).trim().split("\n")
  if (listed.length !== 1 || !/^-..x/u.test(listed[0] ?? "")) {
    return yield* problem(`${path} holds ${executable} other than as one file its user may run`)
  }
  const hash = createHash("sha256")
  let size = 0
  yield* fileSystem.stream(path).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        size += chunk.length
        hash.update(chunk)
      })
    ),
    Effect.mapError((error) => problem(`${path} cannot be read: ${error.message}`))
  )
  const download: ReleaseList.Download = {
    url: new URL(encodeURIComponent(basename(path)), downloadsAt).href,
    sha256: hash.digest("hex"),
    size,
    executable,
    build: named.build
  }
  return { platform, version: named.version, download } satisfies Packed
})

/** The identifier of each download in `list`'s builds that gives one, each with its build's version. */
const identifiersIn = (list: ReleaseList.ReleaseList): Map<string, string> =>
  new Map(
    list.builds.flatMap((build) =>
      Object.values(build.downloads).flatMap((download) =>
        Option.match(Schema.decodeUnknownOption(Schema.Struct({ build: Schema.String }))(download), {
          onNone: () => [],
          onSome: ({ build: identifier }) => [[identifier, build.version] as const]
        })
      )
    )
  )

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const decodeObject = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Unknown))
const decodeBuilds = Schema.decodeUnknownResult(Schema.Struct({ builds: Schema.Array(Schema.Unknown) }))
const decodeList = Schema.decodeUnknownResult(ReleaseList.ReleaseList)

/**
 * The text of the release list `previous`, the text of the list so far if
 * any, with the build `packed` gives, its archives, one per platform, all of
 * one version, first, or why it cannot be written:
 *
 * - First, since the Engine takes a version's first download for a
 *   platform, so that a rebuild of a version listed already is the one
 *   installed.
 * - Every earlier build is kept as it was, with every field of it and of the
 *   list, those the Engine does not read yet among them; the list must be
 *   one the Engine reads, and name none of these archives' identifiers.
 * - The list must stay within the length the Engine reads
 *   (`ReleaseList.maxListBytes`).
 */
const withBuild = (
  previous: string | undefined,
  packed: ReadonlyArray<Packed>,
  security: boolean
): Result.Result<string, string> => {
  const [first] = packed
  if (first === undefined) return Result.fail("Name at least one archive")
  const other = packed.find(({ version }) => version !== first.version)
  if (other !== undefined) {
    return Result.fail(`The archives are of more than one build: ${first.version} and ${other.version}`)
  }
  const platforms = new Set(packed.map(({ platform }) => platform))
  if (platforms.size !== packed.length) return Result.fail("Name one archive for each platform")
  // Each is downloaded by its file's name in one folder.
  if (new Set(packed.map(({ download }) => download.url)).size !== packed.length) {
    return Result.fail("Name archives of different file names")
  }
  const json = previous === undefined ? Result.succeed({ builds: [] }) : decodeJson(previous)
  if (Result.isFailure(json)) return Result.fail(`The earlier list is no JSON: ${json.failure.message}`)
  const list = decodeList(json.success)
  if (Result.isFailure(list)) return Result.fail(`The earlier list is no release list: ${list.failure.message}`)
  // The list's own fields and each earlier build as they were, read again from the JSON, as the Engine's decoder
  // leaves out what it does not know yet.
  const [fields, builds] = [decodeObject(json.success), decodeBuilds(json.success)]
  if (Result.isFailure(fields) || Result.isFailure(builds)) return Result.fail("The earlier list is no release list")
  const listed = identifiersIn(list.success)
  const again = packed.find(({ download }) => listed.has(download.build))
  if (again !== undefined) {
    return Result.fail(
      `The earlier list names the build ${again.download.build} already, of ${listed.get(again.download.build)}`
    )
  }
  const build = {
    version: first.version,
    security,
    downloads: Object.fromEntries(packed.map(({ download, platform }) => [platform, download]))
  }
  const text = `${JSON.stringify({ ...fields.success, builds: [build, ...builds.success.builds] }, null, 2)}\n`
  const bytes = Buffer.byteLength(text)
  return bytes > ReleaseList.maxListBytes
    ? Result.fail(`The list would be ${bytes} bytes long, past the ${ReleaseList.maxListBytes} the Engine reads`)
    : Result.succeed(text)
}

/** What a release list is written from. */
export interface WriteOptions {
  /** The build's archives, one per platform. */
  readonly archives: ReadonlyArray<Archive>
  /** The folder its archives are downloaded from (`DownloadsAt`). */
  readonly downloadsAt: string
  /** Whether the build fixes a security issue, as each weekly Chromium update does. */
  readonly security: boolean
  /** The text of the list it is added to, if any. */
  readonly previous?: string | undefined
}

/**
 * The text of the release list `options` give (`withBuild`): each archive
 * read (`read`), and the build they hold added to the earlier list.
 */
export const releaseList = Effect.fn("ReleaseListWriter.releaseList")(function*(options: WriteOptions) {
  const atProblem = downloadsAtProblem(options.downloadsAt)
  if (atProblem !== undefined) return yield* problem(`The downloads' folder cannot be used: ${atProblem}`)
  const packed = yield* Effect.forEach(options.archives, (archive) => read(archive, options.downloadsAt))
  const text = withBuild(options.previous, packed, options.security)
  return Result.isSuccess(text) ? text.success : yield* problem(text.failure)
})
