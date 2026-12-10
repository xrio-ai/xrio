// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Duration, Effect, Exit, FileSystem, Option, Schedule, Scope, Stream } from "effect"
import { basename, join } from "node:path"
import { browserEventBound, launch, type Launched } from "./Launch.ts"
import * as WindowsCrashes from "./WindowsCrashes.ts"

/**
 * On Windows, three writers could leave a dump of Crashpad's handler on disk:
 * a second handler that monitors it, a fallback handler, and Windows Error
 * Reporting, which could also leave one of any other process of the
 * browser's that a crash took past its exception filters, as a fast fail
 * does. The handler is the one process of the browser's that tells no
 * handler to write nothing, so most cases crash it; one crashes a Session's
 * processes, which Crashpad's handler sees and writes nothing of; one ends
 * each process type by a fast fail after setting its error mode as Windows'
 * own functions do. Each case starts the browser with an error mode of 0, as
 * a program started with that mode would, rather than with Node's, which
 * already holds the flag that keeps Windows Error Reporting away.
 */
const windows = process.platform === "win32"

/**
 * Whether the cases that crash processes run. Not on an ASan build, which
 * reports each crash they cause, as the crash dump case of the driver's
 * integration tests has it.
 */
const crashesProcesses = windows && process.env["XRIO_BROWSER_VARIANT"] !== "asan"

/**
 * How long after a crashed process has ended a case looks for a dump of it,
 * a wait meant to run out. Each writer finishes while the process waits for
 * it, before it ends, and the measurement that found them read every dump 3
 * seconds after the process ended.
 */
const afterTheEnd = Duration.seconds(3)

/**
 * The folders Windows Error Reporting may save a dump of chrome.exe in, by
 * this machine's `LocalDumps` settings; none where it saves none. A hosted
 * Windows runner has the global key, with no folder of its own, so there it
 * saves in `%LOCALAPPDATA%\CrashDumps`.
 */
const werFolders = windows ? Effect.runSync(WindowsCrashes.localDumpFolders()) : []

/**
 * The error mode Windows' GetLongPathNameW sets while it works, and sets the
 * saved one back after: `SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX`,
 * without the flag. Chromium calls it each time it opens a file.
 */
const getLongPathNameMode = 0x8001

/** The process types a case ends by a fast fail, by their `--type` and, for a utility, `--utility-sub-type`. */
const processTypes = [
  { name: "the browser", type: "browser" },
  { name: "Crashpad's handler", type: "crashpad-handler" },
  { name: "the network service", type: "utility", subType: "network.mojom.NetworkService" },
  { name: "the GPU process", type: "gpu-process" },
  { name: "a renderer", type: "renderer" }
] as const

/** The executable of the build under test, whose processes alone the cases read. */
const executable = () => basename(process.env["XRIO_BROWSER_PATH"] ?? "chrome.exe")

/** The entries under `folder`, as paths under it, read whole or as its own files alone; none where it does not exist. */
const entriesIn = Effect.fn("CrashDumps.entriesIn")(function*(folder: string, recursive: boolean) {
  const fileSystem = yield* FileSystem.FileSystem
  if (!(yield* fileSystem.exists(folder))) return []
  return (yield* fileSystem.readDirectory(folder, { recursive })).map((entry) => join(folder, entry))
})

/**
 * What could hold a dump of the launch's processes `ids`: its Crashpad
 * database, `<user data dir>\Crashpad` on Windows, which is the launch's
 * own and read whole, so that anything under any name counts; and Windows
 * Error Reporting's dumps of those processes alone (`werDumpsOf`), in folders
 * every program shares.
 */
const dumpPlaces = Effect.fn("CrashDumps.dumpPlaces")(function*(launched: Launched, ids: ReadonlySet<number>) {
  const database = yield* entriesIn(join(launched.userDataDir, "Crashpad"), true)
  const wer = yield* Effect.forEach(werFolders, (folder) => entriesIn(folder, false))
  return new Set([...database, ...WindowsCrashes.werDumpsOf(wer.flat(), executable(), ids)])
})

/** What appeared where a dump could be since `before`. */
const appearedSince = Effect.fn("CrashDumps.appearedSince")(function*(
  launched: Launched,
  ids: ReadonlySet<number>,
  before: ReadonlySet<string>
) {
  return [...(yield* dumpPlaces(launched, ids))].filter((entry) => !before.has(entry))
})

