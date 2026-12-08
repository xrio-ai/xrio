// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Browser, Connection, PipeTransport } from "@xrio-dev/driver"
import { NodeFfi } from "@xrio-dev/engine"
import { Clock, Deferred, Duration, Effect, Exit, FileSystem, PlatformError, Schedule, Schema, Scope } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"

/**
 * The parity tests cannot run because no build of Xrio Browser is named.
 */
class ParitySetupError extends Schema.TaggedError<ParitySetupError>()("ParitySetupError", {
  message: Schema.String
}) {}

/**
 * Processes a browser's close waited for were still running when the wait
 * ended, after the browser's own end. Nothing else would end them: the
 * spawner ends a browser's child processes only while the browser runs.
 */
class BrowserProcessesLeft extends Schema.TaggedError<BrowserProcessesLeft>()("BrowserProcessesLeft", {
  message: Schema.String
}) {}

/** One of the browser's child processes, as `SystemInfo.getProcessInfo` gives it. */
export interface ChildProcessInfo {
  readonly id: number
  /** What the process is, such as `renderer`, `gpu-process` or a utility's service. */
  readonly type: string
}

/** A process a browser's close waits for, followed by `follow` since it was listed. */
export interface Followed extends ChildProcessInfo {
  /** Whether the process has ended. */
  readonly ended: () => boolean
}

/**
 * The browser's child processes, as `SystemInfo.getProcessInfo` gives them,
 * or none if the browser does not answer.
 */
export const childProcesses = Effect.fn("Launch.childProcesses")(function*(connection: Connection.Connection) {
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {}, { timeout: Duration.seconds(5) })
  return processInfo.filter((info) => info.type !== "browser").map(({ id, type }) => ({ id, type }))
}, Effect.orElseSucceed((): ReadonlyArray<ChildProcessInfo> => []))

/**
 * Whether a process of this ID has not ended. Node's test sends no signal; on
 * Windows it reads whether the process has its exit code yet.
 */
export const running = (id: number): boolean => {
  try {
    process.kill(id, 0)
    return true
  } catch (error) {
    // The process exists, but this user may not signal it.
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

// What `node:ffi` takes for the functions of `kernel32.dll` that follow a
// process by a handle, in their C order. A handle is a pointer, which it
// gives and takes as a bigint.
const processSignatures = {
  OpenProcess: { arguments: ["uint32", "int32", "uint32"], return: "pointer" },
  WaitForSingleObject: { arguments: ["pointer", "uint32"], return: "uint32" },
  CloseHandle: { arguments: ["pointer"], return: "int32" }
} as const

/** The functions of `kernel32.dll` that open a process, tell whether it has ended, and close the handle. */
interface ProcessFunctions {
  readonly OpenProcess: (access: number, inherit: number, id: number) => bigint
  readonly WaitForSingleObject: (handle: bigint, milliseconds: number) => number
  readonly CloseHandle: (handle: bigint) => number
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface ProcessFfi {
  readonly dlopen: (path: string, signatures: typeof processSignatures) => { readonly functions: ProcessFunctions }
}

const isProcessFfi = (module: object | undefined): module is ProcessFfi => NodeFfi.offers(module)

/** The right to wait for a process, all a handle here needs. */
const SYNCHRONIZE = 0x00100000
/** What `WaitForSingleObject` gives for a process that has ended. */
const WAIT_OBJECT_0 = 0

let processFunctions: ProcessFunctions | undefined

/** The functions above, opened once, or undefined where this Node has no `node:ffi`. */
const windowsProcesses = (): ProcessFunctions | undefined => {
  if (processFunctions === undefined) {
    const module = NodeFfi.load()
    if (isProcessFfi(module)) processFunctions = module.dlopen("kernel32.dll", processSignatures).functions
  }
  return processFunctions
}

/**
 * Follows the process `info` names, from now until the scope closes. On
 * Windows, which gives an ended process's ID to another, it is followed by a
 * handle opened now, so that it reads as ended once it has, whatever process
 * takes its ID; a process that ended between its listing and this open
 * leaves its ID free for those few milliseconds. Elsewhere, and where
 * Windows does not open it, it is followed by its ID.
 */
export const follow = Effect.fn("Launch.follow")(function*(info: ChildProcessInfo) {
  const functions = process.platform === "win32" ? windowsProcesses() : undefined
  const handle = functions === undefined ? 0n : functions.OpenProcess(SYNCHRONIZE, 0, info.id)
  if (functions === undefined || handle === 0n) {
    return { ...info, ended: () => !running(info.id) } satisfies Followed
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => functions.CloseHandle(handle)))
  return { ...info, ended: () => functions.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0 } satisfies Followed
})

/**
 * Waits until every one of `processes` has ended, for `bound`, and fails
 * naming those still running after it, each with its type.
 */
export const processesEnded = Effect.fn("Launch.processesEnded")(function*(
  processes: ReadonlyArray<Followed>,
  bound: Duration.Input
) {
  yield* Effect.sync(() => processes.every((followed) => followed.ended())).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("50 millis") }),
    Effect.timeoutOrElse({
      duration: bound,
      orElse: () =>
        Effect.fail(
          new BrowserProcessesLeft({
            message: `Still running ${Duration.format(Duration.fromInputUnsafe(bound))} after the browser's end: ${
              processes.filter((followed) => !followed.ended()).map(({ id, type }) => `${id} (${type})`).join(", ")
            }`
          })
        )
    })
  )
})

