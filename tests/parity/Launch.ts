// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Browser, Connection, PipeTransport } from "@xrio-dev/driver"
import { Clock, Duration, Effect, FileSystem, Option, PlatformError, Schedule, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"

/**
 * The parity tests cannot run because no build of Xrio Browser is named.
 */
class ParitySetupError extends Schema.TaggedError<ParitySetupError>()("ParitySetupError", {
  message: Schema.String
}) {}

/**
 * Processes a browser's scope waited for were still running when the wait
 * ended, after the browser's own exit. Nothing else would end them: the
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

/**
 * Waits until none of `processes` is running, for `bound`, and fails naming
 * those still running after it, each with its type.
 */
export const processesEnded = Effect.fn("Launch.processesEnded")(function*(
  processes: ReadonlyArray<ChildProcessInfo>,
  bound: Duration.Input
) {
  yield* Effect.sync(() => !processes.some(({ id }) => running(id))).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("50 millis") }),
    Effect.timeoutOrElse({
      duration: bound,
      orElse: () =>
        Effect.fail(
          new BrowserProcessesLeft({
            message: `Still running ${Duration.format(Duration.fromInputUnsafe(bound))} after the browser's exit: ${
              processes.filter(({ id }) => running(id)).map(({ id, type }) => `${id} (${type})`).join(", ")
            }`
          })
        )
    })
  )
})

/**
 * Whether a removal failed on Windows because something still held a file:
 * the file busy (`EBUSY`), or pending deletion (`EPERM`).
 */
const heldOnWindows = (error: PlatformError.PlatformError): boolean => {
  const cause = error.reason._tag === "BadArgument" ? undefined : error.reason.cause
  return process.platform === "win32" && cause instanceof Error && "code" in cause
    && (cause.code === "EBUSY" || cause.code === "EPERM")
}

/**
 * Removes a browser's profile, once the browser and every process the scope
 * waits for have ended, and returns the first failure that was tried again,
 * if one was. On Windows, a file the browser wrote as it closed has still been
 * held after every one of its processes ended, by something outside them: in
 * one run of the parity project on a hosted runner, 6 removals of about 150
 * failed so, and in another, none of 134. So there, on a file busy or pending
 * deletion alone, the removal is tried again every 100 ms until 5 seconds have
 * passed since its first failure, with a warning when it was needed, and fails
 * as before after that.
 */
export const removeProfile = Effect.fn("Launch.removeProfile")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const started = yield* Clock.currentTimeMillis
  let held: PlatformError.PlatformError | undefined
  yield* fileSystem.remove(directory, { recursive: true, force: true }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        if (held === undefined && heldOnWindows(error)) held = error
      })
    ),
    Effect.retry({
      while: heldOnWindows,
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
const temporaryProfile = (prefix: string) =>
  Effect.acquireRelease(
    Effect.gen(function*() {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectory({ prefix })
    }),
    (directory) => Effect.orDie(removeProfile(directory))
  )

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
 * `waited`, the IDs of processes of a test's own that the scope waits for
 * after the browser's exit, beside the browser's child processes on Windows.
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
 * Closing the scope asks the browser to close and waits for it to exit, for
 * `browserExitBound`, before it and its child processes are killed. Once it
 * has exited, its child processes on Windows, as it listed them just before
 * it closed, and the processes in `waited` are waited for, for as long again;
 * any still running then fail the close with `BrowserProcessesLeft`. Only
 * then is a temporary user data directory removed, by `removeProfile`, which
 * on Windows tries again for a few seconds on a file still held. With
 * `XRIO_BROWSER_LOG_DIR`, each browser's complete
 * stderr goes to a `parity-*.log` file there, which the native-assertion checker
 * reads, and before it is killed the browser gets as long as
 * `Browser.keepStderrIn` waits for its processes to close their stderr.
 * Without it, stderr is ignored and a failed launch must be run by hand to see
 * its output.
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
  // latest read is kept: Windows gives a process's ID to another soon after
  // it ends, and an earlier read's renderers may have ended long before.
  // Elsewhere the spawner waits for the browser's process group.
  let children: ReadonlyArray<ChildProcessInfo> = []
  const waited = new Set<number>()
  const readChildren = process.platform === "win32"
    ? childProcesses(connection).pipe(Effect.map((read) => {
      if (read.length > 0) children = read
    }))
    : Effect.void
  const send: Connection.Connection["send"] = (method, ...rest) =>
    method === "Browser.close"
      ? Effect.andThen(readChildren, connection.send(method, ...rest))
      : connection.send(method, ...rest)
  // Added last, so it runs first: the browser closes itself while the
  // connection is still open, and its exit is waited for before it would be
  // killed. Its exit, not its pipe's close: the pipe closes while the browser
  // is still writing its profile, and on Windows a killed browser's files
  // stay open or pending deletion for a time after it ends, so removing the
  // directory then fails. A browser that has not exited is killed with its
  // child processes; one that has is followed by its child processes, and
  // any still running then fail the close. The stderr reader records whether
  // every process closed its end, either way.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      yield* send("Browser.close", {}, { timeout: Duration.seconds(5) }).pipe(Effect.ignore)
      const exited = yield* handle.exitCode.pipe(Effect.ignore, Effect.timeoutOption(browserExitBound))
      if (Option.isSome(exited)) {
        yield* processesEnded([...children, ...[...waited].map((id) => ({ id, type: "a test's" }))], browserExitBound)
      }
    }).pipe(
      Effect.ensuring(stderr === undefined ? Effect.void : stderr.finish),
      Effect.orDie
    )
  )
  // As the driver does, a browser that started is one that answers.
  yield* connection.send("Browser.getVersion", {}, { timeout: Duration.seconds(30) })
  return { ...connection, send, exitCode: handle.exitCode, userDataDir, waited }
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
