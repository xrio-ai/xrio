// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Option, References, Schedule, Scope, Stream } from "effect"
import { closeSync, openSync, readSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import { makeTestServer } from "./TestServer.ts"

const executablePath = process.env["XRIO_BROWSER_PATH"]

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
  Effect.runSync(
    Browser.temporaryEnvironment(join(tmpdir(), "xrio-browser-XXXXXX", "tmp"), "linux").pipe(
      Effect.provideService(References.MinimumLogLevel, "None")
    )
  ).TMPDIR !== undefined

/** What `/download` serves, and so what its download's first file starts with. */
const payload = "a,b\n1,2\n"

/** Whether the file open at `descriptor` starts with `payload`. */
const holdsDownload = (descriptor: number) => {
  const bytes = Buffer.alloc(payload.length)
  return readSync(descriptor, bytes, 0, bytes.length, 0) === bytes.length && bytes.toString() === payload
}

/**
 * Watches `directories`, and with `recursive` every directory under them,
 * until the scope closes, holding open each temporary file Chromium creates
 * there, so that its bytes stay readable after Chromium deletes it.
 * Chromium's atomic writes use the same names, so a file's bytes, not its
 * name, tell a download's first file. `found` waits until one holds the
 * download's bytes, and gives the paths of those that do.
 */
const watchFirstFiles = Effect.fn("Downloads.watchFirstFiles")(function*(
  directories: ReadonlyArray<string>,
  recursive: boolean
) {
  const created: Array<{ readonly path: string; readonly descriptor: number }> = []
  // Added first, so it runs last, once the watchers have closed.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const { descriptor } of created) closeSync(descriptor)
    })
  )
  yield* Effect.forEach(directories, (watched) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        watch(watched, { recursive }, (_event, name) => {
          const path = join(watched, name ?? "")
          if (!basename(path).startsWith(".org.chromium.Chromium.")) return
          try {
            created.push({ path, descriptor: openSync(path, "r") })
          } catch {
            // A rename notification can arrive after the file is gone.
          }
        }).on("error", () => {
          // A recursive watch can fail on an entry renamed away before it is
          // read, as Chromium's atomic writes are; `found` still times out if
          // the download's file is never seen.
        })
      ),
      (watcher) => Effect.sync(() => watcher.close())
    ))
  const found = Effect.sync(() => created.filter(({ descriptor }) => holdsDownload(descriptor))).pipe(
    Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (files) => files.length > 0 }),
    Effect.timeout("10 seconds"),
    Effect.map((files) => files.map(({ path }) => path))
  )
  return { found }
})

layer(NodeServices.layer, { excludeTestServices: true })("Downloads", (it) => {
  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "keeps download destinations inside the browser's directory",
    () =>
      Effect.gen(function*() {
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
  // case has nothing to check.
  it.effect.skipIf(
    executablePath === undefined || process.platform !== "linux" || process.getuid?.() === 0 || !launchTemporaryFits()
  )(
    "keeps a download's first file in the launch's directory when its Session's storage cannot take it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // The temporary directory the launch inherits, where Chromium would
        // otherwise create the file.
        const inherited = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-download-tmp-" })
        const server = yield* makeTestServer
        const browser = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: { ...Browser.environmentFrom(process.env), TMPDIR: inherited }
        })
        const context = yield* BrowserContext.make(browser.connection)
        const page = yield* Page.open(context)
        // Read-only, standing for a destination that cannot take the file,
        // until the test ends, so that the Session's cleanup can remove it.
        const directory = `${browser.userDataDir}/Xrio Sessions/${context.id}`
        yield* Effect.acquireRelease(
          fileSystem.chmod(directory, 0o500),
          () => Effect.ignore(fileSystem.chmod(directory, 0o700))
        )
        const launchDirectory = dirname(browser.userDataDir)
        const firstFiles = yield* watchFirstFiles([inherited, launchDirectory], true)
        const canceled = yield* download(
          page,
          Page.navigate(page, `${server.origin}/download`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
        )
        assert.strictEqual(canceled.state, "canceled")
        const found = yield* firstFiles.found
        assert.deepStrictEqual(
          [...new Set(found.map((path) => dirname(path)))],
          [join(launchDirectory, "tmp")],
          found.join(", ")
        )
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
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
        const firstFiles = yield* watchFirstFiles([directory], false)
        const canceled = yield* download(
          page,
          Page.navigate(page, `${server.origin}/download`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
        )
        assert.strictEqual(canceled.state, "canceled")
        // The native delegate chooses the initial file before the save prompt.
        // Observing its creation here checks the real Session preference.
        yield* firstFiles.found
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
