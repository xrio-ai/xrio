// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { assertUnload } from "./FieldTrials.ts"
import { implemented } from "./implemented.ts"
import { fieldTrialSessionsFor, readSessions } from "./Sessions.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Field trials", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("fieldTrials"))

  run(
    "each Session denies unload handlers on the listed page host, and on its frame's host as its own groups decide",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readSessions(fieldTrialSessionsFor)
        assertUnload(results)
      }).pipe(Effect.scoped)
  )
})
