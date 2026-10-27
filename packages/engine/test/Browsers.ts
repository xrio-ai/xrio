// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, type Connection } from "@xrio/driver"
import { Effect, FileSystem, Path } from "effect"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"

/**
 * The browser at `executablePath` behind a script that adds `switches` to
 * every launch, in a directory removed with the scope. Not for Windows.
 */
export const browserWith = (executablePath: string, switches: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const wrapper = path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser")
    const quoted = [executablePath, ...switches].map((word) => `'${word.replaceAll("'", "'\\''")}'`)
    yield* fileSystem.writeFileString(wrapper, `#!/bin/sh\nexec ${quoted.join(" ")} "$@"\n`)
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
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