/** Starts the browser as `launch` does, but with an error mode of 0, and gives it and its own process's ID. */
const launchAtErrorModeZero = Effect.fn("CrashDumps.launchAtErrorModeZero")(function*(headless: boolean) {
  const launched = yield* WindowsCrashes.withErrorMode(0, launch([], undefined, {}, undefined, undefined, headless))
  const { processInfo } = yield* launched.send("SystemInfo.getProcessInfo", {})
  const browser = processInfo.find((info) => info.type === "browser")
  assert.isDefined(browser, "the browser names its own process")
  return { launched, browser: browser.id }
})

/**
 * Faults Crashpad's handler of a browser started at error mode 0, by
 * `fault`, waits for it to end, then gives every file and folder that
 * appeared where a dump could be, whether the handler was monitored, and the
 * code it ended with. The
 * handler is the browser's child that names the launch's crash database, and
 * is checked again, faulted and followed through one handle
 * (`openHandler`).
 */
const crashHandler = Effect.fn("CrashDumps.crashHandler")(function*(fault: WindowsCrashes.Fault) {
  const { launched, browser } = yield* launchAtErrorModeZero(true)
  const database = join(launched.userDataDir, "Crashpad")
  const tree = yield* WindowsCrashes.readLaunch(browser, executable(), launched.userDataDir)
  const listed = tree.find((read) =>
    read.parent === browser && WindowsCrashes.processType(read.arguments) === "crashpad-handler"
    && WindowsCrashes.switchValue(read.arguments, "--database")?.toLowerCase() === database.toLowerCase()
  )
  assert.isDefined(listed, "the browser runs the Crashpad handler of its crash database")
  const handler = yield* WindowsCrashes.openHandler(listed.id, database)
  const ids = new Set(tree.map((read) => read.id))
  const before = yield* dumpPlaces(launched, ids)
  yield* handler.fault(fault)
  const ended = yield* Effect.sync(handler.ended).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("100 millis") }),
    Effect.timeoutOption(browserEventBound)
  )
  assert.isTrue(Option.isSome(ended), "Crashpad's handler ended after its fault")
  const exitCode = yield* handler.exitCode
  yield* Effect.sleep(afterTheEnd)
  return { monitored: handler.monitored, exitCode, appeared: yield* appearedSince(launched, ids, before) }
})

/**
 * In a browser started at error mode 0, with a page open: sets the error mode
 * of the launch's process of `target`'s type as Windows' GetLongPathNameW
 * does, reads it back, then ends the process by a fast fail, and gives the
 * mode read, the code the process ended with, and what appeared where a dump
 * could be of any process of the launch since before the first one was
 * tried. Each process is checked as the launch's, set, read, faulted and
 * followed through one handle (`openToFault`).
 *
 * The browser ends some processes of a type by itself, as a spare renderer,
 * so each process of the type is tried in turn until one ends by a crash: one
 * that has ended before its fast fail started, or that ends after with no
 * crash's exit code, ended by itself, and is passed over. One that fails a
 * step while it runs, or ends by another crash, fails the case.
 */