/**
 * What closing a launched browser takes, each part narrow, so that a test
 * can stand in for the browser.
 */
export interface Closing {
  /**
   * Reads the browser's child processes where they are waited for, and gives
   * the latest read that listed any, or none.
   */
  readonly children: Effect.Effect<ReadonlyArray<Followed>>
  /** Asks the browser to close. A failed ask is left to the exit wait. */
  readonly close: Effect.Effect<void>
  /** Waits for the browser's exit. */
  readonly exit: Effect.Effect<void>
  /** Waits, for a bound of its own, for the browser's processes to close their stderr. */
  readonly drain: Effect.Effect<void>
  /** Kills the browser, and waits for its end. */
  readonly kill: Effect.Effect<void>
  /** The processes of a test's own that the close waits for, beside the browser's children. */
  readonly waited: () => ReadonlyArray<Followed>
}

/**
 * Closes a browser: reads its child processes, asks it to close, waits for
 * its exit for `bound`, and lets its stderr drain. A browser that has not
 * exited by then is killed. Once it has ended, whether by itself during the
 * wait or the drain or by the kill, its children as last read and the
 * processes in `waited` are waited for, for `bound` again, and any still
 * running fail the close with `BrowserProcessesLeft`: the spawner ends them
 * only while the browser runs, and on Windows only where it reaches
 * `taskkill.exe`, without which Node kills the browser alone.
 */
export const closeLaunched = Effect.fn("Launch.closeLaunched")(function*(closing: Closing, bound: Duration.Input) {
  const children = yield* closing.children
  yield* closing.close
  const exited = yield* Deferred.make<void>()
  yield* closing.exit.pipe(Effect.andThen(Deferred.succeed(exited, undefined)), Effect.forkChild)
  yield* Deferred.await(exited).pipe(Effect.timeoutOption(bound))
  yield* closing.drain
  if (!(yield* Deferred.isDone(exited))) yield* closing.kill
  yield* processesEnded([...children, ...closing.waited()], bound)
})

/**
 * Whether a removal failed because something still held a file: the file
 * busy (`EBUSY`), or, on Windows, pending deletion (`EPERM`).
 */
const heldFile = (error: PlatformError.PlatformError): boolean => {
  const cause = error.reason._tag === "BadArgument" ? undefined : error.reason.cause
  return cause instanceof Error && "code" in cause && (cause.code === "EBUSY" || cause.code === "EPERM")
}

/**
 * Removes a browser's profile, and returns the first failure that was tried
 * again, if one was. On Windows, removals have failed on files the browser
 * wrote as it closed, after every process the close waits for had ended: in
 * one run of the parity project on a hosted runner, 6 of about 150. In
 * another, which recorded each launch, every one of 134 browsers exited by
 * itself, each of their child processes ended, and every removal succeeded
 * at once. What held the files was not found. So with `retryHeld`, by
 * default on Windows alone, a removal that fails on a held file is tried
 * again every 100 ms until 5 seconds have passed since its first failure,
 * with a warning when it was needed, and fails as before after that.
 */
