// SPDX-License-Identifier: AGPL-3.0-only
import { type Connection, Page } from "@xrio-dev/driver"
import { Effect } from "effect"

/**
 * Opens a blank page in the default regular profile and closes its target
 * with the scope. This keeps page-requested capabilities available when
 * off-the-record profiles would reject them.
 */
export const openBlankRegularPage = Effect.fn("RegularPage.openBlankRegularPage")(
  function*(connection: Connection.Connection) {
    const { targetId } = yield* Effect.acquireRelease(
      connection.send("Target.createTarget", { url: "about:blank" }),
      (created) => connection.send("Target.closeTarget", { targetId: created.targetId }).pipe(Effect.ignore)
    )
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const page: Page.Page = { type: "page", targetId, cdpSessionId: sessionId, ...connection.attached(sessionId) }
    yield* page.send("Page.enable")
    yield* page.send("Page.setLifecycleEventsEnabled", { enabled: true })
    yield* page.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
    return page
  }
)

/**
 * Opens a page in the default regular profile, as `openBlankRegularPage` does, and
 * loads `url` in it. Includes the navigation result so callers can require
 * the fixture's actual response.
 */
export const openRegularPage = Effect.fn("RegularPage.openRegularPage")(function*(
  connection: Connection.Connection,
  url: string
) {
  const page = yield* openBlankRegularPage(connection)
  const navigation = yield* Page.navigate(page, url, { maxWait: "10 seconds", until: "load" })
  return { ...page, navigation }
})