const setAndFastFail = Effect.fn("CrashDumps.setAndFastFail")(function*(target: (typeof processTypes)[number]) {
  const { launched, browser } = yield* launchAtErrorModeZero(true)
  yield* Page.open(yield* BrowserContext.make(launched))
  const subType = "subType" in target ? target.subType : undefined
  const tree = yield* WindowsCrashes.readLaunch(browser, executable(), launched.userDataDir)
  const candidates = tree.filter((read) =>
    WindowsCrashes.processType(read.arguments) === target.type &&
    (subType === undefined || WindowsCrashes.switchValue(read.arguments, "--utility-sub-type") === subType)
  )
  assert.isNotEmpty(candidates, `the launch runs ${target.name}`)
  const ids = WindowsCrashes.launchIds(tree, [])
  const before = yield* dumpPlaces(launched, ids)
  for (const [index, candidate] of candidates.entries()) {
    // A process still starting up, as under a whole parity run's load, may
    // refuse a thread for a moment: the attempt is made again, a second
    // apart, four times, each refusal logged, before the case fails.
    const faulted = yield* WindowsCrashes.openToFault(candidate.id, launched.userDataDir, target.type, subType).pipe(
      Effect.flatMap((opened) =>
        Effect.gen(function*() {
          yield* opened.setErrorMode(getLongPathNameMode)
          const errorMode = yield* opened.errorMode
          yield* opened.fault("fast fail")
          return Option.some({ process: opened, errorMode })
        })
      ),
      Effect.tapErrorTag(
        "WindowsCrashError",
        (error) => Effect.logWarning(`${target.name}, process ${candidate.id}: ${error.message}; trying again`)
      ),
      Effect.retry({
        while: (error) => error._tag === "WindowsCrashError",
        schedule: Schedule.spaced("1 second"),
        times: 4
      }),
      Effect.catchTag("ProcessEnded", () => Effect.succeed(Option.none())),
      Effect.catchTag("WindowsCrashError", (error) =>
        Effect.sync(() =>
          assert.fail(
            `${target.name}, process ${candidate.id}, ${
              index + 1
            } of ${candidates.length} of its type: ${error.message}`
          )
        ))
    )
    if (Option.isNone(faulted)) continue
    const { process, errorMode } = faulted.value
    const ended = yield* Effect.sync(process.ended).pipe(
      Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("100 millis") }),
      Effect.timeoutOption(browserEventBound)
    )
    assert.isTrue(Option.isSome(ended), `${target.name} ended after its fast fail`)
    const exitCode = yield* process.exitCode
    if (exitCode !== undefined && !WindowsCrashes.endedByCrash(exitCode)) continue
    yield* Effect.sleep(afterTheEnd)
    return {
      process: target.name,
      errorMode,
      exitCode,
      appeared: yield* appearedSince(launched, ids, before)
    }
  }
  return assert.fail(`no process of ${target.name}'s type ran until its fast fail ended it`)
})

