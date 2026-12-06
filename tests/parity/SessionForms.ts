// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserContext, Connection } from "@xrio-dev/driver"
import { Effect } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { personasHere, withoutPersonas } from "./Skips.ts"

/**
 * What a case of a Session's own behavior asks of its Session: its proxy and
 * its timezone. Only in the form with a Persona: its Persona's id, which
 * tells one Session's Persona from another's in the same case; and
 * `personaAlone`, which makes the Session with the Persona and nothing else,
 * without the fixture Session's timezone and languages.
 */
interface SessionOptions {
  readonly proxyServer?: string
  readonly timezone?: string
  readonly personaId?: string
  readonly personaAlone?: boolean
}

/**
 * Makes a Session without a Persona, which presents the machine itself: Xrio
 * Browser's `Xrio.createSessionContext` given no Persona, with `options`
 * applied, but for those only the form with a Persona takes, and Chrome's own
 * values for everything a Persona sets. Closing the scope disposes of it, as
 * `BrowserContext.make` disposes of a Session, and its proxy takes loopback
 * too, as `BrowserContext.make`'s does.
 */
const withoutPersona = Effect.fn("SessionForms.withoutPersona")(function*(
  connection: Connection.Connection,
  options: SessionOptions = {}
) {
  const proxy = options.proxyServer === undefined
    ? {}
    : { proxyServer: options.proxyServer, proxyBypassList: "<-loopback>" }
  const timezone = options.timezone === undefined ? {} : { timezone: options.timezone }
  const { browserContextId } = yield* Connection.acquireMade(
    "Xrio.createSessionContext",
    (method, sendOptions) => connection.send(method, { ...proxy, ...timezone }, sendOptions),
    (made) =>
      Effect.ignore(connection.send("Target.disposeBrowserContext", { browserContextId: made.browserContextId }))
  )
  const context: BrowserContext.BrowserContext = { id: browserContextId, connection }
  return context
})

/** The acceptance tests' Windows Session, its Persona and its own settings, for the browser at `connection`. */
const windowsFixture = Effect.fn("SessionForms.windowsFixture")(function*(connection: Connection.Connection) {
  const { product } = yield* connection.send("Browser.getVersion", {})
  return windowsSession(product.replace(/^[^/]*\//, ""))
})

/** Makes the acceptance tests' Windows Session, with `options` in place of its own settings. */
const withWindowsPersona = Effect.fn("SessionForms.withWindowsPersona")(function*(
  connection: Connection.Connection,
  options: SessionOptions = {}
) {
  const fixture = yield* windowsFixture(connection)
  const persona = options.personaId === undefined ? fixture.persona : { ...fixture.persona, id: options.personaId }
  return yield* BrowserContext.make(connection, {
    session: options.personaAlone === true
      ? { persona }
      : {
        ...fixture,
        persona,
        ...(options.timezone === undefined ? {} : { timezone: options.timezone })
      },
    ...(options.proxyServer === undefined ? {} : { proxyServer: options.proxyServer })
  })
})

/**
 * The two ways a case of a Session's own behavior, one no Persona decides,
 * makes its Sessions: with a Persona, where Sessions here carry one; and
 * without one, on every system, as `Xrio.createSessionContext` makes one given
 * no Persona. `skip` is why a form does not run here, if it does not;
 * `personaParameters` is what the form gives `Xrio.createSessionContext` for
 * its Persona, for a case that sends the command itself.
 */
export const sessionForms = [
  {
    name: "with a Persona",
    skip: personasHere ? undefined : withoutPersonas,
    make: withWindowsPersona,
    personaParameters: (connection: Connection.Connection) =>
      Effect.map(windowsFixture(connection), (fixture) => ({ persona: fixture.persona }))
  },
  {
    name: "without a Persona",
    skip: undefined,
    make: withoutPersona,
    personaParameters: (_connection: Connection.Connection) => Effect.succeed({})
  }
] as const
