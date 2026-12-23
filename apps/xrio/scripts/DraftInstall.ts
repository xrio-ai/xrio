// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Installs a browser release's draft build on this machine as
 * `xrio browser install` installs the build a release pins, and starts a
 * Session from it (`install-draft.ts`), so that a draft's archive is shown to
 * install and run on its platform before a person publishes the release.
 *
 * It runs the steps of `xrio browser install`, by the same functions: the list
 * read as the install reads it (`VerifiedLists.readNewer`), against this
 * checkout's own keys (`ReleaseKeys.Trusted`); the build this checkout runs
 * (`SessionPool.runnableBuilds`, `ReleaseList.runs`); the download of the
 * list's newest build for the platform (`PinnedBuild.downloadIn`, which picks
 * it by `ReleaseList.downloadOfBuild`); and the install itself
 * (`BrowserBuilds.install`), which verifies the download, unpacks it, starts
 * the build and requires it to be Xrio Browser, and makes it the browser
 * directory's default. Then `xrio fetch`, run from this checkout's source
 * with that browser directory, has its Engine start a Session from the build
 * installed, which reads a page served on 127.0.0.1.
 *
 * Stated limit: the one step of `xrio browser install` not run here is its own
 * fetch from the release's public addresses, which do not serve a draft. The
 * caller downloads the list and the archive from the same draft before it runs
 * this script, which serves them to the install on 127.0.0.1: the list, and
 * the archive in place of the address the list gives it, once its length and
 * SHA-256 are the ones the list gives. It installs the browser alone: the
 * location database the install fetches after it is not among the files
 * given, so its Session runs with an empty location database, and a passed
 * run says nothing of the release's database.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ReleaseList, SessionPool, Storage, VerifiedLists } from "@xrio-ai/engine"
import { maxMindDb } from "@xrio-ai/engine/test/MaxMindDb"
import { Console, Effect, FileSystem, Result, Schema, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { createServer } from "node:http"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { FetchResponse } from "xrio-contract"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { joinedAsWritten } from "../src/Folders.ts"
import * as PinnedBuild from "../src/PinnedBuild.ts"

/** The draft's build is refused, or could not be installed or run, and why. */
class DraftRefused extends Schema.TaggedError<DraftRefused>()("DraftRefused", {
  message: Schema.String
}) {}

const refused = (message: string) => new DraftRefused({ message })

/** What the loopback server answers at a path: bytes, or a file it streams. */
type Answer =
  | { readonly type: string; readonly body: Uint8Array | string }
  | { readonly type: string; readonly file: string }

/**
 * A server on 127.0.0.1, on a port the system gives, until the scope closes,
 * that answers each path of `answers` with its answer, and any other with
 * 404: its origin, such as `http://127.0.0.1:49152`.
 */
const loopback = Effect.fn("DraftInstall.loopback")(function*(answers: Readonly<Record<string, Answer>>) {
  return yield* Effect.acquireRelease(
    Effect.callback<{ readonly origin: string; readonly close: () => void }, DraftRefused>((resume) => {
      const server = createServer((request, response) => {
        const path = request.url ?? ""
        const answer = Object.hasOwn(answers, path) ? answers[path] : undefined
        if (answer === undefined) {
          response.writeHead(404).end()
          return
        }
        response.writeHead(200, { "content-type": answer.type })
        if ("file" in answer) createReadStream(answer.file).on("error", () => response.destroy()).pipe(response)
        else response.end(answer.body)
      })
      server.on(
        "error",
        (error) => resume(Effect.fail(refused(`No server on 127.0.0.1 could start: ${error.message}`)))
      )
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const port = address !== null && typeof address === "object" ? address.port : 0
        resume(Effect.succeed({
          origin: `http://127.0.0.1:${port}`,
          close: () => {
            server.closeAllConnections()
            server.close()
          }
        }))
      })
    }),
    ({ close }) => Effect.sync(close)
  )
})

