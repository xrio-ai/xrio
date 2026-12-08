// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { launch, read, runningVersion, windowsSession } from "./Sessions.ts"
import { serve } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Xrio.createSessionContext", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("sessionContext"))

  run("creates a Session's context, in which the probe page loads", () =>
    Effect.gen(function*() {
      const browser = yield* launch()
      const site = yield* serve()
      yield* read(browser, site, windowsSession(runningVersion(browser)))
    }).pipe(Effect.scoped))

  run("refuses a Persona it cannot decode, naming the field, and creates no context", () =>
    Effect.gen(function*() {
      const browser = yield* launch()
      const session = windowsSession(runningVersion(browser))
      const persona = { ...session.persona, hardware: { ...session.persona.hardware, concurrency: 0 } }
      const error = yield* BrowserContext.make(browser.connection, { session: { persona } }).pipe(
        Effect.scoped,
        Effect.flip
      )
      assert.include(error.message, "hardware/concurrency")
      const { browserContextIds } = yield* browser.connection.send("Target.getBrowserContexts", {})
      assert.isEmpty(browserContextIds)
    }).pipe(Effect.scoped))

  run("refuses a Persona that claims another browser version", () =>
    Effect.gen(function*() {
      const browser = yield* launch()
      const session = windowsSession("1.0.0.0")
      const error = yield* BrowserContext.make(browser.connection, { session }).pipe(Effect.scoped, Effect.flip)
      assert.include(error.message, "browserVersion")
    }).pipe(Effect.scoped))

  run("disposes of a Session's context when its scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* launch()
      yield* BrowserContext.make(browser.connection, { session: windowsSession(runningVersion(browser)) }).pipe(
        Effect.scoped
      )
      const { browserContextIds } = yield* browser.connection.send("Target.getBrowserContexts", {})
      assert.isEmpty(browserContextIds)
    }).pipe(Effect.scoped))
})
