// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Browser, Connection, PipeTransport } from "@xrio-ai/driver"
import { NodeFfi } from "@xrio-ai/engine"
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  PlatformError,
  Result,
  Schedule,
  Schema,
  Scope
} from "effect"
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
 * ended; the browser itself may not have ended either. Nothing else would
 * end them: the spawner ends a browser's child processes only while the
 * browser runs.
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

// What `node:ffi` takes for the functions that follow a process by a
// handle, in their C order, by the library that holds them. A handle is a
// pointer, which it gives and takes as a bigint.
export const kernelSignatures = {
  WaitForSingleObject: { arguments: ["pointer", "uint32"], return: "uint32" },
  CloseHandle: { arguments: ["pointer"], return: "int32" }
} as const
export const ntSignatures = {
  NtOpenProcess: { arguments: ["buffer", "uint32", "buffer", "buffer"], return: "uint32" }
} as const

/** The functions of Windows that open a process, tell whether it has ended, and close the handle. */
export interface ProcessFunctions {
  /**
   * From `ntdll.dll`: opens the process `clientId` names, writes its handle
   * into `handle`, and gives the status of the open, 0 when it opened.
   */
  readonly NtOpenProcess: (handle: Buffer, access: number, objectAttributes: Buffer, clientId: Buffer) => number
  /** From `kernel32.dll`. */
  readonly WaitForSingleObject: (handle: bigint, milliseconds: number) => number
  /** From `kernel32.dll`. */
  readonly CloseHandle: (handle: bigint) => number
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface ProcessFfi {
  readonly dlopen: {
    (
      path: string,
      signatures: typeof kernelSignatures
    ): { readonly functions: Pick<ProcessFunctions, "WaitForSingleObject" | "CloseHandle"> }
    (path: string, signatures: typeof ntSignatures): { readonly functions: Pick<ProcessFunctions, "NtOpenProcess"> }
  }
}

const isProcessFfi = (module: object | undefined): module is ProcessFfi => NodeFfi.offers(module)

// From the Windows SDK's `winnt.h`, `winbase.h`, `winternl.h` and `ntstatus.h`.
/** The right to wait for a process, all a handle here needs. */
const SYNCHRONIZE = 0x00100000
/** What `WaitForSingleObject` gives for a process that has ended. */
const WAIT_OBJECT_0 = 0
/** The size of `OBJECT_ATTRIBUTES` on 64-bit Windows. */
const OBJECT_ATTRIBUTES_SIZE = 48
/** The size of `CLIENT_ID`, a process's ID and a thread's, on 64-bit Windows. */
const CLIENT_ID_SIZE = 16
/** What `NtOpenProcess` gives for an ID no process has. */
export const STATUS_INVALID_CID = 0xc000000b

let processFunctions: ProcessFunctions | undefined

/** The functions above, opened once, or undefined where this Node has no `node:ffi`. */
const windowsProcesses = (): ProcessFunctions | undefined => {
  if (processFunctions === undefined) {
    const module = NodeFfi.load()
    if (isProcessFfi(module)) {
      processFunctions = {
        ...module.dlopen("kernel32.dll", kernelSignatures).functions,
        ...module.dlopen("ntdll.dll", ntSignatures).functions
      }
    }
  }
  return processFunctions
}

/**
 * Opens the process of `id` with `access`, by default to wait for it, and
 * gives its handle, or the status Windows gave instead. `NtOpenProcess`
 * gives its status as its result. `OpenProcess` leaves its error for a
 * second call, `GetLastError`, and `node:ffi` keeps nothing of it between
 * the two, so a call the runtime makes between them could change it.
 */
export const openProcess = (
  functions: Pick<ProcessFunctions, "NtOpenProcess">,
  id: number,
  access: number = SYNCHRONIZE
) => {
  const handle = Buffer.alloc(8)
  // Names no object: an open by ID reads only the length.
  const objectAttributes = Buffer.alloc(OBJECT_ATTRIBUTES_SIZE)
  objectAttributes.writeUInt32LE(OBJECT_ATTRIBUTES_SIZE, 0)
  // The process, and no thread.
  const clientId = Buffer.alloc(CLIENT_ID_SIZE)
  clientId.writeBigUInt64LE(BigInt(id), 0)
  const status = functions.NtOpenProcess(handle, access, objectAttributes, clientId)
  return status === 0
    ? { _tag: "Opened" as const, handle: handle.readBigUInt64LE(0) }
    : { _tag: "Unopened" as const, status }
}

/**
 * Follows the process `info` names, from now until the scope closes. On
 * Windows, which gives an ended process's ID to another, it is followed by a
 * handle opened now, through `functions`, so that it reads as ended once it
 * has, whatever process takes its ID. One Windows has no process for, by
 * the status of the open, has ended, and reads so. One Windows does not open
 * for any other reason, as when it is denied, reads as running, with a
 * warning that gives the status: a process that runs but cannot be opened
 * must not read as ended, or its folder would be taken as free. Elsewhere,
 * and where this Node has no `node:ffi`, it is followed by its ID.
 */
export const follow = Effect.fn("Launch.follow")(function*(
  info: ChildProcessInfo,
  functions: ProcessFunctions | undefined = process.platform === "win32" ? windowsProcesses() : undefined
) {
  if (functions === undefined) return { ...info, ended: () => !running(info.id) } satisfies Followed
  // The open and its close's finalizer are one step, so that no
  // interruption between them leaves the handle open.
  const opened = yield* Effect.acquireRelease(
    Effect.sync(() => openProcess(functions, info.id)),
    (result) => result._tag === "Opened" ? Effect.sync(() => functions.CloseHandle(result.handle)) : Effect.void
  )
  if (opened._tag === "Unopened") {
    if (opened.status === STATUS_INVALID_CID) return { ...info, ended: () => true } satisfies Followed
    yield* Effect.logWarning("A process a browser's close waits for could not be opened, so it reads as running").pipe(
      Effect.annotateLogs({ id: info.id, type: info.type, status: `0x${opened.status.toString(16).padStart(8, "0")}` })
    )
    return { ...info, ended: () => false } satisfies Followed
  }
  const { handle } = opened
  return { ...info, ended: () => functions.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0 } satisfies Followed
})

/**
 * Waits until every one of `processes` has ended, for `bound`, and fails
 * naming those still running after it, each with its type, as read once
 * more at the bound, so that a process that ended since the last read does
 * not fail the wait.
 */
export const processesEnded = Effect.fn("Launch.processesEnded")(function*(
  processes: ReadonlyArray<Followed>,
  bound: Duration.Input
) {
  const stillRunning = () => processes.filter((followed) => !followed.ended())
  yield* Effect.sync(() => stillRunning().length === 0).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("50 millis") }),
    Effect.timeoutOption(bound)
  )
  const left = stillRunning()
  yield* left.length === 0 ? Effect.void : Effect.fail(
    new BrowserProcessesLeft({
      message: `Still running after a wait of ${Duration.format(Duration.fromInputUnsafe(bound))}: ${
        left.map(({ id, type }) => `${id} (${type})`).join(", ")
      }`
    })
  )
})

