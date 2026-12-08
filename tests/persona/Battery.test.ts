// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { readOperatingSystemSessions } from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Battery", (it) => {
  skipAllWithoutPersonas()

  it.effect.skipIf(!implemented.has("battery"))(
    "every window reports a battery on mains power and full, never the host's own",
    () =>
      Effect.gen(function*() {
        // A Session starts on mains power with a full battery, which is also
        // what Chrome on Windows reports for a desktop without one: the
        // device's runtime would matter only once a Session runs on battery.
        const { results } = yield* readOperatingSystemSessions
        for (const { session, report } of results) {
          for (const scope of windowScopes) {
            assert.deepStrictEqual(report[scope].view?.battery, {
              charging: true,
              chargingTime: 0,
              dischargingTime: "Infinity",
              level: 1
            }, `${session.persona.id} ${scope}`)
          }
        }
      }).pipe(Effect.scoped)
  )
})
