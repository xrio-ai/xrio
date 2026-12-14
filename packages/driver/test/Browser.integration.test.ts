// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Logger, Option, References, Result, Schedule, Scope, Stream } from "effect"
import { spawnSync } from "node:child_process"
import { realpathSync, statSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, join } from "node:path"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
import * as Launcher from "./Launcher.ts"
import { stillStarted } from "./Processes.ts"
import { browserScript } from "./StandInBrowser.ts"
import { makeTestServer } from "./TestServer.ts"
import { isXrioBrowser } from "./XrioBrowser.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/**
 * Whether the crash dump case runs. Not on an ASan build, as
 * `browser/tools/run-asan.sh` starts it: the case crashes processes on
 * purpose, which ASan is expected to report, and a full ASan run counts every
 * report as a failure. There, also, Crashpad cannot snapshot a renderer that
 * asks for a dump ("thread ID 1 not found in process").
 */
const crashesProcesses = process.env["XRIO_BROWSER_VARIANT"] !== "asan"

/**
 * Whether the browser is Xrio Browser, asked on Linux and macOS alone, where
 * the cases of what only it does run.
 */
const xrioBrowserBuild = (process.platform === "linux" || process.platform === "darwin") && (await isXrioBrowser())

/** Whether the browser is Xrio Browser on Linux, where every case of what only it does runs. */
const xrioBrowser = process.platform === "linux" && xrioBrowserBuild

/**
 * Whether `lldb` runs as root through `sudo -n`, asked on macOS alone, where
 * the core size limit's cases read each process's limit with it.
 */
const debugsAsRoot = process.platform === "darwin" &&
  spawnSync("sudo", ["-n", "/usr/bin/lldb", "--version"], { stdio: "ignore" }).status === 0

/** Whether the browser is Xrio Browser on macOS where `debugsAsRoot`, for the core size limit's cases. */
const xrioBrowserOnMac = debugsAsRoot && xrioBrowserBuild

/**
 * Whether a debugger may attach to the browser at `path` on macOS, read from
 * its signature before anything is attached: unless it is signed with the
 * hardened runtime and without the `get-task-allow` entitlement, as a build
 * signed for release is, which macOS lets no debugger attach to, root's
 * included.
 */
const attachable = (path: string): boolean => {
  // The flags are in the code directory's line, as `CodeDirectory v=20500 size=518 flags=0x10002(adhoc,runtime) ...`.
  const signature = spawnSync("codesign", ["-d", "--verbose=2", path], { encoding: "utf8" })
  if (!/\bflags=0x[0-9a-f]+\([^)]*\bruntime\b/.test(signature.stderr)) return true
  const entitlements = spawnSync("codesign", ["-d", "--entitlements", "-", "--xml", path], { encoding: "utf8" })
  return /<key>com\.apple\.security\.get-task-allow<\/key>\s*<true\/>/.test(entitlements.stdout)
}

/**
 * Why the core size limit's cases skip on macOS for a browser no debugger
 * may attach to (`attachable`): macOS gives another process's limits to a
 * debugger alone.
 */
const unattachable =
  "no debugger may attach to a build signed with the hardened runtime and without get-task-allow, and on macOS only a debugger reads another process's limits"

/** Whether the core size limit's cases can read the browser's processes here (`attachable`). */
const limitsReadable = !xrioBrowserOnMac || attachable(executablePath ?? "")

