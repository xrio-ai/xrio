// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Option, References, Schedule, Scope, Stream } from "effect"
import { closeSync, openSync, readSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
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
 * Whether a launch here gives the browser its own temporary directory, asked
 * of a launch directory's name alone, without the warning a launch logs.
 */
const launchTemporaryFits = () =>
  Object.keys(Effect.runSync(
    Browser.temporaryEnvironment(join(tmpdir(), "xrio-browser-XXXXXX", "tmp")).pipe(
      Effect.provideService(References.MinimumLogLevel, "None")
    )
  )).length > 0

/** What `/download` serves, and so what its download's first file starts with. */
const payload = "a,b\n1,2\n"

/** Whether the file open at `descriptor` starts with `payload`. */
const holdsDownload = (descriptor: number) => {
  const bytes = Buffer.alloc(payload.length)
  return readSync(descriptor, bytes, 0, bytes.length, 0) === bytes.length && bytes.toString() === payload
}

/**
 * The name Chromium gives a temporary file it creates in a directory
 * (`base::CreateTemporaryFileInDir`): its own name, hidden, and six
 * characters.
 */
const temporaryName = /^\.org\.chromium\.Chromium\.[A-Za-z0-9]{6}$/u

/** A temporary file of Chromium's whose creation a watch saw, held open where it was still there. */
interface Created {
  readonly path: string
  readonly descriptor: number | undefined
}

/** What `watchFirstFiles` gives: the directories it watches, and the files created there since a mark. */
interface FirstFiles {
  readonly directories: ReadonlyArray<string>
  /** How many files the watches have seen created so far, to give `createdSince`. */
  readonly mark: Effect.Effect<number>
  /**
   * The paths of the files created since `mark` but for those whose bytes
   * were read and are not the download's, waiting up to a second for one.
   */
  readonly createdSince: (mark: number) => Effect.Effect<ReadonlyArray<string>>
}

/**
 * Watches `directories`, not those under them, until the scope closes, for
 * the temporary files Chromium creates there, holding open each that is still
 * there when its event is read, so that its bytes stay readable after
 * Chromium deletes it. A download's first file lives for milliseconds. On a
 * busy Mac the event for it came in every download, naming the directory it
 * was created in, but the file was often gone before the event was read: in
 * 20 of 23 downloads beside ten busy processes, and in 2 of 4 without them.
 * So a file is counted by its event, and its bytes are read where it could
 * still be opened: one whose bytes are not the download's is another file of
 * Chromium's, as an atomic write, which takes the same names, and is not
 * counted. One gone before its event was read is counted by its name and
 * when it came. In a browser's temporary directory that is a download's:
 * Chromium's atomic writes go beside the file they write. In a Session's
 * storage, an atomic write there during the same download, gone before its
 * event was read, would be counted too. A recursive watch on Linux starts
 * watching the directories under its own only some time after it returns,
 * and the first file can come and go before then, so each directory is
 * watched itself.
 */
const watchFirstFiles = Effect.fn("Downloads.watchFirstFiles")(function*(directories: ReadonlyArray<string>) {
  const created: Array<Created> = []
  // Added first, so it runs last, once the watchers have closed.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { descriptor } of created) {
        if (descriptor !== undefined) closeSync(descriptor)
      }
    })
  )
  yield* Effect.forEach(directories, (watched) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        watch(watched, (_event, name) => {
          if (name === null || !temporaryName.test(name)) return
          const path = join(watched, name)
          // A file's creation and its deletion can each give an event.
          if (created.some((file) => file.path === path)) return
          try {
            created.push({ path, descriptor: openSync(path, "r") })
          } catch {
            // Gone already: its event still says where it was created.
            created.push({ path, descriptor: undefined })
          }
        }).on("error", () => {
          // No error is expected from watching a directory itself; this keeps
          // one from failing the file, and `downloadUntilFirstFileSeen` still
          // fails if the download's first file is never seen.
        })
      ),
      (watcher) => Effect.sync(() => watcher.close())
    ))
  const createdSince = (mark: number) =>
    Effect.sync(() =>
      created.slice(mark).filter(({ descriptor }) => descriptor === undefined || holdsDownload(descriptor))
    ).pipe(
      Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (files) => files.length > 0 }),
      Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed([]) }),
      Effect.map((files) => files.map(({ path }) => path))
    )
  return { directories, mark: Effect.sync(() => created.length), createdSince } satisfies FirstFiles
})

/** How many downloads `downloadUntilFirstFileSeen` tries before it fails. */
const firstFileDownloads = 5

/**
 * Downloads `/download` of `origin` on `page`, which the browser cancels, until
 * `firstFiles` sees the download's first file created, up to
 * `firstFileDownloads` times, and gives the paths of the files it saw created
 * during the download that did. Misses in every download almost always mean
 * that no first file was created in the watched `directories`.
 */
const downloadUntilFirstFileSeen = Effect.fn("Downloads.downloadUntilFirstFileSeen")(function*(
  page: Page.Page,
  origin: string,
  firstFiles: FirstFiles
) {
  for (let attempt = 1; attempt <= firstFileDownloads; attempt++) {
    const mark = yield* firstFiles.mark
    const canceled = yield* download(
      page,
      Page.navigate(page, `${origin}/download`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
    )
    assert.strictEqual(canceled.state, "canceled")
    const seen = yield* firstFiles.createdSince(mark)
    if (seen.length > 0) return seen
  }
  return assert.fail(
    `In ${firstFileDownloads} downloads, no first file was seen created in ${firstFiles.directories.join(" or ")}`
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Downloads", (it) => {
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
        const seen = yield* Effect.scoped(Effect.gen(function*() {
          const firstFiles = yield* watchFirstFiles([inherited, join(launchDirectory, "tmp")])
          return yield* downloadUntilFirstFileSeen(page, server.origin, firstFiles)
        }))
        assert.deepStrictEqual(
          [...new Set(seen.map((path) => dirname(path)))],
          [join(launchDirectory, "tmp")],
          seen.join(", ")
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
        const firstFiles = yield* watchFirstFiles([directory])
        // The native delegate chooses the initial file before the save prompt,
        // which cancels the download in headless Mode. Observing its creation
        // here checks the real Session preference.
        yield* downloadUntilFirstFileSeen(page, server.origin, firstFiles)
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