export const removeProfile = Effect.fn("Launch.removeProfile")(function*(
  directory: string,
  retryHeld: boolean = process.platform === "win32"
) {
  const fileSystem = yield* FileSystem.FileSystem
  const started = yield* Clock.currentTimeMillis
  const triedAgain = (error: PlatformError.PlatformError) => retryHeld && heldFile(error)
  let held: PlatformError.PlatformError | undefined
  yield* fileSystem.remove(directory, { recursive: true, force: true }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        if (held === undefined && triedAgain(error)) held = error
      })
    ),
    Effect.retry({
      while: triedAgain,
      schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "5 seconds" }))
    })
  )
  if (held !== undefined) {
    yield* Effect.logWarning("A browser's profile was removed only when tried again").pipe(
      Effect.annotateLogs({
        directory,
        first: held.message,
        took: `${(yield* Clock.currentTimeMillis) - started} ms`
      })
    )
  }
  return held
})

/**
 * A temporary directory for a browser's profile, which `removeProfile`
 * removes with the scope.
 */
const temporaryProfile = Effect.fn("Launch.temporaryProfile")(function*(prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix }),
    (directory) => Effect.orDie(removeProfile(directory))
  )
})

/**
 * Selects native eligibility comparison entries while keeping the driver's
 * other request settings. Empty lists use Chromium's eligibility defaults.
 */
export const eligibilitySettings = (
  disabledFeatures: ReadonlyArray<string> = [],
  enabledFeatures: ReadonlyArray<string> = []
): Browser.RequestSettings => ({
  ...Browser.requestSettings,
  disabledFeatures: [
    ...Browser.requestSettings.disabledFeatures.filter((feature) => feature !== "AimServerRequestOnStartupEnabled"),
    ...disabledFeatures
  ],
  enabledFeatures: [
    ...Browser.requestSettings.enabledFeatures.filter((feature) =>
      feature.split(":")[0] !== "AimEligibilityServiceIdentityImprovements"
    ),
    ...enabledFeatures
  ]
})

/**
 * The default screen the driver's switches are built with, for a launch here
 * and for a test that reads those switches, so the two cannot drift. A
 * display test can give the browser another, and a launch that leaves out the
 * driver's screen switches gives it none.
 */
export const launchScreen = { width: 1920, height: 1080 }

/**
 * Starts the browser, normally headless as the Engine does: with the driver's
 * switches and request settings plus `extraSwitches`, and
 * controlled over the pipe. The browser is the build of Xrio Browser named by
 * `XRIO_BROWSER_PATH`; without it the tests fail
 * rather than skip, since a parity run that checked nothing must not pass.
 *
 * Returns the connection, an `exitCode` effect so a regression can check
 * clean shutdown, the `userDataDir` the browser was started with, and
 * `waitFor`, which follows a process of a test's own, by its ID and a type
 * to name it by, for the scope to wait for after the browser's end, beside
 * the browser's child processes on Windows.
 *
 * `existingUserDataDir` lets a regression prepare installed components before
 * launch. Its caller owns that directory, its `Local State` and `Preferences`
 * included; otherwise this creates and removes a temporary user data directory
 * prepared as the driver prepares one (`Browser.prepareUserDataDir`).
 * `environmentOverrides` passes scoped fixture paths through the same driver
 * environment filter without changing the environment of other tests.
 * Variables outside that filter's allowlist are still omitted.
 * `requestSettings` defaults to the driver's production settings. Native
 * control may change the setting it measures and keep the others.
 * Supply feature lists and sync through this argument, not `extraSwitches`:
 * Chromium keeps only the last feature list and cannot undo `--disable-sync`.
 * The driver's switches remain last. Native display controls may replace
 * only the default headless screen snapshot through `--screen-info`.
 * `executablePath` selects a scoped copy when a fixture changes installed
 * resources, without changing the shared build or the test environment.
 * Set `headless` to false to test a headed launch.
 * `stderrDirectory` overrides the directory named by `XRIO_BROWSER_LOG_DIR`
 * for a regression that tests the capture without changing global state.
 * `droppedDriverSwitches` leaves those of the driver's switches out, for a
 * regression that shows the browser holds without them, as when a user starts
 * it without the Engine.
 *
 * Closing the scope closes the browser as `closeLaunched` says, with
 * `browserExitBound`: it asks the browser to close, waits for its exit, and
 * kills it if it has not exited; once it has ended, its child processes on
 * Windows, as it listed them just before it was asked to close, and the
 * processes given to `waitFor` are waited for, and any still running fail
 * the close with `BrowserProcessesLeft`. A temporary user data directory is
 * then removed by `removeProfile`, which on Windows tries again for a few
 * seconds on a file still held; its removal is a finalizer of its own, run
 * whether the close succeeded or not. With `XRIO_BROWSER_LOG_DIR`, each
 * browser's complete stderr goes to a `parity-*.log` file there, which the
 * native-assertion checker reads, and before it is killed the browser gets
 * as long as `Browser.keepStderrIn` waits for its processes to close their
 * stderr. Without it, stderr is ignored and a failed launch must be run by
 * hand to see its output.
 */
