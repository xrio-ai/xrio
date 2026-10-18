// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Schedule, Scope } from "effect"
import * as Browser from "../src/Browser.ts"
import * as Launcher from "./Launcher.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/**
 * Whether the browser writes crash dumps. An ASan build, as
 * `browser/tools/run-asan.sh` starts it, writes none: Crashpad fails to
 * snapshot the renderer that asks for one ("thread ID 1 not found in
 * process"). Release and DCHECK builds write them, so both still run the case.
 */
const writesCrashDumps = process.env["XRIO_BROWSER_VARIANT"] !== "asan"

const options = (path: string): Browser.LaunchOptions => ({
  executablePath: path,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

layer(NodeServices.layer, { excludeTestServices: true })("Browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "starts, answers, and closes itself with its scope",
    () =>
      Effect.gen(function*() {
        const scope = yield* Scope.make()
        const browser = yield* Browser.launch(options(executablePath ?? "")).pipe(Scope.provide(scope))
        assert.match(browser.version.product, /^Chrome\/\d+\./)
        assert.strictEqual(browser.version.protocolVersion, "1.3")

        // Closing the scope asks the browser to close and gives it 5 seconds to
        // close its end of the connection, then closes the driver's end and
        // kills it, so the connection tells whether the browser closed itself.
        // Nothing is timed: the browser's process ends once its profile is
        // synced to disk, which on a host busy writing waits seconds.
        yield* Scope.close(scope, Exit.void)
        const closed = yield* Effect.flip(browser.connection.send("Browser.getVersion", {}))
        assert.deepStrictEqual(
          [closed._tag, closed._tag === "CdpConnectionClosed" ? closed.reason : ""],
          ["CdpConnectionClosed", "The browser closed the connection"]
        )
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "receives the request settings in its command line",
    () =>
      Effect.gen(function*() {
        const { connection } = yield* Browser.launch(options(executablePath ?? ""))
        // The driver's pages load only http and https, so this opens the
        // browser's own version page directly and waits for its command line.
        const { targetId } = yield* connection.send("Target.createTarget", { url: "chrome://version" })
        const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
        const readCommandLine = connection.attached(sessionId).send("Runtime.evaluate", {
          expression: "document.getElementById('command_line')?.textContent ?? null",
          returnByValue: true
        }).pipe(
          Effect.flatMap(({ result }) =>
            typeof result.value === "string" ? Effect.succeed(result.value) : Effect.fail("not loaded yet")
          ),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
        )
        const commandLine = (yield* readCommandLine).split(" ")
        for (const expected of Browser.requestSwitches(Browser.requestSettings)) {
          assert.strictEqual(commandLine.filter((value) => value === expected).length, 1, expected)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presents the configured screen and the browser's own automation state",
    () =>
      Effect.gen(function*() {
        const { connection, version } = yield* Browser.launch(options(executablePath ?? ""))
        const { targetId } = yield* connection.send("Target.createTarget", { url: "about:blank" })
        const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
        const { result } = yield* connection.attached(sessionId).send("Runtime.evaluate", {
          expression: "JSON.stringify([screen.width, screen.height, navigator.webdriver])",
          returnByValue: true
        })
        // Official headless Chrome reports automation under pipe control;
        // Xrio Browser's patches remove the token and that automation state.
        const webdriver = version.userAgent.includes("HeadlessChrome")
        assert.strictEqual(result.value, JSON.stringify([1920, 1080, webdriver]))
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux" || !writesCrashDumps)(
    "keeps crash dumps in its user data directory, never in the default profile's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A home of its own, where Chromium keeps its default profile, and
        // so every launch's crash dumps unless told otherwise.
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-test-home-" })
        const browser = yield* Browser.launch({
          ...options(executablePath ?? ""),
          environment: { ...Browser.environmentFrom(process.env), HOME: home, XDG_CONFIG_HOME: `${home}/.config` }
        })
        // The page's renderer takes a dump without crashing, as Chromium
        // does when some of its checks fail.
        const { targetId } = yield* browser.connection.send("Target.createTarget", { url: "about:blank" })
        const { sessionId } = yield* browser.connection.send("Target.attachToTarget", { targetId, flatten: true })
        yield* browser.connection.attached(sessionId).send("Page.navigate", { url: "chrome://crashdump/" })

        const crashFiles = (directory: string) =>
          fileSystem.readDirectory(directory, { recursive: true }).pipe(
            Effect.map((entries) =>
              entries.filter((entry) => entry.includes("Crash Reports") || entry.endsWith(".dmp"))
            )
          )
        // The folder appears with the first dump.
        yield* crashFiles(`${browser.userDataDir}/Crash Reports`).pipe(
          Effect.orElseSucceed(() => []),
          Effect.repeat({
            schedule: Schedule.spaced("100 millis"),
            until: (entries) => entries.some((entry) => entry.endsWith(".dmp"))
          }),
          Effect.timeout("10 seconds")
        )
        assert.deepStrictEqual(yield* crashFiles(home), [])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "removes, as it starts, what a browser killed with its launcher left, and leaves a running browser's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const killed = yield* Launcher.start(executablePath ?? "", process.env)
        const running = yield* Launcher.start(executablePath ?? "", process.env)
        // The browser first, so that neither cleans up, and its storage is
        // checked while the launcher still holds the directory, which
        // another file's launch would otherwise remove.
        yield* Launcher.killBrowser(killed)
        if (process.platform === "linux") {
          // Xrio Browser, which these tests run on Linux, keeps a
          // BrowserContext's storage on disk, in a directory of its own.
          const left = yield* fileSystem.stat(`${killed.userDataDir}/Xrio Sessions/${killed.browserContextId}`)
          assert.strictEqual(left.type, "Directory", "the killed browser's BrowserContext left its storage")
        }
        yield* Launcher.killLauncher(killed)

        const browser = yield* Browser.launch(options(executablePath ?? ""))
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
        assert.isTrue(yield* fileSystem.exists(running.userDataDir))
        assert.isTrue(yield* fileSystem.exists(browser.userDataDir))
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "removes, as it starts at once, the directory of a browser whose launcher alone was killed, once it has closed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A temporary directory of this test's own, so that no other file's
        // launch removes what this one leaves for its own launch to remove.
        const environment = { ...process.env, TMPDIR: yield* fileSystem.makeTempDirectoryScoped() }
        const killed = yield* Launcher.start(executablePath ?? "", environment)
        if (process.platform === "linux") {
          const stored = yield* fileSystem.readDirectory(
            `${killed.userDataDir}/Xrio Sessions/${killed.browserContextId}`
          )
          assert.isNotEmpty(stored, "the Session stored data on disk")
        }
        // As a SIGKILL of the Engine alone does, and a supervisor that starts
        // it again at once: the browser is still closing, which takes seconds
        // when the disk is busy. The launch does not wait for it.
        yield* Launcher.killLauncher(killed)
        yield* Launcher.start(executablePath ?? "", environment)
        yield* Launcher.untilGone(killed.userDataDir)
        // A writer finishing late in any of the old browser's processes would
        // put part of the directory back, with the Session's data, or keep the
        // removal of where it was moved from ending.
        yield* Launcher.untilGroupEnded(killed.browser)
        yield* Launcher.untilGone(Launcher.removalOf(killed.userDataDir)).pipe(Effect.timeout("10 seconds"))
        assert.isFalse(yield* fileSystem.exists(killed.userDataDir))
      })
  )
})
