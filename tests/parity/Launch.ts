// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, Connection, PipeTransport } from "@xrio/driver"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/**
 * The parity tests cannot run because no build of Xrio Browser is named.
 */
class ParitySetupError extends Schema.TaggedError<ParitySetupError>()("ParitySetupError", {
  message: Schema.String
}) {}

/**
 * Selects native eligibility comparison entries while keeping the driver's
 * time, search and sync settings. Empty lists use Chromium's eligibility defaults.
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
 * Starts the browser, normally headless as the Engine does: with the driver's
 * switches and request settings plus `extraSwitches`, and
 * controlled over the pipe. The browser is the build of Xrio Browser named by
 * `XRIO_BROWSER_PATH`; without it the tests fail
 * rather than skip, since a parity run that checked nothing must not pass.
 *
 * Returns the connection and an `exitCode` effect so a regression can check
 * clean shutdown before leaving its scope.
 *
 * `existingUserDataDir` lets a regression prepare installed components before
 * launch. Its caller owns that directory; otherwise this creates and removes
 * a temporary user data directory.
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
 *
 * Closing the scope asks the browser to close and kills it if it has not exited
 * after five seconds. The driver's own launch also reports the browser's last
 * lines of output when it fails to start; this one does not, so run the browser
 * by hand to see why it fails.
 */
export const launch = Effect.fn("Launch.launch")(function*(
  extraSwitches: ReadonlyArray<string> = [],
  existingUserDataDir?: string,
  environmentOverrides: Readonly<Record<string, string>> = {},
  requestSettings: Browser.RequestSettings = Browser.requestSettings,
  executablePath: string | undefined = process.env["XRIO_BROWSER_PATH"],
  headless = true
) {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  if (executablePath === undefined) {
    return yield* new ParitySetupError({
      message: "Name a build of Xrio Browser in XRIO_BROWSER_PATH: the parity tests check its patches"
    })
  }
  const options: Browser.LaunchOptions = {
    executablePath,
    headless,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom({ ...process.env, ...environmentOverrides })
  }
  const userDataDir = existingUserDataDir ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-" }))
  const nativeScreen = extraSwitches.some((argument) => argument.startsWith("--screen-info="))
  const driverSwitches = Browser.switches(options, userDataDir).filter((argument) =>
    !nativeScreen || !argument.startsWith("--screen-info=")
  )
  const switches = [...extraSwitches, ...Browser.requestSwitches(requestSettings), ...driverSwitches]

  const handle = yield* spawner.spawn(
    ChildProcess.make(executablePath, switches, {
      env: options.environment,
      extendEnv: false,
      stdin: "ignore",
      stdout: "ignore",
      // Not a pipe: a browser whose stderr pipe fills up stops working.
      stderr: "ignore",
      forceKillAfter: Duration.seconds(5),
      additionalFds: {
        [`fd${PipeTransport.commandFd}`]: { type: "input" },
        [`fd${PipeTransport.eventFd}`]: { type: "output" }
      }
    })
  )
  const connection = yield* Connection.make(yield* PipeTransport.make(handle))
  // Added last, so it runs first: the browser closes itself while the
  // connection is still open, and is waited for before it would be killed.
  yield* Effect.addFinalizer(() =>
    connection.send("Browser.close", {}, { timeout: Duration.seconds(5) }).pipe(
      Effect.ignore,
      Effect.andThen(connection.closed),
      Effect.timeout(Duration.seconds(5)),
      Effect.ignore
    )
  )
  // As the driver does, a browser that started is one that answers.
  yield* connection.send("Browser.getVersion", {}, { timeout: Duration.seconds(30) })
  return { ...connection, exitCode: handle.exitCode }
})
