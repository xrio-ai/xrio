// SPDX-License-Identifier: AGPL-3.0-only
import { Browser } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"

// A build of Xrio Browser for a system it presents no Persona on refuses
// every Persona, before any other check of the request but DevTools' own
// decoding of the parameters' types. The parity and Persona projects ask the
// build once each, in their setup (`NoPersonaSetup.ts`), and on such a build
// their cases that need a Persona skip, with its answer as the reason
// (`PersonaSkips.ts`). Where the Engine presents Personas, that answer is a
// regression, and fails each case that would skip by it. The setup imports
// this module, so it imports nothing of Vitest's or the Engine's at run time:
// Vitest's runner for a setup cannot load the Engine.

/** How Xrio Browser starts its refusal of any Persona (`SessionContextHandler::CreateSessionContext`). */
export const noPersonaAnswer = "persona: this build applies no Persona"

declare module "vitest" {
  export interface ProvidedContext {
    /** The build's answer to a Session asked for with an empty Persona (`askBuild`): null for none. */
    readonly buildPersonaAnswer: string | null
  }
}

/** A build that refuses every Persona where the Engine presents Personas. */
export class PersonaRegression extends Schema.TaggedError<PersonaRegression>()("PersonaRegression", {
  message: Schema.String
}) {}

/**
 * What the tests take from the build's `answer` to a Session asked for with a
 * Persona, undefined for none: the answer, as the reason the cases that need
 * a Persona skip, when it refuses every Persona and `personasExpected` is
 * false; undefined for any other answer, so that the cases run; and a
 * `PersonaRegression` when it refuses every Persona and `personasExpected` is
 * true, so that such a build fails the cases rather than passing them by
 * skipping.
 */
export const skipReason = (
  answer: string | undefined,
  personasExpected: boolean
): Effect.Effect<string | undefined, PersonaRegression> => {
  if (answer === undefined || !answer.startsWith(noPersonaAnswer)) return Effect.succeed(undefined)
  return personasExpected
    ? Effect.fail(
      new PersonaRegression({
        message: `The build refuses every Persona on a system where the Engine presents Personas: ${answer}`
      })
    )
    : Effect.succeed(answer)
}

/**
 * Asks the build at `executablePath` for a Session with an empty Persona, in
 * a headless launch of its own, and returns its refusal, or undefined when it
 * made the Session, which it then disposes of. A build that applies Personas
 * refuses an empty one too, for what it lacks. A build that cannot be
 * launched or asked gives no answer either, so the cases run, and those that
 * launch it fail as they did before; the projects' cases that need no
 * browser still pass. With `logFile`, the browser's stderr is kept there, as
 * the projects' launchers keep theirs.
 */
export const askBuild = Effect.fn("NoPersona.askBuild")(
  function*(executablePath: string, logFile?: string) {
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
  },
  Effect.scoped,
  (asked) =>
    Effect.catch(asked, (error) =>
      Effect.as(
        Effect.logWarning(`The build could not be asked whether it applies Personas: ${error.message}`),
        undefined
      ))
)

/**
 * Where the setup keeps its browser's stderr for `project`, when
 * `XRIO_BROWSER_LOG_DIR` names a folder. Its name starts with `setup-`, not
 * with the project's, so that the log check never counts it as one the
 * project's own launcher kept.
 */
export const setupLogFile = (project: string): string | undefined => {
  const directory = process.env["XRIO_BROWSER_LOG_DIR"]
  return directory === undefined ? undefined : `${directory}/setup-${project}-${randomUUID()}.log`
}