/** The length and SHA-256 of the file at `path`, read once as it streams. */
const measured = Effect.fn("DraftInstall.measured")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const hash = createHash("sha256")
  let size = 0
  yield* fileSystem.stream(path).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        size += chunk.length
        hash.update(chunk)
      })
    ),
    Effect.mapError((error) => refused(`${path} cannot be read: ${error.message}`))
  )
  return { size, sha256: hash.digest("hex") }
})

/** Where the loopback server serves the draft's list, and its archive. */
const listPath = "/release-list.json"
const archivePath = "/archive"

const decodePinned = Schema.decodeUnknownResult(PinnedBuild.PinnedDownload)

/** What `installDraft` is given: the draft's list and archive, the platform, and the folder it works in. */
export interface DraftFiles {
  /** The draft's `release-list.json`, as it is served, signed. */
  readonly list: string
  /** The draft's archive for `platform`. */
  readonly archive: string
  /** The platform the archive is for, as the list names a download's, such as `win32-x64`: this machine's. */
  readonly platform: string
  /**
   * A folder for the browser directory and the state directory, made where it
   * is missing, which holds neither yet.
   */
  readonly folder: string
}

/**
 * The browser directory and the state directory in the working folder
 * `folder`, read from the working directory where it is relative, as the
 * command reads a relative path, joined as written (`joinedAsWritten`), so
 * that a `..` after a symbolic link goes up from where the link leads: the
 * Engine's storage refuses a path that names no drive on Windows.
 */
export const foldersIn = (folder: string) => {
  const absolute = isAbsolute(folder) ? folder : joinedAsWritten(process.cwd(), folder)
  return {
    browserDirectory: joinedAsWritten(absolute, "browsers"),
    stateDirectory: joinedAsWritten(absolute, "state")
  }
}

/**
 * Why the state directory cannot keep the list: Storage's own refusals give
 * it in their `reason`, and their `message` is empty; a statement's failure
 * gives it in its message and its cause (`Storage.reasonOf`).
 */
const keepingProblem = (error: { readonly message: string }) =>
  error instanceof Storage.StorageUnavailable || error instanceof Storage.MigrationFailed
    ? error.reason
    : Storage.reasonOf(error)

/**
 * Installs the newest build of the draft's list for `files.platform` from
 * `files.archive`, as `xrio browser install` installs the build a release
 * pins, into the browser directory of `files.folder`, and makes it the
 * default there. A folder that holds either directory already is refused, so
 * that a build an earlier run left there is never the one the Session starts
 * from, nor a list an earlier run kept the one this list is judged against.
 * Then: the list read as the install reads it, against this
 * checkout's keys and a state directory of the folder's own, which keeps no
 * earlier list; the build one this checkout runs; its download picked as the
 * install picks the pinned build's, by its identifier, and its length and
 * SHA-256 the archive's; then the install itself, which downloads the archive
 * from 127.0.0.1, verifies it again, unpacks it, and starts the build as the
 * Engine does. Gives the build's version and its executable's path.
 */
