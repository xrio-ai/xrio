// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { allowed } from "./Allowed.ts"
import { readReference, readXrio } from "./Browsers.ts"
import { compare, passes } from "./Compare.ts"
import { serve } from "./Fixture.ts"
import * as Report from "./Report.ts"
import { checkIsolated } from "./Setup.ts"

layer(NodeServices.layer, { excludeTestServices: true })("the parity harness", (it) => {
  it.effect(
    "finds nothing a page or server sees that tells Xrio Browser from Chrome of the same version, but what it allows",
    () =>
      Effect.gen(function*() {
        yield* checkIsolated()
        const fixture = yield* serve()
        // One at a time, so that no browser's work slows another's.
        const xrio = yield* readXrio(fixture, "xrio")
        const headful = yield* readReference(fixture, "headful", { headless: false, context: "regular" })
        const headless = yield* readReference(fixture, "headless", { headless: true, context: "regular" })
        const offTheRecord = yield* readReference(fixture, "offTheRecord", { headless: false, context: "offTheRecord" })
        const geometry = yield* readReference(fixture, "geometry", {
          headless: true,
          context: "regular",
          withoutInfobar: true
        })
        const readings = { xrio, headful, headless, offTheRecord, geometry }
        const comparison = compare(readings, allowed)
        const directory = yield* Report.write(comparison, readings)
        const unexplained = comparison.differences.filter((difference) => difference.allowed === undefined)
        assert.isTrue(
          passes(comparison),
          `${unexplained.length} differences are not allowed and ${comparison.stale.length} allowed differences are stale; the report is in ${directory}: ${
            unexplained.slice(0, 20).map((difference) => difference.path).join(", ")
          }`
        )
      }),
    { timeout: 300_000 }
  )
})
