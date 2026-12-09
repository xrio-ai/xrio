// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Duration, Effect, FileSystem, Schedule } from "effect"
import { basename, join } from "node:path"
import { browserEventBound, follow, launch, type Launched } from "./Launch.ts"
import * as WindowsCrashes from "./WindowsCrashes.ts"

/**
 * On Windows, three writers could leave a dump of Crashpad's handler on disk:
 * a second handler that monitors it, a fallback handler, and Windows Error
 * Reporting. The handler is the one process of the browser's that tells no
 * handler to write nothing, so the cases crash it; a crash of any other
 * process, Crashpad's handler sees and writes nothing of. Each case starts
 * the browser with an error mode of 0, as a program started with that mode
 * would, rather than with Node's, which already holds the flag that keeps
 * Windows Error Reporting away.
 */
const windows = process.platform === "win32"

/**
 * How long after Crashpad's handler has ended a case looks for a dump of it,
 * a wait meant to run out. Each writer finishes while the handler waits for
 * it, before it ends, and the measurement that found them read every dump 3
 * seconds after the handler ended.
 */
const afterTheEnd = Duration.seconds(3)

/**
 * The folders Windows Error Reporting may save a dump of chrome.exe in, by
 * this machine's `LocalDumps` settings; none where it saves none. A hosted
 * Windows runner has the global key, with no folder of its own, so there it
 * saves in `%LOCALAPPDATA%\CrashDumps`.
 */
const werFolders = windows ? Effect.runSync(WindowsCrashes.localDumpFolders()) : []

/** Every file and folder under `folder`, as paths under it; none where it does not exist. */
const entriesUnder = Effect.fn("CrashDumps.entriesUnder")(function*(folder: string) {
  const fileSystem = yield* FileSystem.FileSystem
  if (!(yield* fileSystem.exists(folder))) return new Set<string>()
  return new Set((yield* fileSystem.readDirectory(folder, { recursive: true })).map((entry) => join(folder, entry)))
})

/**
 * What could hold a dump of the launch's processes: its Crashpad database,
 * `<user data dir>\Crashpad` on Windows, and Windows Error Reporting's
 * folders. Each is read whole, so that a dump under any name counts.
 */
const dumpPlaces = Effect.fn("CrashDumps.dumpPlaces")(function*(launched: Launched) {
  const places = yield* Effect.forEach([join(launched.userDataDir, "Crashpad"), ...werFolders], entriesUnder)
  return new Set(places.flatMap((entries) => Array.from(entries)))
})

/** Starts the browser as `launch` does, but with an error mode of 0, and gives it and its own process's ID. */
const launchAtErrorModeZero = Effect.fn("CrashDumps.launchAtErrorModeZero")(function*(headless: boolean) {
  const launched = yield* WindowsCrashes.withErrorMode(0, launch([], undefined, {}, undefined, undefined, headless))
  const { processInfo } = yield* launched.send("SystemInfo.getProcessInfo", {})
  const browser = processInfo.find((info) => info.type === "browser")
  assert.isDefined(browser, "the browser names its own process")
  return { launched, browser: browser.id }
})

/** The executable of the build under test, whose processes alone the cases read. */
const executable = () => basename(process.env["XRIO_BROWSER_PATH"] ?? "chrome.exe")

/** Crashpad's handler the browser `browser` started, read. */
const handlerOf = Effect.fn("CrashDumps.handlerOf")(function*(browser: number) {
  const handler = (yield* WindowsCrashes.readTree(browser, executable())).find((read) =>
    read.parent === browser && WindowsCrashes.processType(read.commandLine) === "crashpad-handler"
  )
  assert.isDefined(handler, "the browser runs Crashpad's handler")
  return handler
})

/**
 * Faults Crashpad's handler of a browser started at error mode 0, by
 * `fault`, waits for it to end, then gives every file and folder that
 * appeared where a dump could be, and whether the handler was monitored.
 */
const crashHandler = Effect.fn("CrashDumps.crashHandler")(function*(fault: WindowsCrashes.Fault) {
  const { launched, browser } = yield* launchAtErrorModeZero(true)
  const handler = yield* handlerOf(browser)
  // Followed by a handle, since Windows may give its ID to another process once it ends.
  const followed = yield* follow({ id: handler.id, type: "crashpad-handler" })
  const before = yield* dumpPlaces(launched)
  yield* WindowsCrashes.startFault(handler.id, fault)
  const ended = yield* Effect.sync(followed.ended).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("100 millis") }),
    Effect.timeoutOption(browserEventBound)
  )
  assert.isTrue(ended._tag === "Some", "Crashpad's handler ended after its fault")
  yield* Effect.sleep(afterTheEnd)
  const appeared = [...(yield* dumpPlaces(launched))].filter((entry) => !before.has(entry))
  return { monitored: WindowsCrashes.hasSwitch(handler.commandLine, "--monitor-self"), appeared }
})

layer(NodeServices.layer, { excludeTestServices: true })("Crash dumps on Windows", (it) => {
  // Patch "Leave Windows Error Reporting no crash dumps": without it, a
  // browser started at error mode 0 gave Crashpad's handler mode 0, and,
  // headed, its renderers and utilities lacked the flag too.
  for (const headless of [true, false]) {
    it.effect.skipIf(!windows)(
      `starts every process with Windows Error Reporting's crash handling off, ${headless ? "headless" : "headed"}`,
      () =>
        Effect.gen(function*() {
          const { launched, browser } = yield* launchAtErrorModeZero(headless)
          yield* Page.open(yield* BrowserContext.make(launched))
          const read = yield* WindowsCrashes.readTree(browser, executable())
          const types = new Set(read.map((process) => WindowsCrashes.processType(process.commandLine)))
          for (const type of ["browser", "crashpad-handler", "renderer"]) {
            assert.isTrue(types.has(type), `the browser runs a process of type ${type}`)
          }
          const without = read.filter((process) => (process.errorMode & WindowsCrashes.SEM_NOGPFAULTERRORBOX) === 0)
          assert.deepStrictEqual(
            without.map((process) =>
              `${WindowsCrashes.processType(process.commandLine)} ${process.id}: 0x${process.errorMode.toString(16)}`
            ),
            [],
            "every process of the browser's has SEM_NOGPFAULTERRORBOX"
          )
        })
    )
  }

  // Patch "Write no dump of Crashpad's handler on Windows": without it, the
  // handler was monitored in a launch with a probability of one half, and a
  // second handler wrote a dump of it into the crash database; in the other
  // launches, a fallback handler did. Six launches, so that a build without
  // it leaves a dump in each, by the monitor in some and by the fallback
  // handler in the others, and the case shows which; that a launch is
  // monitored at all fails a build that has it back, in all but one of 64
  // runs.
  it.effect.skipIf(!windows)(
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

  // Patch "Leave Windows Error Reporting no crash dumps": without it, a fault
  // of the handler that its filters did not see left Windows Error
  // Reporting's dump of it, chrome.exe.<pid>.dmp, in its LocalDumps folder.
  // Only where its LocalDumps settings save one, as on a hosted runner.
  it.effect.skipIf(!windows || werFolders.length === 0)(
    "leaves Windows Error Reporting no dump of Crashpad's handler that crashes around its filters",
    () =>
      Effect.gen(function*() {
        const { appeared } = yield* crashHandler("around its filters")
        assert.deepStrictEqual(appeared, [], "nothing of the handler's crash where a dump could be")
      })
  )
})
