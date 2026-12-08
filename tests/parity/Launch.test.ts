// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem } from "effect"
import { browserEventBound, launch } from "./Launch.ts"
import { serveBlankPage } from "./Server.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Launch", (it) => {
  // Closing the scope once waited only for the browser's pipe to close, which
  // it does while the browser is still writing its profile. The browser was
  // then killed, and on Windows its profile could not be removed until the
  // files it held were released, so the scope failed to close.
  it.effect("closing a launch's scope lets its browser exit by itself, then removes its profile", () =>
    Effect.gen(function*() {
      const url = yield* serveBlankPage()
      const browser = yield* Effect.scoped(Effect.gen(function*() {
        const launched = yield* launch()
        const page = yield* Page.open(yield* BrowserContext.make(launched))
        yield* Page.navigate(page, url, { maxWait: browserEventBound })
        return launched
      }))
      assert.strictEqual(yield* browser.exitCode, 0, "the browser exited by itself, not by a kill")
      assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(browser.userDataDir), "its profile is removed")
    }))
})
