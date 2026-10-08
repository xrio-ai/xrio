// SPDX-License-Identifier: AGPL-3.0-only
import type { Allowed } from "./Compare.ts"

/**
 * The differences between Xrio Browser and the reference that the harness
 * accepts, each at one path, with its category and reason. An entry no
 * difference matches fails the run, so the list never outlives its reasons.
 */
export const allowed: ReadonlyArray<Allowed> = ["main", "sameSiteFrame", "crossSiteFrame"].map((scope) => ({
  path: `page.${scope}.identity.webdriver`,
  xrio: false,
  reference: true,
  category: "reference",
  reason: "Stock Chromium reports automation when it is controlled over a pipe, as the harness controls the " +
    "reference; a person's Chrome reports false, and Xrio Browser does so on purpose"
}))
