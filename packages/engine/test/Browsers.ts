// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert } from "@effect/vitest"
import { Browser, type Connection } from "@xrio/driver"
import { Effect, FileSystem, Path, Schedule } from "effect"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"

/**
 * Whether a headed browser's windows stay out of sight here, as the Session
 * Pool reads it for a browser of this process's environment: on Linux, with
 * Xvfb on the PATH (`Browser.virtualDisplayAvailable`). The tests of headed
 * Sessions run only there, so that none opens a window on a developer's
 * screen.
 */
export const headedOutOfSight = await Effect.runPromise(
  Browser.virtualDisplayAvailable(Browser.environmentFrom(process.env)).pipe(Effect.provide(NodeServices.layer))
)

/** `word` quoted for a POSIX shell. */
const shellQuoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/**
 * The browser at `executablePath` behind a script that adds `switches` to
 * every launch, in a directory removed with the scope. Not for Windows.
 */
export const browserWith = (executablePath: string, switches: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const wrapper = path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser")
    const quoted = [executablePath, ...switches].map(shellQuoted)
    yield* fileSystem.writeFileString(wrapper, `#!/bin/sh\nexec ${quoted.join(" ")} "$@"\n`)
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  })

/**
 * The browser at `executablePath` behind a script that records each launch's
 * arguments before it starts the browser, in a directory removed with the
 * scope, and what it recorded, a launch's arguments in order. Not for
 * Windows.
 */
export const recordingLaunches = (executablePath: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fileSystem.makeTempDirectoryScoped()
    const wrapper = path.join(directory, "browser")
    const log = path.join(directory, "launches")
    // One argument a line, which no switch of the driver's holds a newline in, and a blank line after each launch.
    yield* fileSystem.writeFileString(
      wrapper,
      `#!/bin/sh\n{ printf '%s\\n' "$@"; echo; } >> ${shellQuoted(log)}\nexec ${shellQuoted(executablePath)} "$@"\n`
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    const launches = fileSystem.readFileString(log).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((text) => text.split("\n\n").filter((launch) => launch !== "").map((launch) => launch.split("\n")))
    )
    return { path: wrapper, launches }
  })

/**
 * Whether the browser is Xrio Browser, asked here rather than of the Session
 * Pool: Xrio Browser refuses a Persona for another browser version, where any
 * other Chrome does not know the command.
 */
export const isXrioBrowser = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const [first] = yield* PersonaLibrary.read(path.join(import.meta.dirname, "..", "personas"))
    const persona = first === undefined
      ? undefined
      : PersonaLibrary.complete(first[1].device, "en-US", "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
    if (persona === undefined) return false
    return yield* connection.send("Xrio.createSessionContext", { persona: { ...persona, browserVersion: "1.0.0.0" } })
      .pipe(
        Effect.as(true),
        Effect.catchTag("CdpProtocolError", (error) => Effect.succeed(!error.message.includes("wasn't found")))
      )
  })

/** Whether the browser at `executablePath` is Xrio Browser, asked in a launch of its own. */
export const isXrioBrowserAt = (executablePath: string) =>
  Effect.scoped(Effect.gen(function*() {
    const { connection } = yield* Browser.launch({
      executablePath,
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    return yield* isXrioBrowser(connection)
  }))

/**
 * The directory of the browser on `connection`, read from its version page,
 * as the Session Pool does not expose it.
 */
export const browserDirectory = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const { targetId } = yield* connection.send("Target.createTarget", { url: "chrome://version" })
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const profile = yield* connection.attached(sessionId).send("Runtime.evaluate", {
      expression: "document.getElementById('profile_path')?.textContent",
      returnByValue: true
    }).pipe(
      Effect.flatMap(({ result }) =>
        typeof result.value === "string" && result.value.length > 0
          ? Effect.succeed(result.value)
          : Effect.fail("version page not ready")
      ),
      Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 })
    )
    assert.isTrue(path.isAbsolute(profile), "the browser reports an absolute profile path")
    yield* connection.send("Target.closeTarget", { targetId })
    return path.dirname(profile)
  })
