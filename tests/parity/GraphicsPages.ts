// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Duration, Effect, Schema } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { browserEventBound } from "./Launch.ts"

/**
 * Evaluates a page expression, awaiting a promise it returns, and decodes the
 * result. Graphics work on the host's software renderer can take seconds.
 */
export const evaluate = Effect.fn("GraphicsPages.evaluate")(function*<A>(
  page: Page.Page,
  expression: string,
  schema: Schema.Codec<A>
) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  }, { timeout: Duration.seconds(30) })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(schema)(evaluation.result.value)
})

/**
 * Creates a Session of the acceptance tests' Windows Persona, whose GPU is an
 * Intel UHD Graphics with 8 samples and a WebGPU adapter. `change` adjusts the
 * settings first.
 */
export const makeWindowsSession = Effect.fn("GraphicsPages.makeWindowsSession")(function*(
  connection: Connection.Connection,
  change: (settings: BrowserContext.SessionSettings) => BrowserContext.SessionSettings = (settings) => settings
) {
  const { product } = yield* connection.send("Browser.getVersion", {})
  const settings = change(windowsSession(product.slice(product.indexOf("/") + 1)))
  return yield* BrowserContext.make(connection, { session: settings })
})

/** Opens a page on `url` in `session`. */
export const openPage = Effect.fn("GraphicsPages.openPage")(function*(
  session: BrowserContext.BrowserContext,
  url: string
) {
  const page = yield* Page.open(session)
  yield* Page.navigate(page, url, { maxWait: browserEventBound })
  return page
})

/** Opens a page on `url` in a new Session of `makeWindowsSession`'s Persona. */
export const openWindowsSession = Effect.fn("GraphicsPages.openWindowsSession")(function*(
  connection: Connection.Connection,
  url: string,
  change: (settings: BrowserContext.SessionSettings) => BrowserContext.SessionSettings = (settings) => settings
) {
  return yield* openPage(yield* makeWindowsSession(connection, change), url)
})
