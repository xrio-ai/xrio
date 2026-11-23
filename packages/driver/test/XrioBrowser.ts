// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"

// JSON-RPC's code for a method the browser does not know.
const methodNotFound = -32601

/**
 * Whether the browser at `executablePath` is Xrio Browser, asked in a launch
 * of its own: a new BrowserContext acts on Early Hints, so telling it to go
 * on doing so changes nothing in Xrio Browser, and any other Chrome answers
 * that it does not know the command. The Engine's own probe asks for a
 * Session's context with a Persona from the Engine's library, which Xrio
 * Browser refuses for its browser version; the driver's tests read no such
 * library, and this probe needs no Persona. Should a change to the browser's
 * DevTools commands rename this one, Xrio Browser would read as another
 * Chrome and the tests that ask would skip, so the probe changes with it.
 */
const isXrioBrowserAt = (executablePath: string) =>
  Effect.scoped(Effect.gen(function*() {
    const { connection } = yield* Browser.launch({
      executablePath,
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    const context = yield* BrowserContext.make(connection)
    return yield* BrowserContext.setEarlyHintsIgnored(context, false).pipe(
      Effect.as(true),
      // Only a command the browser does not know: any other refusal fails the
      // tests' collection rather than skip them in Xrio Browser.
      Effect.catchIf(
        (error) => error._tag === "CdpProtocolError" && error.code === methodNotFound,
        () => Effect.succeed(false)
      )
    )
  }))

/**
 * Whether `XRIO_BROWSER_PATH` names Xrio Browser, for the tests of what only
 * it does, which another Chrome fails; false when it names no browser. It
 * launches the browser, so a file asks only where some test can use it.
 */
export const isXrioBrowser = (): Promise<boolean> => {
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  return executablePath === undefined
    ? Promise.resolve(false)
    : Effect.runPromise(isXrioBrowserAt(executablePath).pipe(Effect.provide(NodeServices.layer)))
}
