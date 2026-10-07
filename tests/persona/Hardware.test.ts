// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { launch, read, readBothSessions, runningVersion, windowsSession } from "./Sessions.ts"
import { scopes, serve, windowScopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Hardware", (it) => {
  const run = it.effect.skipIf(!implemented.has("hardware"))

  run("every scope reports its own Session's cores, memory and CPU tier", () =>
    Effect.gen(function*() {
      const { results } = yield* readBothSessions
      for (const { session, report } of results) {
        const { hardware } = session.persona
        for (const scope of scopes) {
          assert.strictEqual(report[scope].hardwareConcurrency, hardware.concurrency, scope)
          assert.strictEqual(report[scope].deviceMemory, hardware.deviceMemory, scope)
        }
        // Chrome exposes the CPU tier to windows only.
        for (const scope of windowScopes) {
          assert.strictEqual(report[scope].cpuPerformance, hardware.cpuPerformance, scope)
        }
        for (const scope of ["worker", "sharedWorker", "serviceWorker"] as const) {
          assert.isNull(report[scope].cpuPerformance, scope)
        }
      }
    }).pipe(Effect.scoped))

  run("a Persona without a CPU tier keeps the browser's", () =>
    Effect.gen(function*() {
      const browser = yield* launch()
      const site = yield* serve()
      const { persona } = windowsSession(runningVersion(browser))
      const { cpuPerformance: _, ...hardware } = persona.hardware
      const [session, plain] = yield* Effect.all([
        read(browser, site, { persona: { ...persona, hardware } }),
        read(browser, site)
      ], { concurrency: 2 })
      for (const scope of windowScopes) {
        assert.strictEqual(session[scope].cpuPerformance, plain[scope].cpuPerformance, scope)
      }
    }).pipe(Effect.scoped))
})