export const installDraft = Effect.fn("DraftInstall.installDraft")(function*(files: DraftFiles) {
  const fileSystem = yield* FileSystem.FileSystem
  const { platform } = files
  const here = ReleaseList.thisPlatform()
  if (platform !== here) return yield* refused(`This machine is ${here}, not ${platform}: its build cannot run here`)
  const { browserDirectory, stateDirectory } = foldersIn(files.folder)
  for (const directory of [browserDirectory, stateDirectory]) {
    const used = yield* fileSystem.exists(directory).pipe(
      Effect.mapError((error) => refused(`${directory} cannot be read: ${error.message}`))
    )
    if (used) return yield* refused(`${directory} is there already, from an earlier run: give a new folder`)
  }
  const served = yield* fileSystem.readFile(files.list).pipe(
    Effect.mapError((error) => refused(`${files.list} cannot be read: ${error.message}`))
  )
  const archive = yield* measured(files.archive)
  const { origin } = yield* loopback({
    [listPath]: { type: "application/json", body: served },
    [archivePath]: { type: "application/octet-stream", file: files.archive }
  })
  const address = yield* Schema.decodeUnknownEffect(ReleaseList.ReleaseListUrl)(`${origin}${listPath}`).pipe(
    Effect.mapError((error) => refused(`The list's address on 127.0.0.1 cannot be read: ${error.message}`))
  )
  const listUrl = new URL(address)
  const runnable = yield* SessionPool.runnableBuilds().pipe(
    Effect.mapError((error) => refused(BrowserBuilds.ownLibraryUnreadable(error)))
  )
  const { list } = yield* VerifiedLists.readNewer(address).pipe(
    Effect.provide(Storage.layer(stateDirectory)),
    Effect.mapError((error) =>
      refused(
        error._tag === "ReleaseUnavailable"
          ? `The draft's list is refused, as xrio browser install refuses it: ${error.reason}`
          : `The state directory ${stateDirectory} cannot keep the list: ${keepingProblem(error)}`
      )
    )
  )
  const newest = list.builds[0]
  if (newest === undefined) return yield* refused("The draft's list names no build")
  const { version } = newest
  if (!ReleaseList.runs(runnable, version)) {
    return yield* refused(`The draft's newest build, Xrio Browser ${version}, is not one this checkout is made to run`)
  }
  if (!Object.hasOwn(newest.downloads, platform)) {
    return yield* refused(`The draft's newest build, Xrio Browser ${version}, has no download for ${platform}`)
  }
  // The pin a release's package writes from this list: its newest build's identifier and SHA-256 for the platform.
  const pinned = decodePinned(newest.downloads[platform])
  if (Result.isFailure(pinned)) {
    return yield* refused(`The draft's download for ${platform} cannot be read: ${pinned.failure.message}`)
  }
  const { download } = yield* PinnedBuild.downloadIn(list, listUrl, version, pinned.success, platform).pipe(
    Effect.mapError((error) => refused(`Xrio Browser ${version} cannot be installed: ${error.reason}`))
  )
  if (archive.size !== download.size) {
    return yield* refused(
      `${files.archive} is ${archive.size} bytes long, where the draft's list gives ${download.size}`
    )
  }
  if (archive.sha256 !== download.sha256) {
    return yield* refused(`${files.archive} has another SHA-256 than the draft's list gives`)
  }
  const done = yield* BrowserBuilds.install(
    browserDirectory,
    version,
    // The archive the caller downloaded from the draft, in place of the release's public address, which does not serve a draft.
    { download, url: new URL(archivePath, origin) },
    listUrl,
    runnable,
    {
      keeps: (installed) => PinnedBuild.isPinned(installed, version, pinned.success),
      running: false
    }
  ).pipe(
    Effect.mapError((error) =>
      refused(error._tag === "BuildLibraryRefused" ? error.messageForInstaller : error.message)
    )
  )
  return { version, executablePath: done.executablePath }
}, Effect.scoped)

/** The page the Session reads, and the words it must give back. */
const pageText = "The draft's build read this page."
const page = `<!DOCTYPE html><title>Draft</title><h1>Draft</h1><p>${pageText}</p>`

/** The `xrio` command of this checkout, run from its source. */
const xrioMain = fileURLToPath(new URL("../src/main.ts", import.meta.url))

/**
 * Runs `xrio fetch` from this checkout's source on a page served on
 * 127.0.0.1, in headless Mode, so that its Engine starts a Session from the
 * build the browser directory of `folder` makes the default: no setting names
 * a browser, and no setting of this machine's own is read. Its Exit IP lookup
 * is answered on 127.0.0.1 too, so that nothing it asks leaves the machine,
 * and its location database is one with no records, which places no address;
 * these and an empty config file are written in a temporary folder of their
 * own, not in `folder`, whose files of those names are left as they are. The
 * Engine runs in the command's own process (`--in-process`), so that none is
 * left running once it ends. Refused unless the page is read, with its status
 * 200 and Verdict `ok`.
 */
