// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { windowsUsKeyboardLayout } from "./Measured.ts"
import { usKeyboardLayout } from "./MeasuredLinux.ts"
import {
  linuxSessionsFor,
  operatingSystemSessionsFor,
  readBothSessions,
  readEachSession,
  readKeyboard
} from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Input", (it) => {
  skipAllWithoutPersonas()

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
        const { results } = yield* readEachSession(linuxSessionsFor, readKeyboard)
        for (const { session, report } of results) {
          // The US layout gives 48 keys under Wayland and X11 alike, with no IntlYen.
          assert.deepStrictEqual(report.page, usKeyboardLayout, session.persona.id)
          assert.isNull(report.frame, `${session.persona.id} frame`)
        }
      }).pipe(Effect.scoped)
  )

  for (
    const { headless, name } of [
      { headless: true, name: "a headless launch" },
      { headless: false, name: "a launch with windows" }
    ]
  ) {
    it.effect.skipIf(!implemented.has("keyboard") || !implemented.has("linuxKeyboard"))(
      `in ${name}, a Windows Session's page reads Chrome on Windows' US layout map beside Linux Sessions' own, which a cross-site frame may not read`,
      () =>
        Effect.gen(function*() {
          // Each Windows identity, and the Linux Sessions read at once beside
          // them, so that neither system's map reaches the other's Sessions.
          // They read the keyboard page, whose page and cross-site frame read
          // only the map: sixteen Sessions reading the full probe page at once
          // held about 12 GiB less page cache under ASan, in a container
          // limited to 16 GiB.
          const { results } = yield* readEachSession(
            (version) => [...operatingSystemSessionsFor(version), ...linuxSessionsFor(version)],
            readKeyboard,
            headless
          )
          // One comparison of every Session, so that a failure lists each one that differs.
          assert.deepStrictEqual(
            Object.fromEntries(results.map(({ report, session }) => [session.persona.id, report])),
            Object.fromEntries(results.map(({ session }) => [session.persona.id, {
              page: session.persona.operatingSystem.name === "windows" ? windowsUsKeyboardLayout : usKeyboardLayout,
              frame: null
            }]))
          )
        }).pipe(Effect.scoped)
    )
  }
})