/**
 * Follows a launched browser's child processes on Windows, where nothing
 * ends them with the browser, and its network service has still held its
 * files after the browser exited. `read` reads them, follows each from its
 * read, and gives the latest read that listed any, since an earlier read's
 * renderers may have ended long before; elsewhere, where the spawner waits
 * for the browser's process group, it reads nothing and gives none. `send`
 * is `connection`'s own, but that it reads them just before it asks the
 * browser to close, since a browser asked to close may no longer answer:
 * whenever a test asks it to, and as the scope closes, when it may have
 * closed already. `follow` follows a process of a test's own, as `follow`
 * does, until the scope closes. The handles go when the scope closes, with
 * a scope of their own, since the reads of the close add to it.
 */
export const followChildren = Effect.fn("Launch.followChildren")(function*(
  connection: Connection.Connection,
  windows: boolean = process.platform === "win32"
) {
  const handles = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(handles, Exit.void))
  let latest: ReadonlyArray<Followed> = []
  const readChildren = Effect.fn("Launch.readChildren")(function*() {
    if (!windows) return latest
    const followed = yield* childProcesses(connection).pipe(
      Effect.flatMap((listed) => Effect.forEach(listed, (info) => follow(info))),
      Scope.provide(handles)
    )
    if (followed.length > 0) latest = followed
    return latest
  })
  const send: Connection.Connection["send"] = (method, ...rest) =>
    method === "Browser.close"
      ? Effect.andThen(readChildren(), connection.send(method, ...rest))
      : connection.send(method, ...rest)
  return {
    read: readChildren(),
    send,
    follow: (info: ChildProcessInfo) => follow(info).pipe(Scope.provide(handles))
  }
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
  /**
   * Kills the browser. It may wait for the browser's end without limit, as
   * the spawner's kill does, so the close runs it beside its own bounded
   * wait, and a failed kill is left to that wait.
   */
  readonly kill: Effect.Effect<void>
  /**
   * Marks the browser's profile kept, since a browser still running writes
   * there: a profile the launcher made is then not removed, and a caller's
   * own is the caller's to keep, as the launch's `profileKept` tells it.
   */
  readonly keep: Effect.Effect<void>
  /** The processes of a test's own that the close waits for, beside the browser's children. */
  readonly waited: () => ReadonlyArray<Followed>
  /** The browser's process ID, and the folder of its profile, for the warning when it outlives its kill. */
  readonly browser: { readonly id: number; readonly folder: string }
}

