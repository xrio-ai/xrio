// SPDX-License-Identifier: AGPL-3.0-only
import { BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect } from "effect"

/**
 * Opens a page in a new Session, as the driver creates one without a
 * Persona, and waits for `url` to load. The Session and its page close with
 * the scope.
 */
export const openSessionPage = Effect.fn("SessionPage.openSessionPage")(function*(
  connection: Connection.Connection,
  url: string
) {
  const context = yield* BrowserContext.make(connection)
  const page = yield* Page.open(context)
  yield* Page.navigate(page, url, { until: "load", maxWait: "10 seconds" })
  return page
})