export const launch = Effect.fn("Launch.launch")(function*(
  extraSwitches: ReadonlyArray<string> = [],
  existingUserDataDir?: string,
  environmentOverrides: Readonly<Record<string, string>> = {},
  requestSettings: Browser.RequestSettings = Browser.requestSettings,
  executablePath: string | undefined = process.env["XRIO_BROWSER_PATH"],
  headless: boolean = true,
  stderrDirectory?: string,
  droppedDriverSwitches: ReadonlyArray<string> = []
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  if (executablePath === undefined) {
    return yield* new ParitySetupError({
      message: "Name a build of Xrio Browser in XRIO_BROWSER_PATH: the parity tests check its patches"
    })
  }
  const options: Browser.LaunchOptions = {
    executablePath,
    headless,
    screen: launchScreen,
    webRtcPolicy: "default",
    environment: Browser.environmentFrom({ ...process.env, ...environmentOverrides })
  }
  const userDataDir = existingUserDataDir ??
    (yield* temporaryProfile("xrio-parity-").pipe(
      Effect.tap((created) => Browser.prepareUserDataDir(created))
    ))
  const nativeScreen = extraSwitches.some((argument) => argument.startsWith("--screen-info="))
  const allDriverSwitches = Browser.switches(options, userDataDir)
  // A switch to drop that the driver does not give, misspelled or renamed,
  // would leave the browser as the Engine starts it, and the regression
  // would pass without testing anything.
  const unknown = droppedDriverSwitches.filter((argument) => !allDriverSwitches.includes(argument))
  if (unknown.length > 0) {
    return yield* new ParitySetupError({
      message: `The driver gives none of these switches to leave out: ${unknown.join(" ")}`
    })
  }
  const driverSwitches = allDriverSwitches.filter((argument) =>
    (!nativeScreen || !argument.startsWith("--screen-info=")) && !droppedDriverSwitches.includes(argument)
  )
  const switches = [...extraSwitches, ...Browser.requestSwitches(requestSettings), ...driverSwitches]
  const logDirectory = stderrDirectory ?? process.env["XRIO_BROWSER_LOG_DIR"]
  const stderrFile = logDirectory === undefined ? undefined : `${logDirectory}/parity-${randomUUID()}.log`

  const handle = yield* spawner.spawn(
    ChildProcess.make(executablePath, switches, {
      env: options.environment,
      extendEnv: false,
      stdin: "ignore",
      stdout: "ignore",
      // A pipe is needed only when the scoped stderr reader below drains it.
      stderr: stderrFile === undefined ? "ignore" : "pipe",
      forceKillAfter: Duration.seconds(5),
      additionalFds: {
        [`fd${PipeTransport.commandFd}`]: { type: "input" },
        [`fd${PipeTransport.eventFd}`]: { type: "output" }
      }
    })
  )
  const stderr = stderrFile === undefined ? undefined : yield* Browser.keepStderrIn(handle.stderr, stderrFile)
  const connection = yield* Connection.make(yield* PipeTransport.make(handle))
  // On Windows nothing ends a browser's child processes with it, and its
  // network service has still held its files after the browser exited. They
  // are read just before the browser is asked to close: whenever a test asks
  // it, and as the scope closes, when it may already have closed. Only the
  // latest read is kept, since an earlier read's renderers may have ended
  // long before. Each is followed from its read, so that Windows giving its
  // ID to another process cannot make it look alive. Elsewhere the spawner
  // waits for the browser's process group. The handles go after the close,
  // with a scope of their own, since the close's own reads add to it.
  const handles = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(handles, Exit.void))
  let children: ReadonlyArray<Followed> = []
  const waited: Array<Followed> = []
  const readChildren = process.platform === "win32"
    ? childProcesses(connection).pipe(
      Effect.flatMap((read) => Effect.forEach(read, follow)),
      Scope.provide(handles),
      Effect.map((followed) => {
        if (followed.length > 0) children = followed
        return children
      })
    )
    : Effect.sync(() => children)
  const send: Connection.Connection["send"] = (method, ...rest) =>
    method === "Browser.close"
      ? Effect.andThen(readChildren, connection.send(method, ...rest))
      : connection.send(method, ...rest)
  const waitFor = Effect.fn("Launch.waitFor")(function*(id: number, type: string) {
    waited.push(yield* follow({ id, type }).pipe(Scope.provide(handles)))
  })
  // Added last, so it runs first: the browser closes itself while the
  // connection is still open, and its exit is waited for before it would be
  // killed. Its exit, not its pipe's close: the pipe closes while the browser
  // is still writing its profile, and on Windows a killed browser's files
  // stay open or pending deletion for a time after it ends, so removing the
  // directory then fails. The stderr reader records whether every process
  // closed its end, either way.
  yield* Effect.addFinalizer(() =>
    closeLaunched({
      children: readChildren,
      close: connection.send("Browser.close", {}, { timeout: Duration.seconds(5) }).pipe(Effect.ignore),
      exit: Effect.ignore(handle.exitCode),
      drain: stderr === undefined ? Effect.void : stderr.finish,
      kill: Effect.ignore(handle.kill({ forceKillAfter: Duration.seconds(5) })),
      waited: () => waited
    }, browserExitBound).pipe(Effect.orDie)
  )
  // As the driver does, a browser that started is one that answers.
  yield* connection.send("Browser.getVersion", {}, { timeout: Duration.seconds(30) })
  return { ...connection, send, exitCode: handle.exitCode, userDataDir, waitFor }
})