layer(NodeServices.layer, { excludeTestServices: true })("Crash dumps on Windows", (it) => {
  // Patch "Leave Windows Error Reporting no crash dumps": without it, a
  // browser started at error mode 0 gave Crashpad's handler mode 0, and
  // without its hook, the browser and some of its renderers were read
  // without the flag in some launches, after Windows' own functions had
  // taken it away.
  for (const headless of [true, false]) {
    it.effect.skipIf(!windows)(
      `starts every process of the browser's with Windows Error Reporting's crash handling off, ${
        headless ? "headless" : "headed"
      }`,
      () =>
        Effect.gen(function*() {
          const { launched, browser } = yield* launchAtErrorModeZero(headless)
          yield* Page.open(yield* BrowserContext.make(launched))
          const processes = yield* WindowsCrashes.readLaunch(browser, executable(), launched.userDataDir)
          assert.isTrue(
            processes.some((process) => WindowsCrashes.processType(process.arguments) === "crashpad-handler"),
            "the browser runs Crashpad's handler"
          )
          assert.deepStrictEqual(
            processes
              .filter((process) => (process.errorMode & WindowsCrashes.SEM_NOGPFAULTERRORBOX) === 0)
              .map((process) =>
                `${process.id} ${WindowsCrashes.processType(process.arguments)}: 0x${process.errorMode.toString(16)}`
              ),
            [],
            "every process of the launch has SEM_NOGPFAULTERRORBOX"
          )
        })
    )
  }

  // Patch "Write no dump of Crashpad's handler on Windows": without it, the
  // handler was monitored in a launch with a probability of one half, and a
  // second handler wrote a dump of it into the crash database; in the other
  // launches, the fallback handler did. Six launches, so that a build without
  // it leaves a dump in each, by the monitor in the monitored ones and by the
  // fallback handler in the others, and the case shows which; a build that
  // monitors the handler again fails the case in all but one run of 64,
  // whatever else it writes.
  it.effect.skipIf(!crashesProcesses)(
    "leaves no dump of Crashpad's handler that crashes through its exception filters",
    () =>
      Effect.gen(function*() {
        const launches = yield* Effect.forEach(
          Array.from({ length: 6 }, (_, index) => index + 1),
          (number) =>
            Effect.scoped(crashHandler("through its filters")).pipe(Effect.map((crashed) => ({ number, ...crashed })))
        )
        assert.deepStrictEqual(
          launches.filter(({ monitored, appeared }) => monitored || appeared.length > 0),
          [],
          "no launch monitors Crashpad's handler, and none leaves anything of its crash"
        )
      }),
    360_000
  )

  // Patch "Leave Windows Error Reporting no crash dumps": without it, a fast
  // fail of the handler, which its filters do not see, left Windows Error
  // Reporting's dump of it, chrome.exe.<pid>.dmp, in its LocalDumps folder.
  // Only where its LocalDumps settings save one, as on a hosted runner.
  it.effect.skipIf(!crashesProcesses || werFolders.length === 0)(
    "leaves Windows Error Reporting no dump of Crashpad's handler that ends by a fast fail",
    () =>
      Effect.gen(function*() {
        const { appeared, exitCode } = yield* crashHandler("fast fail")
        assert.strictEqual(
          exitCode,
          WindowsCrashes.FAST_FAIL_EXIT_CODE,
          `Crashpad's handler ended by a fast fail: it ended with 0x${exitCode?.toString(16)}`
        )
        assert.deepStrictEqual(appeared, [], "nothing of the handler's crash where a dump could be")
      })
  )

  // Patch "Leave Windows Error Reporting no crash dumps", its hook: Windows'
  // own GetLongPathNameW, PathFileExistsW and DirectWrite's file opening each
  // set a process's error mode without the flag and set the saved one back,
  // so two at once leave it without the flag. In each process type, the case
  // sets the mode as GetLongPathNameW does, by a SetErrorMode call run in the
  // process, reads it back, then ends the process by a fast fail, which no
  // exception filter of it sees and no job of it stops. Without the hook, the
  // mode read was the one set in every process type, and each fast fail left
  // chrome.exe.<pid>.dmp in Windows Error Reporting's LocalDumps folder,
  // which is read only where that folder is set, as on a hosted runner.
  it.effect.skipIf(!crashesProcesses)(
    "keeps Windows Error Reporting's crash handling off in every process type, whatever Windows sets its error mode to",
    () =>
      Effect.gen(function*() {
        const results = yield* Effect.forEach(processTypes, (target) => Effect.scoped(setAndFastFail(target)))
        assert.deepStrictEqual(
          results.filter(({ appeared, errorMode, exitCode }) =>
            (errorMode & WindowsCrashes.SEM_NOGPFAULTERRORBOX) === 0 ||
            exitCode !== WindowsCrashes.FAST_FAIL_EXIT_CODE || appeared.length > 0
          ).map(({ appeared, errorMode, exitCode, process }) => ({
            process,
            errorMode: `0x${errorMode.toString(16)}`,
            exitCode: exitCode === undefined ? "none" : `0x${exitCode.toString(16)}`,
            appeared
          })),
          [],
          "each process kept the flag, ended by its fast fail, and left nothing where a dump could be"
        )
      }),
    300_000
  )

  // On Windows, as the driver's integration case on Linux and macOS: a
  // Session's GPU process and renderer crash, the renderer after it has
  // asked for a dump without crashing, as Chromium does when some of its
  // checks fail, and nothing of them is written, while the Session is open
  // nor once it has closed. Its pages' data is in their memory.
  it.effect.skipIf(!crashesProcesses)(
    "writes no dump of a Session's processes, while it is open nor once it has closed",
    () =>
      Effect.gen(function*() {
        const { launched, browser } = yield* launchAtErrorModeZero(true)
        // A Session as the Engine makes one on Windows, where it presents the
        // machine: by Xrio.createSessionContext, with no Persona.
        const sessionScope = yield* Scope.make()
        const session = yield* BrowserContext.make(launched, { session: {} }).pipe(Scope.provide(sessionScope))
        const page = yield* Page.open(session).pipe(Scope.provide(sessionScope))

        // Chromium handles a debug URL without navigating to it, so each
        // `Page.navigate` here answers at once; the GPU process's only as if
        // typed in the address bar. The GPU process to crash is chosen before
        // the launch's processes are read, and counted with them, whichever
        // the browser runs by then. It is held by one handle, on which it is
        // checked as the launch's, so that its ID stays its own, and its end
        // is read from it.
        const { processInfo } = yield* launched.send("SystemInfo.getProcessInfo", {})
        const listedGpu = processInfo.find((info) => info.type === "GPU")
        assert.isDefined(listedGpu, "the browser runs a GPU process")
        const gpu = yield* WindowsCrashes.followProcess(listedGpu.id, launched.userDataDir, "gpu-process")
        const ids = WindowsCrashes.launchIds(
          yield* WindowsCrashes.readLaunch(browser, executable(), launched.userDataDir),
          [gpu.id]
        )
        const before = yield* dumpPlaces(launched, ids)
        yield* Effect.ignore(page.send("Page.navigate", { url: "chrome://gpucrash/", transitionType: "address_bar" }))
        const ended = yield* Effect.sync(gpu.ended).pipe(
          Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (done) => done }),
          Effect.timeoutOption(browserEventBound)
        )
        assert.isTrue(Option.isSome(ended), "the GPU process ended")
        // The request reaches the GPU process the browser runs when it takes
        // it. One that ended by a crash is that process, since nothing else
        // here crashes it; one that ended otherwise was replaced before the
        // request, and the dump of the one it reached would go uncounted.
        const exitCode = yield* gpu.exitCode
        assert.isTrue(
          exitCode !== undefined && WindowsCrashes.endedByCrash(exitCode),
          `the GPU process the case counts is the one the request crashed: it ended with 0x${exitCode?.toString(16)}`
        )

        // The launch's renderers, the page's among them, each held by one
        // handle, as the GPU process is: DevTools names no target's process.
        // One that ends early, as a spare renderer may, is passed over, since
        // the case then needs one of those held to end by a crash.
        const renderers = yield* Effect.forEach(
          (yield* WindowsCrashes.readLaunch(browser, executable(), launched.userDataDir)).filter((read) =>
            WindowsCrashes.processType(read.arguments) === "renderer"
          ),
          (read) => Effect.option(WindowsCrashes.followProcess(read.id, launched.userDataDir, "renderer"))
        ).pipe(Effect.map((followed) => followed.filter(Option.isSome).map((some) => some.value)))

        // The renderer asks for a dump without crashing, and still answers
        // after it. Then it crashes, which may leave no answer. Chromium
        // gives a debug URL it handled the same reply as one it refused,
        // `net::ERR_ABORTED` and no navigation, so the reply is checked for
        // that alone. That the browser takes the page's debug URLs is shown
        // by the renderer's end by a crash: it refuses them only by policy,
        // DevTools kept from the page or a block list that names them, and
        // this launch sets neither.
        const targetCrashed = yield* page.listen("Inspector.targetCrashed")
        const dumpReply = yield* page.send("Page.navigate", { url: "chrome://crashdump/" }).pipe(
          Effect.timeout(browserEventBound)
        )
        assert.deepStrictEqual(
          { errorText: dumpReply.errorText, loaderId: dumpReply.loaderId },
          { errorText: "net::ERR_ABORTED", loaderId: undefined },
          "the browser took the dump request as a debug URL, with no navigation"
        )
        yield* page.send("Page.getFrameTree", {}).pipe(Effect.timeout(browserEventBound))
        yield* Effect.ignore(page.send("Page.navigate", { url: "chrome://crash/" }))
        const crashed = yield* Stream.runHead(targetCrashed).pipe(Effect.timeoutOption(browserEventBound))
        assert.isTrue(Option.isSome(crashed) && Option.isSome(crashed.value), "the page's renderer crashed")
        const crashedRenderer = yield* Effect.forEach(renderers, (renderer) => renderer.exitCode).pipe(
          Effect.map((codes) => codes.some((code) => code !== undefined && WindowsCrashes.endedByCrash(code))),
          Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (found) => found }),
          Effect.timeoutOption(browserEventBound)
        )
        assert.isTrue(Option.isSome(crashedRenderer), "a renderer the case holds, the page's, ended by a crash")
        yield* Effect.sleep(afterTheEnd)
        assert.deepStrictEqual(yield* appearedSince(launched, ids, before), [], "nothing while the Session is open")

        // The scope's close asks the browser to dispose of the Session and
        // does not wait for it, so the case waits until the browser no longer
        // lists it.
        yield* Scope.close(sessionScope, Exit.void)
        const disposed = yield* launched.send("Target.getBrowserContexts", {}).pipe(
          Effect.map(({ browserContextIds }) => !browserContextIds.includes(session.id)),
          Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (gone) => gone }),
          Effect.timeoutOption(browserEventBound)
        )
        assert.isTrue(Option.isSome(disposed), "the browser disposed of the Session")
        yield* Effect.sleep(afterTheEnd)
        assert.deepStrictEqual(yield* appearedSince(launched, ids, before), [], "nothing once it has closed")
      })
  )
})
