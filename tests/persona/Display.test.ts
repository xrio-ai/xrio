// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { readBothSessions } from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Display", (it) => {
  it.effect.skipIf(!implemented.has("display"))(
    "every window reports its own Session's screen",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readBothSessions
        for (const { session, report } of results) {
          const { display } = session.persona
          for (const scope of windowScopes) {
            assert.deepInclude(report[scope].view, {
              width: display.width,
              height: display.height,
              availWidth: display.availableWidth,
              availHeight: display.availableHeight,
              colorDepth: display.colorDepth,
              pixelDepth: display.pixelDepth,
              devicePixelRatio: display.devicePixelRatio
            }, scope)
          }
        }
      }).pipe(Effect.scoped)
  )
})