const options = (path: string): Browser.LaunchOptions => ({
  executablePath: path,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

/**
 * On Linux, each process whose command line names `userDataDir`, as every
 * process of a browser using it and Crashpad's handler do: its id, when it
 * started, its type and its core size limit, soft then hard.
 */
const processesOf = Effect.fn("Browser.processesOf")(function*(userDataDir: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const ids = (yield* fileSystem.readDirectory("/proc")).filter((entry) => /^\d+$/.test(entry))
  const found = yield* Effect.forEach(ids, (id) =>
    Effect.all([
      fileSystem.readFileString(`/proc/${id}/cmdline`),
      fileSystem.readFileString(`/proc/${id}/limits`),
      fileSystem.readFileString(`/proc/${id}/stat`)
    ]).pipe(
      Effect.map(([commandLine, limits, stat]) => {
        // Chromium rewrites its children's command lines into one string.
        const words = commandLine.split(/[\0 ]/)
        if (!commandLine.includes(userDataDir)) return []
        const type = words.find((word) => word.startsWith("--type="))?.slice("--type=".length)
          ?? (words[0]?.endsWith("chrome_crashpad_handler") ? "crashpad-handler" : "browser")
        const core = /^Max core file size\s+(\S+)\s+(\S+)/m.exec(limits)
        const started = Number(UserDataDir.parseStat(stat).started)
        return [{ id: Number(id), started, type, core: `${core?.[1]} ${core?.[2]}` }]
      }),
      // A process that ended while the others were read, before its files
      // were opened or between opening and reading one.
      Effect.catch((error) =>
        Effect.flatMap(fileSystem.exists(`/proc/${id}`), (remains) => remains ? Effect.fail(error) : Effect.succeed([]))
      )
    ))
  return found.flat()
})

/**
 * The user data directory of a launch of the browser at `path`, once a page's
 * renderer has answered, so that it runs when the processes are read.
 */
const userDataDirOfLaunch = Effect.fn("Browser.userDataDirOfLaunch")(function*(path: string) {
  const { connection, userDataDir } = yield* Browser.launch(options(path))
  const page = yield* BrowserContext.make(connection).pipe(Effect.flatMap(Page.open))
  yield* page.send("Runtime.evaluate", { expression: "1" })
  return userDataDir
})

/**
 * The longest the macOS reading of one launch's processes runs, all of its
 * `lldb` runs together: the reading is one synchronous step, which the case's
 * own timeout cannot end.
 */
const readingBudgetOnMac = 90_000

/**
 * On macOS, what `ps` reads of process `id`, taken as the process whose
 * command line is `commandLine`: `running`, or `stopped` when a signal has
 * stopped it; `gone` when no process has that id, or one with another
 * command line has it; or `unread` when `ps` itself failed, which is never
 * taken for either. The `ps` run here can itself be given the id once the
 * process has gone, and would then list itself: that reads as `gone`.
 */
const stateOnMac = (id: number, commandLine: string): "running" | "stopped" | "gone" | "unread" => {
  const ran = spawnSync("ps", ["-ww", "-o", "stat=,command=", "-p", String(id)], { encoding: "utf8" })
  if (ran.error !== undefined || ran.signal !== null || (ran.status !== 0 && ran.status !== 1)) return "unread"
  const [, stat, command] = /^(\S+)\s+(.*)$/.exec(ran.stdout.trim()) ?? []
  if (ran.status === 1 || ran.pid === id || command !== commandLine) return "gone"
  return stat?.startsWith("T") === true ? "stopped" : "running"
}

/**
 * The core size limit of process `id`, soft then hard, or `unread: <why>` when
 * it cannot be read, which the caller keeps as `core` and which fails the
 * cases: when the process is not running as `commandLine`, as `listedOnMac`
 * read it (`stateOnMac`), or `deadline` has passed. macOS gives another
 * process's limits to a debugger alone, so `lldb`, as root, attaches to the
 * process and calls `getrlimit` in it, Darwin's `RLIMIT_CORE` being 4. It
 * attaches only to a process read just before as running, and, attached, calls
 * nothing unless its command line is still `commandLine`. It ends by
 * `deadline`, and once that has passed starts no `lldb`, the deadline read
 * again after the process's state, whose `ps` can itself take past it. A
 * process a signal had stopped before is left as it is, read as unread.
 * `attaching` is called right before `lldb` starts, so the caller knows of
 * every process it may attach to, however the reading ends. An `lldb` that
 * cannot be started, or that its time ends, reads as unread.
 *
 * Attaching sends the process SIGSTOP, which a thread waiting in the kernel
 * takes only once it wakes, and that can be after `lldb` has let go: the
 * process then stops by itself, later, as renderers did within 300 ms on a
 * Mac, and as a crash handler does when its browser ends and wakes it, a
 * handler then left stopped and never ending. So a process found running is
 * sent SIGCONT once `lldb` has ended, while it is still the process read,
 * which discards a stop still pending; one whose stop comes later anyway,
 * as one renderer's did in three launches on a Mac, is the caller's to send
 * on (`goOn`).
 */
const coreLimitOnMac = (id: number, commandLine: string, deadline: number, attaching: () => void) => {
  if (Date.now() >= deadline) return "unread: the reading's time ran out"
  const before = stateOnMac(id, commandLine)
  if (before !== "running") return `unread: it was ${before} before its reading`
  const remaining = deadline - Date.now()
  if (remaining <= 0) return "unread: the reading's time ran out"
  attaching()
  const getrlimit =
    "expression -l c -- unsigned long long limit[2] = {0, 0}; ((int (*)(int, void *))getrlimit)(4, limit); limit"
  const read = spawnSync("sudo", [
    "-n",
    "/usr/bin/lldb",
    "--batch",
    "--attach-pid",
    String(id),
    "-o",
    "script import subprocess",
    "-o",
    `script line = subprocess.run(["/bin/ps", "-ww", "-o", "command=", "-p", "${id}"], capture_output=True, text=True).stdout.strip()`,
    "-o",
    `script line == ${JSON.stringify(commandLine)} and lldb.debugger.HandleCommand(${JSON.stringify(getrlimit)})`,
    "-o",
    "detach"
  ], { encoding: "utf8", timeout: remaining })
  const after = stateOnMac(id, commandLine)
  if (after === "running" || after === "stopped") process.kill(id, "SIGCONT")
  if (read.error !== undefined) return `unread: lldb did not end: ${read.error.message}`
  const limit = /\(\[0\] = (\d+), \[1\] = (\d+)\)/.exec(read.stdout)
  if (limit !== null) return `${limit[1]} ${limit[2]}`
  return after === "gone" ? "unread: it was gone after its reading" : `unread: ${read.stderr.trim()}`
}

/**
 * On macOS, the real path of the file process `id` runs, which `lsof` gives
 * first among its program text, or undefined when it cannot be read. Its
 * command line gives the path as it was started, which may be relative or go
 * through a symbolic link.
 */
const executableOnMac = (id: number) =>
  /^n(.*)$/m.exec(
    spawnSync("/usr/sbin/lsof", ["-a", "-p", String(id), "-d", "txt", "-Fn"], { encoding: "utf8" }).stdout
  )?.[1]

/**
 * On macOS, the processes of the launch whose browser runs the executable at
 * the real path `executable` using `userDataDir`: the browser, whose parent is
 * this process; each helper, whose parent is the browser; and each of
 * Crashpad's handlers, whose parent the system became, by the app's own
 * handler and its crash database in `userDataDir`, which the browser gives it
 * by its real path, as `/private/var/...` for a directory under `/var`. Each
 * with its id, its command line, its type, and whether it is one of the
 * helpers the AperitifHelpers feature runs.
 */
const listedOnMac = (executable: string, userDataDir: string) => {
  const listed = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n")
    .flatMap((line) => {
      const [, id, parent, commandLine] = /^\s*(\d+)\s+(\d+) (.*)$/.exec(line.trimEnd()) ?? []
      return id === undefined || parent === undefined || commandLine === undefined
        ? []
        : [{ id: Number(id), parent: Number(parent), commandLine }]
    })
  const browser = listed.find(({ commandLine, id, parent }) =>
    parent === process.pid && commandLine.includes(userDataDir) && executableOnMac(id) === executable
  )
  if (browser === undefined) return []
  const app = executable.slice(0, executable.lastIndexOf("/Contents/MacOS/"))
  const database = ` --database=${realpathSync(userDataDir)}/Crash Reports `
  const handlers = listed.filter(({ commandLine, id, parent }) => {
    if (parent !== 1 || !commandLine.includes(database)) return false
    const handler = executableOnMac(id)
    return handler !== undefined && handler.startsWith(`${app}/Contents/Frameworks/`)
      && handler.endsWith("/Helpers/chrome_crashpad_handler")
  })
  const helpers = listed.filter(({ parent }) => parent === browser.id)
  const typeOf = (found: typeof browser) =>
    found === browser
      ? "browser"
      : handlers.includes(found)
      ? "crashpad-handler"
      : /--type=(\S+)/.exec(found.commandLine)?.[1] ?? "unknown"
  return [browser, ...helpers, ...handlers].map((found) => ({
    id: found.id,
    commandLine: found.commandLine,
    type: typeOf(found),
    aperitif: found.commandLine.includes(" Helper (Aperitif")
  }))
}

/** A process of a launch on macOS as `listedOnMac` lists it. */
type ListedOnMac = ReturnType<typeof listedOnMac>[number]

/**
 * A process of a launch on macOS as `listedOnMac` lists it, with its core size
 * limit, soft then hard, as `coreLimitOnMac` read it, and whether the reading
 * found it running and so may have attached to it, which only such a process
 * is sent on for (`goOn`).
 */
type ReadOnMac = ListedOnMac & { core: string; foundRunning: boolean }

/** A process's state, as `stateOnMac` reads it of the process listed. */
const stateOf = ({ commandLine, id }: ReadOnMac) => stateOnMac(id, commandLine)

/**
 * Sends SIGCONT to a process the reading found running and that is now
 * stopped, a stop that is the reading's.
 */
const goOn = (found: ReadOnMac) => {
  if (found.foundRunning && stateOf(found) === "stopped") process.kill(found.id, "SIGCONT")
}

/**
 * On macOS, what `listedOnMac` gives of the launch's processes, each added to
 * `into` before its reading, so that whoever waits for them has every process
 * the reading may have attached to, however the reading ends, and then given
 * its core size limit (`coreLimitOnMac`). The reading attaches to each process
 * as root, so no process's id may pass to another process while it runs. All
 * of it is one synchronous step, in which this process, which started the
 * browser, collects no child, so the browser keeps its id. The browser is read
 * first, then, found running, stopped while the others are read, so that it
 * collects none of its helpers, which keep their ids whether they end or not;
 * it goes on when the reading ends, however it ends. A browser a signal had
 * stopped before is left as it is. Crashpad's handlers, whose parent is the
 * system's, end only after the browser does, or when another process signals
 * one: one that ended before its reading stays listed as unread, and, as each
 * is read again just before its reading, another process would have to take
 * its id in that moment, which macOS, giving ids in order up to 99,999 and
 * then from 100 again, does only after some 99,000 other processes have
 * started: a stated limit.
 */
const processesOnMac = Effect.fn("Browser.processesOnMac")(function*(userDataDir: string, into: Array<ReadOnMac>) {
  yield* Effect.try(() => {
    const deadline = Date.now() + readingBudgetOnMac
    const executable = realpathSync(executablePath ?? "")
    const readOne = (listed: ListedOnMac) => {
      const found: ReadOnMac = { ...listed, core: "unread: its reading did not end", foundRunning: false }
      into.push(found)
      found.core = coreLimitOnMac(found.id, found.commandLine, deadline, () => {
        found.foundRunning = true
      })
      return found
    }
    const [browser] = listedOnMac(executable, userDataDir)
    if (browser === undefined) return
    const others = () =>
      listedOnMac(executable, userDataDir).filter(({ id }) => id !== browser.id).forEach((listed) => readOne(listed))
    if (!readOne(browser).foundRunning) return others()
    process.kill(browser.id, "SIGSTOP")
    try {
      others()
    } finally {
      process.kill(browser.id, "SIGCONT")
    }
  })
})

/** A process as a case names it, by its type and id. */
const named = ({ id, type }: { readonly id: number; readonly type: string }) => `${type} ${id}`

/**
 * On macOS, the processes of a launch of the browser at `path`, as
 * `processesOnMac` reads them while the launch is open, checked for having
 * been left as the reading found them. For a second after the reading, each
 * one it left stopped goes on (`goOn`). Once the launch has closed, however
 * the case ends, a reading that failed partway included, every process the
 * reading listed is waited for at once, until one deadline 10 seconds after
 * the close, going on as it waits should its browser's end wake it into a
 * stop, as a crash handler's does. A process counts as gone only when it is
 * read as gone by that deadline: the readings are synchronous, so one can
 * come after it. When the reading itself has not failed, the case then
 * fails, by each one's type and id, for one the reading found running that is
 * still stopped, or not read, after that second, and for one not read as gone
 * by the deadline; a reading that fails ends the case with its own failure,
 * once the cleanup has waited, and names none of them.
 */
const checkedLaunchOnMac = Effect.fn("Browser.checkedLaunchOnMac")(function*(path: string) {
  const read: Array<ReadOnMac> = []
  const left: Array<string> = []
  const stillStopped = yield* Effect.scoped(Effect.gen(function*() {
    // Added before the launch, so that it runs once the launch has closed.
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        const deadline = Date.now() + 10_000
        return Effect.forEach(read, (found) =>
          Effect.sync(() => {
            goOn(found)
            return { state: stateOf(found), at: Date.now() }
          }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("50 millis"),
              until: ({ at, state }) => state === "gone" || at > deadline
            }),
            Effect.map(({ at, state }) => {
              if (state !== "gone" || at > deadline) left.push(named(found))
            })
          ), { concurrency: "unbounded", discard: true })
      })
    )
    yield* processesOnMac(yield* userDataDirOfLaunch(path), read)
    yield* Effect.sync(() => read.forEach(goOn)).pipe(
      Effect.repeat({ schedule: Schedule.spaced("50 millis"), times: 20 })
    )
    return read.filter((found) => found.foundRunning && !["running", "gone"].includes(stateOf(found))).map(named)
  }))
  assert.deepStrictEqual(stillStopped, [], "stopped or not read a second after the reading, after SIGCONT")
  assert.deepStrictEqual(left, [], "not read as gone 10 seconds after the launch closed")
  return read
})

