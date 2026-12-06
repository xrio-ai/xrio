// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserContext, Connection } from "@xrio-dev/driver"
import { Effect } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { personasHere, withoutPersonas } from "./Skips.ts"

/**
 * The settings of a Session that a case of a Session's own behaviour gives it:
 * its proxy and its timezone; and, in the form with a Persona alone, the
 * Persona's id, which tells one Session's Persona from another's in the same
 * case, and its languages. A Session without a Persona keeps the browser's
 * languages, as one that presents the machine keeps the machine's.
 */
export interface SessionOptions {
  readonly proxyServer?: string
  readonly timezone?: string
  readonly personaId?: string
  readonly languages?: ReadonlyArray<string>
}

/**
 * Makes a Session without a Persona, which presents the machine itself: Xrio
 * Browser's `Xrio.createSessionContext` given no Persona, with `options`
 * applied, but for `personaId` and `languages`, and Chrome's own values for
 * everything a Persona sets. Closing the scope disposes of it, as `BrowserContext.make`
 * disposes of a Session, and its proxy takes loopback too, as
 * `BrowserContext.make`'s does.
 */
export const withoutPersona = Effect.fn("SessionForms.withoutPersona")(function*(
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

/** The acceptance tests' Windows Persona, for the browser at `connection`. */
const windowsPersona = Effect.fn("SessionForms.windowsPersona")(function*(connection: Connection.Connection) {
  const { product } = yield* connection.send("Browser.getVersion", {})
  return windowsSession(product.replace(/^[^/]*\//, "")).persona
})

/** Makes a Session with the acceptance tests' Windows Persona and `options`. */
const withWindowsPersona = Effect.fn("SessionForms.withWindowsPersona")(function*(
  connection: Connection.Connection,
  options: SessionOptions = {}
) {
  const persona = yield* windowsPersona(connection)
  return yield* BrowserContext.make(connection, {
    session: {
      persona: options.personaId === undefined ? persona : { ...persona, id: options.personaId },
      ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
      ...(options.languages === undefined ? {} : { languages: options.languages })
    },
    ...(options.proxyServer === undefined ? {} : { proxyServer: options.proxyServer })
  })
})

/**
 * The two ways a case of a Session's own behaviour, one no Persona decides,
 * makes its Sessions: with a Persona, where Sessions here carry one, and
 * without one, on every system, as a Session that presents the machine is
 * made. `skip` is why a form does not run here, if it does not; `persona` is
 * what the form gives `Xrio.createSessionContext` for its Persona, for a case
 * that sends the command itself.
 */
export const sessionForms = [
  {
    name: "with a Persona",
    skip: personasHere ? undefined : withoutPersonas,
    make: withWindowsPersona,
    persona: (connection: Connection.Connection) => Effect.map(windowsPersona(connection), (persona) => ({ persona }))
  },
  {
    name: "without a Persona",
    skip: undefined,
    make: withoutPersona,
    persona: (_connection: Connection.Connection) => Effect.succeed({})
  }
] as const
