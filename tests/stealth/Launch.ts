// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, Connection, PipeTransport } from "@xrio/driver"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/**
 * The stealth tests cannot run as set up: no browser is named, or the driver
 * no longer passes a switch the launcher leaves out, so a test could pass
 * without the patch it checks.
 */
class StealthSetupError extends Schema.TaggedError<StealthSetupError>()("StealthSetupError", {
  message: Schema.String
}) {}

/**
 * Switches the driver still passes to hide what a patch now fixes inside the
 * browser. They stay in the driver while its integration tests also run on
 * official Chrome, which lacks the patches. The launcher leaves them out, so
 * that a test sees the patch and not the switch.
 */
const replacedSwitches = ["--disable-blink-features=AutomationControlled"]

/**
 * Starts the browser headless, as the Engine does: with the driver's
 * switches, except those the patches replace, plus `extraSwitches`, and
 * controlled over the pipe. The browser is the build of Xrio Browser named by
 * `XRIO_BROWSER_PATH` (see browser/README.md); without it the tests fail
 * rather than skip, since a stealth run that checked nothing must not pass.
 *
 * Closing the scope asks the browser to close, kills it if it has not exited
 * after five seconds, and removes its profile. The driver's own launch also
 * reports the browser's last lines of output when it fails to start; this one
 * does not, so run the browser by hand to see why it fails.
 */
export const launch = Effect.fn("Launch.launch")(function*(extraSwitches: ReadonlyArray<string> = []) {
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const executablePath = process.env["XRIO_BROWSER_PATH"]
  if (executablePath === undefined) {
    return yield* new StealthSetupError({
      message: "Name a build of Xrio Browser in XRIO_BROWSER_PATH: the stealth tests check its patches"
    })
  }
  const options: Browser.LaunchOptions = {
    executablePath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env)
  }
  const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-stealth-" })
  const driverSwitches = Browser.switches(options, userDataDir)
  const missing = replacedSwitches.filter((name) => !driverSwitches.includes(name))
  if (missing.length > 0) {
    return yield* new StealthSetupError({
      message: `The driver no longer passes ${missing.join(", ")}: update replacedSwitches in tests/stealth/Launch.ts`
    })
  }
  const switches = [...extraSwitches, ...driverSwitches.filter((name) => !replacedSwitches.includes(name))]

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
  return connection
})
