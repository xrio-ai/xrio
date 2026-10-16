// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Option, Schedule, Scope, Stream } from "effect"
import { closeSync, openSync, readSync, watch } from "node:fs"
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
    if (Option.isSome(bytes) && Buffer.from(bytes.value).includes("a,b\n1,2\n")) return true
  }
  return false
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
        const temporaryFiles: Array<number> = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            watch(directory, (_event, name) => {
              if (name?.startsWith(".org.chromium.Chromium.")) {
                try {
                  // Holding the descriptor lets the test read the bytes even
                  // after Chrome cancels and unlinks its temporary file.
                  temporaryFiles.push(openSync(`${directory}/${name}`, "r"))
                } catch {
                  // A rename notification can arrive after the file is gone.
                }
              }
            })
          ),
          (watcher) =>
            Effect.sync(() => {
              watcher.close()
              for (const descriptor of temporaryFiles) closeSync(descriptor)
            })
        )
        const canceled = yield* download(
          page,
          Page.navigate(page, `${server.origin}/download`, { maxWait: "10 seconds" }).pipe(Effect.ignore)
        )
        assert.strictEqual(canceled.state, "canceled")
        // The native delegate chooses the initial file before the save prompt.
        // Observing its creation here checks the real Session preference.
        yield* Effect.sync(() =>
          temporaryFiles.some((descriptor) => {
            const bytes = Buffer.alloc(8)
            return readSync(descriptor, bytes, 0, bytes.length, 0) === bytes.length && bytes.toString() === "a,b\n1,2\n"
          })
        ).pipe(
          Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (found) => found }),
          Effect.timeout("10 seconds")
        )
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
        assert.strictEqual(yield* fileSystem.readFileString(`${directory}/data.csv`), "a,b\n1,2\n")
        yield* Scope.close(downloadScope, Exit.void)
        const removed = yield* fileSystem.stat(directory).pipe(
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
