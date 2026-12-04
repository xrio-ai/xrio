// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect } from "effect"

/**
 * Opens a page in `context`, a Session's BrowserContext, and waits for `url`
 * to load. The page closes with the scope.
 */
export const openPageIn = Effect.fn("SessionPage.openPageIn")(function*(
  context: BrowserContext.BrowserContext,
  url: string
) {
  const page = yield* Page.open(context)
  yield* Page.navigate(page, url, { until: "load", maxWait: "10 seconds" })
  return page
})

/**
 * Opens a page in a new Session, as the driver creates one without a
 * Persona, and waits for `url` to load. The Session and its page close with
 * the scope.
 */
export const openSessionPage = Effect.fn("SessionPage.openSessionPage")(function*(
  connection: Connection.Connection,
  url: string
) {
  return yield* openPageIn(yield* BrowserContext.make(connection), url)
})
