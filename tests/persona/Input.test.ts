// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { usKeyboardLayout } from "./MeasuredLinux.ts"
import { readBothSessions, readLinuxSessions } from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Input", (it) => {
  it.effect.skipIf(!implemented.has("input"))(
    "every window reports its own Session's pointer and touch points",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readBothSessions
        for (const { session, report } of results) {
          const { input } = session.persona
          for (const scope of windowScopes) {
            assert.deepInclude(report[scope].view, {
              maxTouchPoints: input.maxTouchPoints,
              pointer: input.pointer,
              hover: input.hover
            }, scope)
          }
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("linuxKeyboard"))(
    "a Linux Session's page reads its keyboard layout's map, which a cross-site frame may not read",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readLinuxSessions
        for (const { session, report } of results) {
          // The US layout gives 48 keys under Wayland and X11 alike, with no IntlYen.
          assert.deepStrictEqual(report.page.view?.keyboardLayout, usKeyboardLayout, session.persona.id)
          assert.isNull(report.frame.view?.keyboardLayout, `${session.persona.id} frame`)
        }
      }).pipe(Effect.scoped)
  )
})
