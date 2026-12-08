// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { linuxMeasuredFor } from "./MeasuredLinux.ts"
import {
  launch,
  linuxHardwareSessionsFor,
  read,
  readBothSessions,
  readSessions,
  runningVersion,
  type SessionRead,
  windowsSession
} from "./Sessions.ts"
import { scopes, serve, windowScopes } from "./Site.ts"

/**
 * Checks that every scope of each Session reports its cores and memory, its
 * windows its CPU tier, which Chrome exposes to windows only, and its
 * workers none.
 */
const assertHardware = (results: ReadonlyArray<SessionRead>) => {
  for (const { session, report } of results) {
    const { hardware } = session.persona
    for (const scope of scopes) {
      const where = `${session.persona.id} ${scope}`
      assert.strictEqual(report[scope].hardwareConcurrency, hardware.concurrency, where)
      assert.strictEqual(report[scope].deviceMemory, hardware.deviceMemory, where)
    }
    for (const scope of windowScopes) {
      assert.strictEqual(report[scope].cpuPerformance, hardware.cpuPerformance, `${session.persona.id} ${scope}`)
    }
    for (const scope of ["worker", "sharedWorker", "serviceWorker"] as const) {
      assert.isNull(report[scope].cpuPerformance, `${session.persona.id} ${scope}`)
    }
  }
}

layer(NodeServices.layer, { excludeTestServices: true })("Hardware", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("hardware"))

  run("every scope reports its own Session's cores, memory and CPU tier", () =>
    Effect.gen(function*() {
      const { results } = yield* readBothSessions
      assertHardware(results)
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

  it.effect.skipIf(!implemented.has("linuxHardware"))(
    "every scope of a Linux Session reports its cores, memory and CPU tier, and its windows the heap limit its memory gives",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readSessions(linuxHardwareSessionsFor)
        assertHardware(results)
        for (const { session, report } of results) {
          // V8 sizes the heap from the memory the device reports, or from the
          // representative amount when the Persona reports none.
          const { heapLimit } = linuxMeasuredFor(session.persona.id)
          for (const scope of windowScopes) {
            assert.strictEqual(report[scope].view?.jsHeapSizeLimit, heapLimit, `${session.persona.id} ${scope}`)
          }
        }
      }).pipe(Effect.scoped)
  )
})
