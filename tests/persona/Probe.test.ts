// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { launch, read } from "./Sessions.ts"
import { scopes, serve, windowScopes } from "./Site.ts"

// Runs against any browser, before any surface is implemented, so the probe
// is known to work when a surface's tests first rely on it.
layer(NodeServices.layer, { excludeTestServices: true })("The acceptance probe", (it) => {
  it.effect("reads every scope of a page in two contexts at once", () =>
    Effect.gen(function*() {
      const browser = yield* launch()
      const site = yield* serve()
      const reports = yield* Effect.all([read(browser, site), read(browser, site)], { concurrency: 2 })
      for (const report of reports) {
        for (const scope of scopes) {
          assert.isAbove(report[scope].hardwareConcurrency, 0, scope)
          assert.isNotEmpty(report[scope].userAgent, scope)
          assert.isNotEmpty(report[scope].languages, scope)
        }
        for (const scope of windowScopes) {
          assert.isNotNull(report[scope].view, scope)
          // The samples and the emoji beyond ASCII read as they were measured.
          assert.strictEqual(report[scope].view?.characterSet, "UTF-8", scope)
        }
        for (const scope of ["worker", "sharedWorker", "serviceWorker"] as const) {
          assert.isNull(report[scope].view, scope)
        }
      }
    }).pipe(Effect.scoped))
})
