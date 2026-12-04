// SPDX-License-Identifier: AGPL-3.0-only
import type { Connection } from "@xrio-dev/driver"
import { Effect } from "effect"
import { browserEventBound } from "./Launch.ts"

/**
 * The number of account lists the regular profile has completed with a parsed
 * reply: error code zero of `Signin.ListAccountsFailure`. It counts the
 * browser's own answer to a request without cookies as it counts the
 * account origin's.
 */
export const parsedAccountLists = Effect.fn("AccountLists.parsedAccountLists")(
  function*(connection: Connection.Connection) {
    const { histograms } = yield* connection.send("Browser.getHistograms", {
      query: "Signin.ListAccountsFailure",
      delta: false
    })
    return histograms.find((histogram) => histogram.name === "Signin.ListAccountsFailure")
      ?.buckets.find((bucket) => bucket.low <= 0 && bucket.high > 0)?.count ?? 0
  }
)

/** Waits until more than `before` account lists have been parsed. */
export const awaitParsedAccountList = Effect.fn("AccountLists.awaitParsedAccountList")(
  function*(connection: Connection.Connection, before: number) {
    while ((yield* parsedAccountLists(connection)) <= before) yield* Effect.sleep("20 millis")
  },
  Effect.timeout(browserEventBound)
)