/**
 * Closes a browser: reads its child processes, asks it to close, waits for
 * its exit for `bound`, and lets its stderr drain. A browser that has not
 * exited by then is killed, in a fiber of its own, and its exit waited for,
 * for `bound` again, whatever the kill does meanwhile; one whose exit was
 * not seen by then is warned of, naming its process and its profile's
 * folder, and `keep` marks the folder kept, since the browser may still
 * write there. Then its children as last read and the
 * processes in `waited` are waited for, for `bound` again, and any still
 * running fail the close with `BrowserProcessesLeft`: the spawner ends them
 * only while the browser runs, and on Windows only where it reaches
 * `taskkill.exe`, without which Node kills the browser alone.
 *
 * What this does not bound: the spawner's own release of the browser's
 * process, which runs after this as the scope closes, waits for its exit
 * without limit, so a browser that outlives even its kill, which on Windows
 * is `TerminateProcess`, holds the scope's close there, after the warning.
 */
export const closeLaunched = Effect.fn("Launch.closeLaunched")(function*(closing: Closing, bound: Duration.Input) {
  const children = yield* closing.children
  yield* closing.close
  const exited = yield* Deferred.make<void>()
  yield* closing.exit.pipe(Effect.andThen(Deferred.succeed(exited, undefined)), Effect.forkChild)
  yield* Deferred.await(exited).pipe(Effect.timeoutOption(bound))
  yield* closing.drain
  if (!(yield* Deferred.isDone(exited))) {
    yield* Effect.forkChild(closing.kill)
    if ((yield* Deferred.await(exited).pipe(Effect.timeoutOption(bound)))._tag === "None") {
      yield* Effect.logWarning(
        "A browser's exit was not seen after its kill was asked for, so the launcher keeps a profile it made, and marks a caller's as kept"
      ).pipe(
        Effect.annotateLogs({ id: closing.browser.id, folder: closing.browser.folder })
      )
      yield* closing.keep
    }
  }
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
 * Removes `directory`, which `what` names in the warnings, and returns the
 * first failure that was tried again, if one was. With `retryHeld`, a removal
 * that fails on a held file is tried again 100 ms after each failure, so long
 * as it starts within `within` of the first, by the monotonic clock, which a
 * change of the system's time does not move. Each try again is warned of as
 * it starts, with the time since the first failure, and so is a removal that
 * succeeded only when tried again; after `within`, it fails as before, with
 * its last failure, which no try follows.
 */
export const removeHeld = Effect.fn("Launch.removeHeld")(function*(
  directory: string,
  options: { readonly what: string; readonly within: Duration.Duration; readonly retryHeld: boolean }
) {
  const fileSystem = yield* FileSystem.FileSystem
  const remove = fileSystem.remove(directory, { recursive: true, force: true })
  const now = Effect.map(Clock.monotonicTimeNanos, (nanos) => Duration.nanos(nanos))
  const started = yield* now
  const since = (from: Duration.Duration) =>
    Effect.map(now, (at) => `${Math.round(Duration.toMillis(Duration.subtract(at, from)))} ms`)
  let first: { readonly failure: PlatformError.PlatformError; readonly at: Duration.Duration } | undefined
  while (true) {
    const removed = yield* Effect.result(remove)
    if (Result.isSuccess(removed)) break
    const failure = removed.failure
    if (!options.retryHeld || !heldFile(failure)) return yield* failure
    first ??= { failure, at: yield* now }
    yield* Effect.sleep(retrySpacing)
    if (Duration.isGreaterThan(Duration.subtract(yield* now, first.at), options.within)) return yield* failure
    yield* Effect.logWarning(`${options.what} was held, so its removal is tried again`).pipe(
      Effect.annotateLogs({ directory, failure: failure.message, sinceFirst: yield* since(first.at) })
    )
  }
  if (first !== undefined) {
    yield* Effect.logWarning(`${options.what} was removed only when tried again`).pipe(
      Effect.annotateLogs({ directory, first: first.failure.message, took: yield* since(started) })
    )
  }
  return first?.failure
})

/**
 * Removes a browser's profile, and returns the first failure that was tried
 * again, if one was. On Windows, removals have failed on files the browser
 * wrote as it closed, after every process the close waits for had ended: in
 * one run of the parity project on a hosted runner, 6 of about 150. In
 * another, which recorded each launch, every one of 134 browsers exited by
 * itself, each of their child processes ended, and every removal succeeded
 * at once. What held the files was not found. So with `retryHeld`, by
 * default on Windows alone, a removal that fails on a held file is tried
 * again as `removeHeld` says, within 5 seconds of the first failure.
 */
export const removeProfile = Effect.fn("Launch.removeProfile")(function*(
  directory: string,
  retryHeld: boolean = process.platform === "win32"
) {
  return yield* removeHeld(directory, { what: "A browser's profile", within: retryFor, retryHeld })
})

/** How long after a failed removal of a held folder it is tried again. */
const retrySpacing = Duration.millis(100)
/** How long after its first failure a removal of a held profile may start again. */
const retryFor = Duration.seconds(5)

/**
 * The folders of profiles whose browser outlived its kill, which their
 * close kept, for the removal of the temporary profiles `launch` and
 * `launchWithPreferences` make, each a folder of its own. Held here, not by
 * a launch, so that the removal reads it whether or not the launch
 * returned: one that fails after the browser started still closes the
 * browser, and may keep its folder. A launch's own `profileKept` says what
 * its close did, whatever an earlier launch on the same folder's did.
 */
const keptProfiles = new Set<string>()

/**
 * A temporary directory for a browser's profile, which `removeProfile`
 * removes with the scope, unless the browser's close kept it.
 */
const temporaryProfile = Effect.fn("Launch.temporaryProfile")(function*(prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix }),
    (directory) => keptProfiles.has(directory) ? Effect.void : Effect.orDie(removeProfile(directory))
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
 * clean shutdown, the `userDataDir` the browser was started with,
 * `waitFor`, which follows a process of a test's own, by its ID and a type
 * to name it by, for the scope to wait for after the browser's end, beside
 * the browser's child processes on Windows, and `profileKept`, whether the
 * close kept the profile of a browser that outlived its kill, for a caller
 * that owns its profile to read.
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
 * it without the Engine. `windows` reads and waits for the browser's child
 * processes as on Windows (`followChildren`); it defaults to whether this
 * runs on Windows, and a regression sets it to test that path elsewhere.
 *
 * Closing the scope closes the browser as `closeLaunched` says, with
 * `browserExitBound`: it asks the browser to close, waits for its exit, and
 * kills it if it has not exited, warning of one that outlives its kill;
 * then its child processes on Windows, as it listed them just before it was
 * asked to close (`followChildren`), and the processes given to `waitFor`
 * are waited for, and any still running fail the close with
 * `BrowserProcessesLeft`. A temporary user data directory this made, or
 * `launchWithPreferences` made, is then removed by `removeProfile`, unless
 * the close kept it because its browser outlived its kill; on Windows the
 * removal tries again for a few seconds on a file still held, and it is a
 * finalizer of its own, run whether the close succeeded or not. A folder
 * the caller gave is the caller's to remove or keep, as `profileKept` tells. With `XRIO_BROWSER_LOG_DIR`, each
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
  droppedDriverSwitches: ReadonlyArray<string> = [],
  windows: boolean = process.platform === "win32"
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

  // What the setup below makes once the browser runs: its stderr reader, its
  // pipe, its connection and the handles on its children.
  let stderr: Effect.Success<ReturnType<typeof Browser.keepStderrIn>> | undefined
  let connection: Connection.Connection | undefined
  let children: Effect.Success<ReturnType<typeof followChildren>> | undefined
  let profileKept = false
  const waited: Array<Followed> = []
  // The spawn and the close's finalizer are one step that no interruption
  // cuts, as a test's timeout would. The spawner starts the browser in a step
  // of its own that none cuts, and if the launch is interrupted after that,
  // before the close is added, only the spawner's release ends the browser.
  // That release returns when the kill fails, and the profile would then be
  // removed while the browser still writes there. So no part of the spawn is
  // left open to interruption: only what it does before the browser starts
  // could safely be, and the spawner gives no way to tell that part apart.
  // The spawn ends once the browser has started or failed to.
  const { handle, setup } = yield* Effect.uninterruptible(Effect.gen(function*() {
    const spawned = yield* spawner.spawn(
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
    // The setup goes with a scope of its own, closed after the close, so that
    // the browser closes itself while its connection is still open.
    const setupScope = yield* Scope.make()
    yield* Effect.addFinalizer((exit) => Scope.close(setupScope, exit))
    // Added last, so it runs first: however the setup below ends, the browser
    // is closed, and a profile it still writes to is kept; each part does
    // what it can with the setup made so far. The browser closes itself
    // while the connection is still open, and its exit is waited for before
    // it would be killed. Its exit, not its pipe's close: the pipe closes
    // while the browser is still writing its profile, and on Windows a killed
    // browser's files stay open or pending deletion for a time after it
    // ends, so removing the directory then fails. The stderr reader records
    // whether every process closed its end, either way.
    yield* Effect.addFinalizer(() =>
      closeLaunched({
        children: Effect.suspend(() => children?.read ?? Effect.succeed([])),
        close: Effect.suspend(() =>
          connection === undefined
            ? Effect.void
            : connection.send("Browser.close", {}, { timeout: Duration.seconds(5) }).pipe(Effect.ignore)
        ),
        exit: Effect.ignore(spawned.exitCode),
        drain: Effect.suspend(() => stderr?.finish ?? Effect.void),
        kill: Effect.ignore(spawned.kill({ forceKillAfter: Duration.seconds(5) })),
        keep: Effect.sync(() => {
          profileKept = true
          keptProfiles.add(userDataDir)
        }),
        waited: () => waited,
        browser: { id: spawned.pid, folder: userDataDir }
      }, browserExitBound).pipe(Effect.orDie)
    )
    return { handle: spawned, setup: setupScope }
  }))
  if (stderrFile !== undefined) {
    stderr = yield* Browser.keepStderrIn(handle.stderr, stderrFile).pipe(Scope.provide(setup))
  }
  // The pipe and the connection both go with the setup's scope, so that
  // both are still open when the close reads the browser's children and
  // asks it to close.
  const opened = yield* PipeTransport.make(handle).pipe(Effect.flatMap(Connection.make), Scope.provide(setup))
  connection = opened
  const followed = yield* followChildren(opened, windows).pipe(Scope.provide(setup))
  children = followed
  const waitFor = Effect.fn("Launch.waitFor")(function*(id: number, type: string) {
    waited.push(yield* followed.follow({ id, type }))
  })
  // As the driver does, a browser that started is one that answers.
  yield* opened.send("Browser.getVersion", {}, { timeout: Duration.seconds(30) })
  return {
    ...opened,
    send: followed.send,
    exitCode: handle.exitCode,
    userDataDir,
    waitFor,
    profileKept: () => profileKept
  }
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
 * Chromium keeps them, written from `preferences`, and, when `localState` is
 * given, `Local State`, the browser's own preferences, written from it;
 * nothing else of the driver's own preparation. The directory goes with the
 * scope, unless the browser's close kept it, whether or not the launch
 * succeeded. `extraSwitches` and `executablePath` are passed on as `launch`
 * takes them.
 */
export const launchWithPreferences = Effect.fn("Launch.launchWithPreferences")(function*(
  preferences: unknown,
  extraSwitches: ReadonlyArray<string> = [],
  executablePath: string | undefined = process.env["XRIO_BROWSER_PATH"],
  localState?: unknown
) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* temporaryProfile("xrio-parity-preferences-")
  yield* fileSystem.makeDirectory(`${directory}/Default`)
  yield* fileSystem.writeFileString(`${directory}/Default/Preferences`, JSON.stringify(preferences))
  if (localState !== undefined) {
    yield* fileSystem.writeFileString(`${directory}/Local State`, JSON.stringify(localState))
  }
  return yield* launch(extraSwitches, directory, {}, Browser.requestSettings, executablePath)
})

/**
 * A time `milliseconds` from now as Chromium's preferences keep it:
 * microseconds since 1601.
 */
export const chromiumTime = (milliseconds: number = 0): number =>
  (Date.now() + milliseconds + 11_644_473_600_000) * 1000
