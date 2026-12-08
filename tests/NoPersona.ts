// SPDX-License-Identifier: AGPL-3.0-only
import { Browser } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"

// A build of Xrio Browser for a system it presents no Persona on refuses
// every Persona, before any other check of the request. The parity and
// Persona projects ask the build once, in their setup (`NoPersonaSetup.ts`),
// and on such a build their cases that need a Persona skip, with its answer
// as the reason (`PersonaSkips.ts`). Where the Engine presents Personas, that
// answer is a regression, and fails every file that would skip by it. The
// setup imports this module, so it imports nothing of Vitest's or the
// Engine's at run time: Vitest's runner for a setup cannot load the Engine.

/** How Xrio Browser starts its refusal of any Persona (`SessionContextHandler::CreateSessionContext`). */
export const noPersonaAnswer = "persona: this build applies no Persona"

declare module "vitest" {
  export interface ProvidedContext {
    /** The build's answer to a Session asked for with an empty Persona (`askBuild`): null for a Session it made, or with no build named. */
    readonly buildPersonaAnswer: string | null
  }
}

/** A build that refuses every Persona where the Engine presents Personas. */
export class PersonaRegression extends Schema.TaggedError<PersonaRegression>()("PersonaRegression", {
  message: Schema.String
}) {}

/**
 * What the tests take from the build's `answer` to a Session asked for with a
 * Persona, undefined for a Session it made: the answer, as the reason the
 * cases that need a Persona skip, when it refuses every Persona and
 * `personasExpected` is false; undefined for any other answer, so that the
 * cases run; and a `PersonaRegression` thrown when it refuses every Persona
 * and `personasExpected` is true, so that such a build fails the run rather
 * than passing it by skipping.
 */
export const skipReason = (answer: string | undefined, personasExpected: boolean): string | undefined => {
  if (answer === undefined || !answer.startsWith(noPersonaAnswer)) return undefined
  if (personasExpected) {
    throw new PersonaRegression({
      message: `The build refuses every Persona on a system where the Engine presents Personas: ${answer}`
    })
  }
  return answer
}

/**
 * Asks the build named by `XRIO_BROWSER_PATH` for a Session with an empty
 * Persona, in a headless launch of its own, and returns its refusal, or
 * undefined when it made the Session, which it then disposes of. A build that
 * applies Personas refuses an empty one too, for what it lacks. A launch that
 * fails, or a connection that ends, fails here. With `logFile`, the browser's
 * stderr is kept there, as the projects' launchers keep theirs.
 */
export const askBuild = Effect.fn("NoPersona.askBuild")(function*(executablePath: string, logFile?: string) {
  const browser = yield* Browser.launch({
    executablePath,
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: Browser.environmentFrom(process.env),
    ...(logFile === undefined ? {} : { stderrFile: logFile })
  })
  return yield* browser.connection.send("Xrio.createSessionContext", { persona: {} }).pipe(
    Effect.flatMap(({ browserContextId }) =>
      Effect.as(
        Effect.ignore(browser.connection.send("Target.disposeBrowserContext", { browserContextId })),
        undefined
      )
    ),
    Effect.catchTag("CdpProtocolError", (refusal) => Effect.succeed(refusal.message))
  )
}, Effect.scoped)

/** Where the setup keeps its browser's stderr for `project`, when `XRIO_BROWSER_LOG_DIR` names a folder. */
export const setupLogFile = (project: string): string | undefined => {
  const directory = process.env["XRIO_BROWSER_LOG_DIR"]
  return directory === undefined ? undefined : `${directory}/${project}-setup-${randomUUID()}.log`
}