/**
 * Crashpad's handlers of the launch using `userDataDir`, earliest first, by
 * when each started, then by id. Each says whether it is still the handler
 * listed, which a process the system gave its id to later never is: on Linux
 * by its start (`stillStarted`); on macOS by its command line, which names the
 * launch's crash database, and its parent, the system's, or, when `ps`
 * cannot read them, fails with `ProcessUnread`. On macOS a start is read to
 * the second, and macOS gives ids in order up to 99,999 and then from 100
 * again, so of two handlers started in one second, the earlier has the lower
 * id unless the ids wrapped between them: a stated limit.
 */
const crashpadHandlersOf = Effect.fn("Browser.crashpadHandlersOf")(function*(userDataDir: string) {
  const handlers: ReadonlyArray<{
    readonly id: number
    readonly started: number
    readonly isStill: () => Result.Result<boolean, Launcher.ProcessUnread>
  }> = process.platform === "darwin"
    ? listedOnMac(realpathSync(executablePath ?? ""), userDataDir)
      .filter(({ type }) => type === "crashpad-handler")
      .map(({ commandLine, id }) => ({
        id,
        // In the C locale, whose form of a date Date reads whatever the user's locale is.
        started: new Date(
          spawnSync("ps", ["-o", "lstart=", "-p", String(id)], {
            encoding: "utf8",
            env: { ...process.env, LC_ALL: "C" }
          }).stdout
        ).getTime(),
        isStill: () =>
          Result.flatMap(
            Launcher.processField(id, "ppid"),
            (parent) =>
              parent === "1"
                ? Result.map(Launcher.processField(id, "command"), (command) => command === commandLine)
                : Result.succeed(false)
          )
      }))
    : (yield* processesOf(userDataDir))
      .filter(({ type }) => type === "crashpad-handler")
      .map(({ id, started }) => ({ id, started, isStill: () => Result.succeed(stillStarted(id, String(started))) }))
  return handlers.toSorted((first, second) => first.started - second.started || first.id - second.id)
})