export const sessionFrom = Effect.fn("DraftInstall.sessionFrom")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { browserDirectory, stateDirectory } = foldersIn(folder)
  const own = yield* fileSystem.makeTempDirectoryScoped().pipe(
    Effect.mapError((error) => refused(`No folder for the Session's files can be made: ${error.message}`))
  )
  const config = join(own, "xrio.yaml")
  const database = join(own, "location.mmdb")
  yield* Effect.all([fileSystem.writeFileString(config, ""), fileSystem.writeFile(database, maxMindDb([]))]).pipe(
    Effect.mapError((error) => refused(`The Session's files cannot be written in ${own}: ${error.message}`))
  )
  const { origin } = yield* loopback({
    "/page": { type: "text/html", body: page },
    "/trace": { type: "text/plain", body: "ip=93.184.216.34\nloc=de\n" }
  })
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] =>
      !entry[0].startsWith("XRIO_") && entry[1] !== undefined
    )
  )
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [
      xrioMain,
      "fetch",
      `${origin}/page`,
      "--in-process",
      "--json",
      "--mode",
      "headless",
      "--browser-directory",
      browserDirectory,
      "--state-directory",
      stateDirectory,
      "--location-database",
      database,
      "--allow",
      "127.0.0.1",
      "--echo-endpoint",
      `${origin}/trace`
    ], {
      stdin: "ignore",
      env: { ...env, XRIO_CONFIG: config, XRIO_RELEASE_CHECK: "false" },
      extendEnv: false
    })
  ).pipe(Effect.mapError((error) => refused(`xrio fetch could not start: ${error.message}`)))
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
      handle.exitCode
    ],
    { concurrency: 3 }
  ).pipe(Effect.mapError((error) => refused(`xrio fetch could not be read: ${error.message}`)))
  if (exitCode !== 0) {
    return yield* refused(`xrio fetch exited with ${exitCode}: ${stdout.trim()} ${stderr.trim()}`.trim())
  }
  const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(stdout.trim()).pipe(
    Effect.mapError((error) => refused(`xrio fetch wrote no Fetch's result: ${error.message}`))
  )
  const { meta } = response
  if (meta.status !== 200 || meta.verdict !== "ok" || !(response.data.markdown ?? "").includes(pageText)) {
    return yield* refused(
      `The Session did not read the page: status ${meta.status}, Verdict ${meta.verdict}, in ${meta.mode} Mode`
    )
  }
  return response
}, Effect.scoped)

const run = Effect.fn("installDraft")(function*(input: {
  readonly platform: string
  readonly folder: string
  readonly list: string
  readonly archive: string
}) {
  const { executablePath, version } = yield* installDraft(input)
  yield* Console.log(`Installed Xrio Browser ${version}, the draft's build for ${input.platform}, at ${executablePath}`)
  const { meta } = yield* sessionFrom(input.folder)
  yield* Console.log(
    `A Session started from it read a page on 127.0.0.1: status ${meta.status}, Verdict ${meta.verdict}`
  )
})

const command = Command.make("install-draft", {
  platform: Flag.String("platform").pipe(
    Flag.withDescription("The platform the archive is for, as the list names it, such as win32-x64: this machine's")
  ),
  folder: Flag.String("folder").pipe(
    Flag.withDescription("A folder for the browser directory and the state directory, made where it is missing")
  ),
  list: Argument.String("list").pipe(
    Argument.withDescription("The draft's release list as it is served, signed: its release-list.json")
  ),
  archive: Argument.String("archive").pipe(Argument.withDescription("The draft's archive for the platform"))
}, run)

/**
 * Runs the command as `process.argv` gives it, trusting this checkout's
 * keys: a refusal is printed, and the process exits 1.
 */
export const main = () =>
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.catchTag("DraftRefused", (error) =>
      Effect.andThen(
        Console.error(`install-draft: ${error.message}`),
        Effect.sync(() => {
          process.exitCode = 1
        })
      )),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
  )
