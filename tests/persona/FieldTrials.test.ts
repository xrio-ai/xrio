// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { unloadDenied } from "./FieldTrials.ts"
import { implemented } from "./implemented.ts"
import { fieldTrialSessionsFor, readSessions } from "./Sessions.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Field trials", (it) => {
  const run = it.effect.skipIf(!implemented.has("fieldTrials"))

  run(
    "each Session denies unload handlers on the listed page host, and on its frame's host as its own groups decide",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readSessions(fieldTrialSessionsFor)
        const frameDenied = results.map(({ session }) =>
          unloadDenied(
            "localhost",
            session.persona.fieldTrials.unloadRolloutPercent,
            session.persona.fieldTrials.unloadBucket
          )
        )
        // The Sessions must show both outcomes on the frame's host, or they prove nothing per Session.
        assert.sameMembers([...new Set(frameDenied)], [true, false])
        for (const [index, { session, report }] of results.entries()) {
          const where = session.persona.id
          // 127.0.0.1 is on Chrome's list of hosts, for every installation.
          assert.strictEqual(report.page.view?.unload, false, `${where} page`)
          assert.strictEqual(report.frame.view?.unload, !frameDenied[index], `${where} frame`)
        }
      }).pipe(Effect.scoped)
  )
})