/**
 * Waits until `isStill`, which reads whether a process is still the one a
 * case found, says it no longer is, as once the process has ended. Fails
 * with what `isStill` fails with, and after 10 seconds.
 */
const untilNoLonger = (isStill: () => Result.Result<boolean, Launcher.ProcessUnread>) =>
  Effect.suspend(() => Effect.fromResult(isStill())).pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (still) => !still }),
    Effect.timeout("10 seconds")
  )

/**
 * What a launch of the browser at `path` logs of its network service's
 * sandbox, at every level: each entry's level, message and annotations. The
 * browser's own stderr lines, which the launch logs too, are left out.
 */
const networkServiceLogs = Effect.fn("Browser.networkServiceLogs")(function*(path: string) {
  const entries: Array<{ level: string; message: unknown; annotations: Readonly<Record<string, unknown>> }> = []
  const logger = Logger.make((entry) => {
    const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
    if (annotations["source"] === undefined && String(entry.message).includes("network service")) {
      entries.push({ level: entry.logLevel, message: entry.message, annotations })
    }
  })
  yield* Effect.scoped(Browser.launch(options(path))).pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.provideService(References.MinimumLogLevel, "All")
  )
  return entries
})

/**
 * The browser at `path`, started by a script with `--no-sandbox` added,
 * which leaves every process of the browser without Chromium's filter: its
 * network service as a host's managed policy setting
 * `NetworkServiceSandboxEnabled` to false does.
 */
