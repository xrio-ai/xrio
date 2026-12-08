// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { hintedRequests, preferenceSessionsFor, readSessions, requestHeaders } from "./Sessions.ts"
import { headerValue, windowScopes } from "./Site.ts"

// Chrome gives every page that is not an installed web app its own accent
// color, whatever the operating system's.
const chromeAccentColor = "#0075ff"

// The preference hints are bare tokens, unlike the quoted User-Agent hints.
const reduce = (on: boolean) => on ? "reduce" : "no-preference"

layer(NodeServices.layer, { excludeTestServices: true })("Preferences", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("preferences"))

  run(
    "every window reports its own Session's color scheme, motion and transparency, and Chrome's accent color",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readSessions(preferenceSessionsFor)
        for (const { session, report } of results) {
          const { preferences } = session.persona
          for (const scope of windowScopes) {
            assert.deepInclude(report[scope].view, {
              colorScheme: preferences.colorScheme,
              reducedMotion: preferences.reducedMotion,
              reducedTransparency: preferences.reducedTransparency,
              accentColor: chromeAccentColor
            }, `${session.persona.id} ${scope}`)
          }
        }
      }).pipe(Effect.scoped)
  )

  run("each Session's requests carry its own preference Client Hints", () =>
    Effect.gen(function*() {
      const { site, results } = yield* readSessions(preferenceSessionsFor)
      for (const { session } of results) {
        const { preferences } = session.persona
        // The page asked for these, so its later requests carry them.
        for (const path of hintedRequests) {
          const hints = requestHeaders(site, session, path)
          const where = `${session.persona.id} ${path}`
          assert.strictEqual(headerValue(hints, "sec-ch-prefers-color-scheme"), preferences.colorScheme, where)
          assert.strictEqual(
            headerValue(hints, "sec-ch-prefers-reduced-motion"),
            reduce(preferences.reducedMotion),
            where
          )
          assert.strictEqual(
            headerValue(hints, "sec-ch-prefers-reduced-transparency"),
            reduce(preferences.reducedTransparency),
            where
          )
        }
      }
    }).pipe(Effect.scoped))
})
