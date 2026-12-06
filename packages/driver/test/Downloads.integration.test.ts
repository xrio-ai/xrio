// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Option, Schedule, Schema, Scope, Stream } from "effect"
import { closeSync, readSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Worker } from "node:worker_threads"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import { makeTestServer } from "./TestServer.ts"
import { isXrioBrowser } from "./XrioBrowser.ts"

const executablePath = process.env["XRIO_BROWSER_PATH"]

/** Whether the browser is Xrio Browser, asked on Linux and macOS, where the cases of what only it does run. */
const xrioBrowser = (process.platform === "linux" || process.platform === "darwin") && (await isXrioBrowser())

/** Waits for the triggered download, ignoring terminal updates from earlier ones. */
const download = Effect.fn("Downloads.download")(function*(page: Page.Page, trigger: Effect.Effect<unknown, unknown>) {
  const beginning = yield* page.listen("Page.downloadWillBegin")
  const progress = yield* page.listen("Page.downloadProgress")
  yield* trigger
  const started = yield* beginning.pipe(Stream.runHead)
  if (Option.isNone(started)) return yield* Effect.die("The download did not start")
  const finished = yield* progress.pipe(
    Stream.filter((event) => event.guid === started.value.guid && event.state !== "inProgress"),
    Stream.runHead
  )
  if (Option.isNone(finished)) return yield* Effect.die("The download did not finish")
  return finished.value
}, Effect.timeout("10 seconds"))

/** Finds download bytes even after their Session directory has been renamed for deletion. */
const containsDownload = Effect.fn("Downloads.containsDownload")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  for (const entry of yield* fileSystem.readDirectory(directory, { recursive: true })) {
    const path = `${directory}/${entry}`
    const info = yield* fileSystem.stat(path).pipe(Effect.option)
    if (Option.isNone(info) || info.value.type !== "File") continue
    const bytes = yield* fileSystem.readFile(path).pipe(Effect.option)
    if (Option.isSome(bytes) && Buffer.from(bytes.value).includes(payload)) return true
  }
  return false
})

/**
 * Whether this host's temporary directory leaves a launch's own room for the
 * socket Chromium's ProcessSingleton makes in it, by Chromium's limits: 107
 * bytes with `/org.chromium.Chromium.XXXXXX/SingletonSocket` on Linux, and on
 * macOS 253 with the longest bundle identifier of Xrio Browser's, Chrome's and
 * Chrome for Testing's. Asked of the host and not of
 * `Browser.temporaryEnvironment`, so that a launch that gives the browser no
 * temporary directory of its own fails the case instead of skipping it.
 */
const launchTemporaryFits = () => {
  const room = process.platform === "darwin"
    ? 253 - "/com.google.chrome.for.testing.XXXXXX/SingletonSocket".length
    : 107 - "/org.chromium.Chromium.XXXXXX/SingletonSocket".length
  return Buffer.byteLength(join(tmpdir(), "xrio-browser-XXXXXX", "tmp")) <= room
}

/** What `/download` serves, and so what its download's first file starts with. */
const payload = "a,b\n1,2\n"

/** Whether the file open at `descriptor` starts with `payload`. */
const holdsDownload = (descriptor: number) => {
  const bytes = Buffer.alloc(payload.length)
  return readSync(descriptor, bytes, 0, bytes.length, 0) === bytes.length && bytes.toString() === payload
}

/** What `TemporaryFilesWorker.ts` posts for a file it found and opened. */
const FoundFile = Schema.Struct({ path: Schema.String, descriptor: Schema.Number })

/**
 * Watches `directories`, not those under them, until the scope closes, with
 * `TemporaryFilesWorker.ts`, which opens each temporary file Chromium creates
 * there, so that its bytes stay readable after Chromium deletes it, and holds
 * it open. Chromium's atomic writes take the same names, so a file's bytes,
 * not its name, tell a download's first file. `held` gives the paths of those
 * that hold the download's bytes, waiting up to a second for one. Ready once
 * the worker has listed every directory.
 */
const watchFirstFiles = Effect.fn("Downloads.watchFirstFiles")(function*(directories: ReadonlyArray<string>) {
  const found: Array<typeof FoundFile.Type> = []
  // Added before the worker, so it runs once the worker has ended and posts
  // nothing more. The worker does not track what it opens, so each descriptor
  // is closed here and only here: a worker that tracked them would close them
  // again at its end, and with them any file that took the same number since.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { descriptor } of found) closeSync(descriptor)
    })
  )
  yield* Effect.acquireRelease(
    Effect.callback<Worker>((resume) => {
      const worker = new Worker(new URL("TemporaryFilesWorker.ts", import.meta.url), {
        workerData: directories,
        trackUnmanagedFds: false
      })
      worker.on("message", (message: unknown) => {
        if (message === "listed") resume(Effect.succeed(worker))
        else if (Schema.is(FoundFile)(message)) found.push(message)
      })
      worker.once("error", (error) => resume(Effect.die(error)))
    }),
    (worker) => Effect.promise(() => worker.terminate())
  )
  const held = Effect.sync(() => found.filter(({ descriptor }) => holdsDownload(descriptor))).pipe(
    Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (files) => files.length > 0 }),
    Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed([]) }),
    Effect.map((files) => files.map(({ path }) => path))
  )
  return { directories, held }
})