/** A browser `launch` started: its connection, and its exit code once it ends. */
export type Launched = Effect.Success<ReturnType<typeof launch>>

/**
 * How long a parity test waits for an event that should come: a page to
 * load, a report to appear, a process to end, a request to arrive, or one of
 * the test's own daemons, such as the speech service, to start. Use it for
 * every such wait, rather than a duration of the test's own, so that one
 * number holds what a loaded runner needs. In CI's runner image in November
 * 2026, beside a browser build at load averages near 120 to 143, waits of 10
 * seconds ran out in eight cases of six files. How late those events came was
 * not measured: 30 seconds is a chosen margin of three times the bound that
 * ran out, to change on evidence. A wait meant to run out, where its end is
 * the answer, as in "no event within", is not a bound on an event and keeps a
 * named duration of its own. A browser's exit has its own bound,
 * `browserExitBound`.
 */
export const browserEventBound = "30 seconds"

/**
 * How long a parity test waits for a browser to exit once it is told to
 * close. An exit takes a median of 100 to 400 ms, but a loaded host slows it
 * far more than it slows a page. Measured in SessionPermissions' browsers in
 * CI's runner image in November 2026, an exit passed 10 seconds from a host
 * load of 50, on about 9 of 100 exits at loads above 100, and took up to 85
 * seconds, so this allows 90. A case with less than 90 seconds of its limit
 * left fails on that limit instead.
 */
export const browserExitBound = "90 seconds"

/** Closes a browser `launch` started, which must then exit cleanly. */
export const closeBrowser = Effect.fn("Launch.closeBrowser")(function*(browser: Launched) {
  yield* browser.send("Browser.close", {}).pipe(Effect.ignore)
  assert.strictEqual(yield* browser.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
})

/**
 * Starts the browser as `launch` does, on a user data directory of its own
 * that holds only `Default/Preferences`, the regular profile's preferences as
 * Chromium keeps them, written from `preferences`; nothing else of the
 * driver's own preparation. The directory goes with the scope.
 * `extraSwitches` are passed on as `launch` takes them.
 */
export const launchWithPreferences = Effect.fn("Launch.launchWithPreferences")(function*(
  preferences: unknown,
  extraSwitches: ReadonlyArray<string> = []
) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* temporaryProfile("xrio-parity-preferences-")
  yield* fileSystem.makeDirectory(`${directory}/Default`)
  yield* fileSystem.writeFileString(`${directory}/Default/Preferences`, JSON.stringify(preferences))
  return yield* launch(extraSwitches, directory)
})

/**
 * A time `milliseconds` from now as Chromium's preferences keep it:
 * microseconds since 1601.
 */
export const chromiumTime = (milliseconds: number = 0): number =>
  (Date.now() + milliseconds + 11_644_473_600_000) * 1000