const unsandboxed = (path: string) => browserScript(`exec '${path.replaceAll("'", "'\\''")}' "$@" --no-sandbox`)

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
        // exit, then closes the driver's end of the connection and kills it,
        // so the connection tells whether the browser closed its end itself;
        // whether it then exited by itself is the stand-in's case in
        // Browser.test.ts.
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

  // On Windows, closing the scope once killed a browser still writing its
  // profile, whose files then held its launch's directory, which was left
  // behind, in most launches. On Windows no later launch removes one.
  it.effect.skipIf(executablePath === undefined)(
    "leaves no launch directory behind after launches that load a page and close with their scopes",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const server = yield* makeTestServer
        const launches = 10
        const left: Array<string> = []
        for (let launch = 0; launch < launches; launch++) {
          const { userDataDir } = yield* Effect.scoped(Effect.gen(function*() {
            const browser = yield* Browser.launch(options(executablePath ?? ""))
            const page = yield* Page.open(yield* BrowserContext.make(browser.connection))
            const navigation = yield* Page.navigate(page, `${server.origin}/`, { maxWait: "30 seconds" })
            assert.strictEqual(navigation.response?.status, 200, "the page loaded")
            return browser
          }))
          const launchDirectory = dirname(userDataDir)
          // Where it is moved before it is removed (`UserDataDir.make`).
          const aside = join(
            dirname(launchDirectory),
            basename(launchDirectory).replace(/^xrio-browser-/, "xrio-removed-")
          )
          for (const path of [launchDirectory, aside]) {
            if (yield* fileSystem.exists(path)) left.push(path)
          }
        }
        assert.deepStrictEqual(left, [], `launch directories left after ${launches} launches`)
      }),
    { timeout: 300_000 }
  )

  it.effect.skipIf(executablePath === undefined)(
    "receives the request settings in its command line, and is controlled through its pipe alone, with no port",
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
        assert.strictEqual(commandLine.filter((value) => value === "--remote-debugging-pipe").length, 1)
        for (const forbidden of ["--remote-debugging-port", "--remote-debugging-address"]) {
          assert.isFalse(commandLine.some((value) => value.startsWith(forbidden)), forbidden)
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

  // In Xrio Browser alone, on Linux and macOS: Chrome writes dumps.
  it.effect.skipIf(!xrioBrowserBuild || !crashesProcesses)(
    "writes no crash dump while a Session is open",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A home of its own, where Chromium keeps its default profile on
        // Linux, and with it Crashpad's database unless told otherwise. On
        // macOS, Chromium finds the default profile by the user's account,
        // whatever HOME says, and `crashpadHandlersOf` lists only handlers
        // whose database is in the user data directory, so that a launch none
        // of whose handlers uses it fails the case.
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-test-home-" })
        const { connection, userDataDir } = yield* Browser.launch({
          ...options(executablePath ?? ""),
          environment: { ...Browser.environmentFrom(process.env), HOME: home, XDG_CONFIG_HOME: `${home}/.config` }
        })
        const sessionScope = yield* Scope.make()
        const page = yield* BrowserContext.make(connection).pipe(
          Effect.flatMap(Page.open),
          Scope.provide(sessionScope)
        )

        // The GPU process, which serves every Session, crashes. A crashing
        // process ends only once Crashpad's handler is done with it, so a
        // dump is on disk by the time it has gone. Chromium handles a debug
        // URL without navigating to it, so each `Page.navigate` in this case
        // answers at once.
        const gpuProcess = connection.send("SystemInfo.getProcessInfo").pipe(
          Effect.map(({ processInfo }) => processInfo.find((info) => info.type === "GPU")?.id)
        )
        const gpu = yield* gpuProcess
        assert.isDefined(gpu, "the browser runs a GPU process")
        // Handled only as if typed in the address bar.
        yield* Effect.ignore(page.send("Page.navigate", { url: "chrome://gpucrash/", transitionType: "address_bar" }))
        yield* gpuProcess.pipe(
          Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (id) => id !== gpu }),
          Effect.timeout("10 seconds")
        )

        // The page's renderer takes a dump without crashing, as Chromium
        // does when some of its checks fail, then crashes. It handles both
        // in order, and its crash is reported once it has ended.
        const targetCrashed = yield* page.listen("Inspector.targetCrashed")
        yield* Effect.ignore(page.send("Page.navigate", { url: "chrome://crashdump/" }))
        yield* Effect.ignore(page.send("Page.navigate", { url: "chrome://crash/" }))
        const crashed = yield* Stream.runHead(targetCrashed).pipe(Effect.timeout("10 seconds"))
        assert.isTrue(Option.isSome(crashed), "the page's renderer crashed")

        // Crashpad's handler, the one the browser started and so the earliest,
        // crashes too. Chrome would have a second handler monitor it and
        // write its dump, so the case waits for every handler to end; Xrio
        // Browser starts none.
        const crashpadHandlers = yield* crashpadHandlersOf(userDataDir)
        const [handler] = crashpadHandlers
        assert.isDefined(handler, "the browser runs Crashpad's handler")
        // Only while it is the handler read above, read in the same step as the signal (`isStill`, which never passes
        // what it cannot read): its parent, not this process, collects it once it ends, after which the system
        // may give its ID to another process. On macOS by SIGABRT: on Apple silicon a SIGSEGV sent by another process
        // reads as a hardware fault, so the handler's own signal handler returns to let the fault recur, and the
        // handler goes on.
        const signalled = yield* Effect.suspend(() => {
          const still = handler.isStill()
          if (Result.isFailure(still)) return Effect.fail(still.failure)
          if (still.success) process.kill(handler.id, process.platform === "darwin" ? "SIGABRT" : "SIGSEGV")
          return Effect.succeed(still.success)
        })
        assert.isTrue(signalled, "Crashpad's handler is the one read")
        yield* Effect.forEach(crashpadHandlers, ({ id, isStill }) =>
          process.platform === "darwin" ? untilNoLonger(isStill) : Launcher.untilEnded(id))

        // Crashpad's database, where its handler writes every dump.
        const dumps = fileSystem.readDirectory(`${userDataDir}/Crash Reports`, { recursive: true }).pipe(
          Effect.map((entries) =>
            entries.filter((entry) => entry.endsWith(".dmp"))
          )
        )
        assert.deepStrictEqual(yield* dumps, [])
        // Nor once the Session has closed while the browser runs.
        yield* Scope.close(sessionScope, Exit.void)
        assert.deepStrictEqual(yield* dumps, [])
        if (process.platform === "linux") {
          const inHome = yield* fileSystem.readDirectory(home, { recursive: true })
          assert.deepStrictEqual(
            inHome.filter((entry) => entry.includes("Crash Reports") || entry.endsWith(".dmp")),
            []
          )
        }
      })
  )

  // In Xrio Browser alone, on macOS: Chromium clones its app into a folder of
  // the system's at each launch, the main executable hard-linked in, and a
  // helper deletes the clone once the browser has ended. From Chromium 159 the
  // main executable links the framework, so dyld finds the framework, and the
  // media library beside it, from the executable's path as the system gives
  // it, which can be another link to the same file: a clone's, sometimes one
  // being deleted, and the launch then stops at once. Xrio Browser makes no
  // clone, so the executable gains no link while it runs. A clone is made on a
  // task posted as the browser starts; Chromium 159's made one within two
  // seconds of each of 120 launches on the build Mac.
  it.effect.skipIf(!xrioBrowserBuild || process.platform !== "darwin")(
    "makes no code-sign clone of its app",
    () =>
      Effect.gen(function*() {
        const executable = realpathSync(executablePath ?? "")
        const links = Effect.sync(() => statSync(executable).nlink)
        // Links that clones left by browsers ended before their helpers deleted them still hold.
        const before = yield* links
        const { connection } = yield* Browser.launch(options(executablePath ?? ""))
        const page = yield* BrowserContext.make(connection).pipe(Effect.flatMap(Page.open))
        yield* page.send("Runtime.evaluate", { expression: "1" })
        const after = yield* links.pipe(
          Effect.repeat({ schedule: Schedule.spaced("100 millis"), times: 30, until: (count) => count > before })
        )
        assert.strictEqual(after, before)
      })
  )

  // In Xrio Browser alone, on macOS: Chromium forwards a crash of the browser
  // process to the system's crash reporter, which keeps a report of it in the
  // library of the user's account, whatever HOME says, after the browser has
  // gone, named after the file the process runs, not a link to it, as
  // `<name>-<time>.ips`. In builds that forward, the report came 1 to 28 s
  // after the crash, so the case looks for one for a minute. It reads the
  // reports' names alone: a crash of any other program whose name starts with
  // the browser's, another launch of the same browser among them, in that
  // minute, fails it, a stated limit. It removes nothing, so a failure leaves
  // the report it found in ~/Library/Logs/DiagnosticReports, as the failure's
  // evidence: a report of the browser the case launched, with no user's data,
  // unless another program whose name starts with the browser's wrote it.
  it.effect.skipIf(!xrioBrowserBuild || process.platform !== "darwin" || !crashesProcesses)(
    "leaves the system's crash reporter no report of a crashed browser",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const reports = fileSystem.readDirectory(`${userInfo().homedir}/Library/Logs/DiagnosticReports`).pipe(
          // A user none of whose programs has crashed yet has no such directory.
          Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed([]))
        )
        const before = new Set(yield* reports)
        const { connection, userDataDir } = yield* Browser.launch(options(executablePath ?? ""))
        const page = yield* BrowserContext.make(connection).pipe(Effect.flatMap(Page.open))
        yield* page.send("Runtime.evaluate", { expression: "1" })
        const executable = realpathSync(executablePath ?? "")
        const launched = listedOnMac(executable, userDataDir)
        assert.include(launched.map(({ type }) => type), "renderer")

        // The browser's main thread crashes, so the command gets no answer.
        yield* Effect.ignore(connection.send("Browser.crash", {}))
        // Every process of the launch ends with it, each read by its command
        // line, which no process that takes its id later has.
        yield* Effect.forEach(launched, ({ commandLine, id }) =>
          untilNoLonger(() =>
            Result.map(Launcher.processField(id, "command"), (command) => command === commandLine)
          ))

        // A helper's executable is named after the app's, as "Chromium Helper"
        // is after "Chromium".
        const name = basename(executable)
        const reported = yield* reports.pipe(
          Effect.map((names) => names.filter((report) => !before.has(report) && report.startsWith(name))),
          Effect.repeat({ schedule: Schedule.spaced("1 second"), times: 60, until: (found) => found.length > 0 })
        )
        assert.deepStrictEqual(reported, [])
      })
  )

  // In Xrio Browser alone, on Linux and, where `lldb` runs as root, on macOS
  // for a build a debugger may attach to (`limitsReadable`): Chrome keeps the
  // limit it inherits. CI's runner containers start every
  // process with an unlimited core size limit, from their Docker daemon,
  // which a crashing process would otherwise use. The limit is 1 byte, not 0,
  // so that a core pattern piping to a collector starts none (`do_coredump`).
  // Launched with a hard limit of 0, the browser keeps 0, and this case fails.
  // On macOS, a process inherits a soft limit of 0 and an unlimited hard one,
  // and whoever starts the browser may raise the soft one.
  it.effect.skipIf(!xrioBrowser && !xrioBrowserOnMac)(
    "starts every process with a core size limit of 1 byte",
    (test) =>
      Effect.gen(function*() {
        test.skip(!limitsReadable, unattachable)
        const processes: ReadonlyArray<{ readonly type: string; readonly core: string }> = process.platform === "darwin"
          ? yield* checkedLaunchOnMac(executablePath ?? "")
          : yield* processesOf(yield* userDataDirOfLaunch(executablePath ?? ""))
        assert.includeMembers(
          processes.map(({ type }) => type),
          process.platform === "darwin"
            ? ["browser", "crashpad-handler", "gpu-process", "utility", "renderer"]
            : ["browser", "crashpad-handler", "zygote", "gpu-process", "utility", "renderer"]
        )
        assert.deepStrictEqual(processes.filter(({ core }) => core !== "1 1"), [])
      })
  )

  // On macOS, the helpers that the AperitifHelpers feature runs in place of the
  // others start in an entry point of their own, which sets no limit: they hold
  // the browser's, which they inherit, and this case keeps it so. The script
  // gives the driver's features again with it, since Chromium keeps only the
  // last list.
  it.effect.skipIf(!xrioBrowserOnMac)(
    "starts every Aperitif helper with a core size limit of 1 byte",
    (test) =>
      Effect.gen(function*() {
        test.skip(!limitsReadable, unattachable)
        const features = [...Browser.requestSettings.enabledFeatures, "AperitifHelpers"].join(",")
        const withAperitif = yield* browserScript(
          `exec '${(executablePath ?? "").replaceAll("'", "'\\''")}' "$@" '--enable-features=${features}'`
        )
        const processes = yield* checkedLaunchOnMac(withAperitif)
        const helpers = processes.filter(({ type }) => type !== "browser" && type !== "crashpad-handler")
        assert.includeMembers(helpers.map(({ type }) => type), ["gpu-process", "utility", "renderer"])
        assert.deepStrictEqual(helpers.filter(({ aperitif }) => !aperitif), [])
        assert.deepStrictEqual(processes.filter(({ core }) => core !== "1 1"), [])
      })
  )

  // On Linux, where the driver turns the network service's sandbox on.
  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "warns when the network service runs without its sandbox",
    () =>
      Effect.gen(function*() {
        const [entry, ...others] = yield* networkServiceLogs(yield* unsandboxed(executablePath ?? ""))
        assert.deepStrictEqual(others, [])
        assert.strictEqual(entry?.level, "Warn")
        assert.deepStrictEqual(entry?.message, ["The network service runs without its sandbox"])
        assert.match(String(entry?.annotations["threads"]), /^(\d+) of \1 outside its system call filter$/)
      })
  )

  it.effect.skipIf(executablePath === undefined || process.platform !== "linux")(
    "notes at debug level alone that the network service runs in its sandbox",
    () =>
      Effect.gen(function*() {
        const [entry, ...others] = yield* networkServiceLogs(executablePath ?? "")
        assert.deepStrictEqual(others, [])
        assert.strictEqual(entry?.level, "Debug")
        assert.deepStrictEqual(entry?.message, ["The network service runs in its sandbox"])
        assert.match(String(entry?.annotations["threads"]), /^(\d+) of \1 under its system call filter$/)
      })
  )

  // In Xrio Browser alone: Chrome keeps a BrowserContext's storage in memory.
  // The two cases after it check, in either browser, that a later launch
  // removes what a killed one left, which in Xrio Browser includes the
  // Session's storage this case checks.
  it.effect.skipIf(!xrioBrowserBuild)(
    "keeps a Session's storage on disk, in a directory of its own, which outlives its killed browser",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const launched = yield* Launcher.start(executablePath ?? "", process.env)
        const directory = `${launched.userDataDir}/Xrio Sessions/${launched.browserContextId}`
        assert.isNotEmpty(yield* fileSystem.readDirectory(directory), "the Session stored data on disk")
        // The browser alone, while its launcher still holds the directory,
        // which another file's launch would otherwise remove.
        yield* Launcher.killBrowser(launched)
        assert.isNotEmpty(yield* fileSystem.readDirectory(directory), "the killed browser's Session left its storage")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "removes, as it starts, what a browser killed with its launcher left, and leaves a running browser's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const killed = yield* Launcher.start(executablePath ?? "", process.env)
        const running = yield* Launcher.start(executablePath ?? "", process.env)
        yield* Launcher.kill(killed)

        const browser = yield* Browser.launch(options(executablePath ?? ""))
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
        assert.isTrue(yield* fileSystem.exists(running.launchDirectory))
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
        const { environment } = yield* Launcher.temporaryDirectory()
        const killed = yield* Launcher.start(executablePath ?? "", environment)
        // As a SIGKILL of the Engine alone does, and a supervisor that starts
        // it again at once: the browser is still closing, which takes seconds
        // when the disk is busy. The launch does not wait for it.
        yield* Launcher.killLauncher(killed)
        yield* Launcher.start(executablePath ?? "", environment)
        yield* Launcher.untilGone(killed.launchDirectory)
        // A writer finishing late in any of the old browser's processes would
        // put part of the directory back, with the Session's data, or keep the
        // removal of where it was moved from ending.
        yield* Launcher.untilGroupEnded(killed.browser)
        yield* Launcher.untilGone(Launcher.removalOf(killed.launchDirectory)).pipe(Effect.timeout("10 seconds"))
        assert.isFalse(yield* fileSystem.exists(killed.launchDirectory))
      })
  )
})
