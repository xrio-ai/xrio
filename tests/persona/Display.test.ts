// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { hdrScreenSessionsFor, readSessions, screenSessionsFor } from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

// A screen matches its own color gamut and every narrower one.
const gamuts = ["srgb", "p3", "rec2020"] as const
const gamutsThrough = (gamut: (typeof gamuts)[number]) => gamuts.slice(0, gamuts.indexOf(gamut) + 1)

layer(NodeServices.layer, { excludeTestServices: true })("Display", (it) => {
  for (
    const { surface, name, sessionsFor } of [
      { surface: "display", name: "every window reports its own Session's SDR screen", sessionsFor: screenSessionsFor },
      {
        surface: "displayHighDynamicRange",
        name: "every window reports its own Session's HDR screen",
        sessionsFor: hdrScreenSessionsFor
      }
    ] as const
  ) {
    // HDR isolation also requires the SDR base surface.
    it.effect.skipIf(!implemented.has("display") || !implemented.has(surface))(
      name,
      () =>
        Effect.gen(function*() {
          const { results } = yield* readSessions(sessionsFor)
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
                devicePixelRatio: display.devicePixelRatio,
                availLeft: display.availableLeft,
                availTop: display.availableTop,
                colorGamuts: gamutsThrough(display.colorGamut),
                highDynamicRange: display.highDynamicRange
              }, `${session.persona.id} ${scope}`)
              const view = report[scope].view
              assert.isTrue(view?.deviceSizeMatches, `${session.persona.id} ${scope}: device-width and device-height`)
              assert.isTrue(view?.resolutionMatches, `${session.persona.id} ${scope}: resolution`)
              assert.strictEqual(
                view?.colorBits,
                display.highDynamicRange ? 10 : 8,
                `${session.persona.id} ${scope}: color`
              )
            }
          }
        }).pipe(Effect.scoped)
    )
  }
})
