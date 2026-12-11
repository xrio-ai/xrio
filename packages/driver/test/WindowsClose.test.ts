// SPDX-License-Identifier: AGPL-3.0-only
// A launched browser's close on Windows, where nothing ends a browser's child
// processes once it has exited: the close waits for those it listed, after
// the spawner's release and before the removal of the launch's directory,
// asking Windows of each with no file read.
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Logger, References } from "effect"
import { dirname } from "node:path"
import * as Browser from "../src/Browser.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as Launcher from "./Launcher.ts"
import { buildStandInsFirst, standInBrowser } from "./StandInBrowser.ts"

buildStandInsFirst()

const options: Browser.LaunchOptions = {
  executablePath: "",
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
}

/** The warning `childProcessesEnded` gives for a child still running at the end of its wait. */
const childrenLeft = "Child processes of the browser were still running after it ended"

/** The warning the removal of a launch's own directory gives when it fails. */
const removalFailed = "Could not remove the launch's directory"

/**
 * Launches the browser at `executablePath` and closes it, keeping the
 * messages of what it logged, in a `LOCALAPPDATA` of the case's own
 * (`Launcher.ownLocalAppData`). Gives its user data directory and those
 * messages.
 */
const launchAndClose = Effect.fn("launchAndClose")(function*(executablePath: string) {
  yield* Launcher.ownLocalAppData()
  const logged: Array<string> = []
  const logger = Logger.make((entry) => void logged.push(String(entry.message)))
  const { userDataDir } = yield* Effect.scoped(Browser.launch({ ...options, executablePath })).pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.provideService(References.MinimumLogLevel, "All")
  )
  return { userDataDir, logged }
})

layer(NodeServices.layer, { excludeTestServices: true })("a browser's close on Windows", (it) => {
  // The child, listed, runs in the user data directory for 2 s past the
  // browser's exit, which keeps Windows from removing it, as a file it kept
  // open there would. Without the wait for it, the removal is refused.
  it.effect.skipIf(process.platform !== "win32")(
    "waits for a listed child that holds the profile after the browser's exit, then removes the directory at once",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { userDataDir, logged } = yield* launchAndClose(yield* standInBrowser(0, 300, 2_000))
        assert.strictEqual(
          yield* fileSystem.readFileString(dirname(userDataDir)),
          UserDataDir.placeholderText,
          "its launch's directory is removed, a placeholder in its place"
        )
        for (const warning of [childrenLeft, removalFailed]) assert.notInclude(logged, warning)
      }),
    { timeout: 30_000 }
  )

  // A browser that never exits once asked to close is killed by the
  // spawner's release, with its child, which taskkill.exe reaches through the
  // browser while it runs. Waited for before that release, the child would
  // still be running at the end of the wait.
  it.effect.skipIf(process.platform !== "win32")(
    "waits for the children after the spawner's release, which ends a browser that never exits with its child",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { userDataDir, logged } = yield* launchAndClose(yield* standInBrowser(0, "ignoresClose", 60_000))
        assert.strictEqual(
          yield* fileSystem.readFileString(dirname(userDataDir)),
          UserDataDir.placeholderText,
          "its launch's directory is removed, a placeholder in its place"
        )
        assert.notInclude(logged, childrenLeft)
      }),
    { timeout: 30_000 }
  )

  // A file system whose reads of `/proc` never answer, as a stalled read
  // would: the wait for the children asks Windows of each process, and reads
  // no file, so it sees the child end within its time. A wait that read one
  // would stall until its time ran out, and warn of the child as running.
  it.effect.skipIf(process.platform !== "win32")(
    "waits for the children without reading /proc through the file system it is given",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const stalling: FileSystem.FileSystem = {
          ...fileSystem,
          readFileString: (path, encoding) =>
            path.startsWith("/proc/") ? Effect.never : fileSystem.readFileString(path, encoding)
        }
        const { userDataDir, logged } = yield* launchAndClose(yield* standInBrowser(0, 300, 1_000)).pipe(
          Effect.provideService(FileSystem.FileSystem, stalling)
        )
        assert.strictEqual(
          yield* fileSystem.readFileString(dirname(userDataDir)),
          UserDataDir.placeholderText,
          "its launch's directory is removed, a placeholder in its place"
        )
        assert.notInclude(logged, childrenLeft)
      }),
    { timeout: 30_000 }
  )
})