/** How many downloads `downloadUntilFirstFileHeld` tries before it fails. */
const firstFileDownloads = 5

/**
 * Downloads `/download` of `origin` on `page`, which the browser cancels, until
 * `firstFiles` holds the download's first file, up to `firstFileDownloads`
 * times, and gives the paths of the files held. Chromium deletes the file
 * within milliseconds of creating it, and on a busy machine it can be gone
 * before the worker opens it. Misses in every download almost always mean
 * that no first file was created in the watched `directories`.
 */
const downloadUntilFirstFileHeld = Effect.fn("Downloads.downloadUntilFirstFileHeld")(function*(
  page: Page.Page,
  origin: string,
  firstFiles: { readonly directories: ReadonlyArray<string>; readonly held: Effect.Effect<ReadonlyArray<string>> }
) {
  for (let attempt = 1; attempt <= firstFileDownloads; attempt++) {
    const canceled = yield* download(
      page,
      Page.navigate(page, `${origin}/download`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
    )
    assert.strictEqual(canceled.state, "canceled")
    const held = yield* firstFiles.held
    if (held.length > 0) return held
  }
  return assert.fail(
    `In ${firstFileDownloads} downloads, no first file was held in ${firstFiles.directories.join(" or ")}`
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Downloads", (it) => {
  // The watcher's own case, with no browser. Its finalizer closes each
  // descriptor after the worker has ended, so a worker that also closed them
  // at its end would make that close fail with EBADF, and the case with it.
  it.effect("closes each file the watcher held once, itself, after its worker has ended", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-first-files-" })
      const file = join(directory, ".org.chromium.Chromium.a1B2c3")
      const held = yield* Effect.scoped(Effect.gen(function*() {
        const firstFiles = yield* watchFirstFiles([directory])
        yield* fileSystem.writeFileString(file, payload)
        return yield* firstFiles.held
      }))
      assert.deepStrictEqual(held, [file])
    }))

  it.effect.skipIf(executablePath === undefined)(
    "keeps download destinations inside the browser's directory",
    (test) =>
      Effect.gen(function*() {
        // The case gives the browser a home of its own and watches its
        // Downloads folder. Chromium's `GetUserDownloadsDirectory` asks
        // Foundation for that folder on macOS, which answers from the user's
        // account whatever HOME says, and the shell's known folder on Windows,
        // which does the same.
        test.skip(
          process.platform !== "linux",
          "the browser takes its Downloads folder from HOME on Linux alone; elsewhere it takes the user account's, which no test changes"
        )
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-download-home-" })
        const server = yield* makeTestServer
        const browserScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(browserScope, Exit.void))
        const browser = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: {
            ...Browser.environmentFrom(process.env),
            HOME: home,
            XDG_CONFIG_HOME: `${home}/.config`
          }
        }).pipe(Scope.provide(browserScope))
        for (const route of ["/download", "/script-download"]) {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Page.open(yield* BrowserContext.make(browser.connection))
            const progress = yield* page.listen("Page.downloadProgress")
            yield* Page.navigate(page, `${server.origin}${route}`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
            const finished = yield* progress.pipe(
              Stream.filter((event) => event.state !== "inProgress"),
              Stream.runHead,
              Effect.timeout("10 seconds")
            )
            assert.isTrue(Option.isSome(finished))
            if (Option.isSome(finished)) assert.strictEqual(finished.value.state, "canceled")
          }))
          assert.isFalse(yield* fileSystem.exists(`${home}/Downloads`), route)
        }
        yield* Scope.close(browserScope, Exit.void)
        assert.isFalse(yield* fileSystem.exists(`${home}/Downloads`))
        assert.isFalse(yield* fileSystem.exists(browser.userDataDir))
      })
  )

  // As their owner, the browser's processes cannot write in a directory made
  // read-only; as root they could. Where this process's temporary directory
  // is too long for the launch's to take the browser's socket, the browser
  // keeps the inherited one, as `Browser.temporaryEnvironment` says, and the
  // case has nothing to check. On Linux and macOS, where the launch gives the
  // browser a temporary directory of its own, and in Xrio Browser alone, which
  // keeps a Session's storage, and its downloads, in a directory of the
  // Session's own: Chrome keeps a Session's storage in memory and writes its
  // downloads to the browser's Downloads directory.
  it.effect.skipIf(!xrioBrowser || process.getuid?.() === 0)(
    "keeps a download's first file in the launch's directory when its Session's storage cannot take it, and removes it with the launch",
    (test) =>
      Effect.gen(function*() {
        test.skip(
          !launchTemporaryFits(),
          "this process's temporary directory is too long for the launch's to take the browser's socket"
        )
        const fileSystem = yield* FileSystem.FileSystem
        // The temporary directory the launch inherits, where Chromium would
        // otherwise create the file, given in the variable each system's
        // Chromium reads.
        const inherited = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-download-tmp-" })
        const server = yield* makeTestServer
        const browserScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(browserScope, Exit.void))
        const browser = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: { ...Browser.environmentFrom(process.env), TMPDIR: inherited, MAC_CHROMIUM_TMPDIR: inherited }
        }).pipe(Scope.provide(browserScope))
        const context = yield* BrowserContext.make(browser.connection).pipe(Scope.provide(browserScope))
        const page = yield* Page.open(context).pipe(Scope.provide(browserScope))
        // Read-only, standing for a destination that cannot take the file,
        // until the browser closes, so that the Session's cleanup can remove it.
        const directory = `${browser.userDataDir}/Xrio Sessions/${context.id}`
        yield* Effect.acquireRelease(
          fileSystem.chmod(directory, 0o500),
          () => Effect.ignore(fileSystem.chmod(directory, 0o700))
        ).pipe(Scope.provide(browserScope))
        const launchDirectory = dirname(browser.userDataDir)
        const held = yield* Effect.scoped(Effect.gen(function*() {
          const firstFiles = yield* watchFirstFiles([inherited, join(launchDirectory, "tmp")])
          return yield* downloadUntilFirstFileHeld(page, server.origin, firstFiles)
        }))
        assert.deepStrictEqual(
          [...new Set(held.map((path) => dirname(path)))],
          [join(launchDirectory, "tmp")],
          held.join(", ")
        )
        yield* Scope.close(browserScope, Exit.void)
        assert.isFalse(yield* fileSystem.exists(launchDirectory))
      })
  )

  // In Xrio Browser alone, which keeps a Session's downloads in its storage.
  it.effect.skipIf(!xrioBrowser)(
    "removes a completed download with its Session while another Session stays open",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const server = yield* makeTestServer
        const browser = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: Browser.environmentFrom(process.env)
        })
        const other = yield* BrowserContext.make(browser.connection)
        const downloadScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(downloadScope, Exit.void))
        const context = yield* BrowserContext.make(browser.connection).pipe(Scope.provide(downloadScope))
        const page = yield* Page.open(context).pipe(Scope.provide(downloadScope))
        const directory = `${browser.userDataDir}/Xrio Sessions/${context.id}`
        yield* Page.navigate(page, server.origin, { maxWait: "10 seconds" })
        assert.isTrue(yield* fileSystem.exists(directory))
        // The native delegate chooses the initial file before the save prompt,
        // which cancels the download in headless Mode. Observing its creation
        // here checks the real Session preference.
        yield* Effect.scoped(Effect.gen(function*() {
          const firstFiles = yield* watchFirstFiles([directory])
          yield* downloadUntilFirstFileHeld(page, server.origin, firstFiles)
        }))
        // Chrome's off-the-record save prompt cancels in headless Mode. Allow
        // this test download at the native destination checked above, so its
        // completed file exercises the Session's existing cleanup too.
        yield* browser.connection.send("Browser.setDownloadBehavior", {
          browserContextId: context.id,
          behavior: "allow",
          downloadPath: directory
        })
        const finished = yield* download(
          page,
          Page.navigate(page, `${server.origin}/download`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
        )
        assert.strictEqual(finished.state, "completed", JSON.stringify(finished))
        assert.strictEqual(yield* fileSystem.readFileString(`${directory}/data.csv`), payload)
        yield* Scope.close(downloadScope, Exit.void)
        const removed = yield* fileSystem.stat(directory).pipe(
          // Cleanup renames the directory aside before it puts a file in its
          // place, so for a moment nothing is there.
          Effect.retry({
            while: (error) => error.reason._tag === "NotFound",
            schedule: Schedule.spaced("20 millis")
          }),
          Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (info) => info.type === "File" }),
          Effect.timeout("10 seconds")
        )
        assert.strictEqual(removed.type, "File")
        yield* containsDownload(browser.userDataDir).pipe(
          // Cleanup can delete a directory during the recursive scan.
          Effect.retry({
            while: (error) => error.reason._tag === "NotFound",
            schedule: Schedule.spaced("20 millis")
          }),
          Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (contains) => !contains }),
          Effect.timeout("10 seconds")
        )
        assert.isTrue(yield* fileSystem.exists(browser.userDataDir))
        yield* Page.open(other)
      })
  )
})
