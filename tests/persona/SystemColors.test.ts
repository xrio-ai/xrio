// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { linuxSystemColors, windowsSystemColors } from "./Measured.ts"
import { linuxMeasuredFor } from "./MeasuredLinux.ts"
import {
  launch,
  linuxSessionsFor,
  readEachSession,
  readSystemColors,
  runningVersion,
  systemColorSessionsFor
} from "./Sessions.ts"
import { serve, windowScopes } from "./Site.ts"

/**
 * Reads every system colors Session at once, beside a BrowserContext without
 * a Persona, which keeps the host's colors, so that colors a Session gives
 * the whole browser show.
 */
const readSystemColorSessions = Effect.gen(function*() {
  const browser = yield* launch()
  const site = yield* serve()
  const [host, ...sessions] = yield* Effect.all(
    [
      readSystemColors(browser, site),
      ...systemColorSessionsFor(runningVersion(browser)).map((session) =>
        Effect.map(readSystemColors(browser, site, session), (report) => ({ session, report }))
      )
    ],
    { concurrency: "unbounded" }
  )
  return { host, sessions }
})

layer(NodeServices.layer, { excludeTestServices: true })("SystemColors", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("systemColors"))

  run(
    "every window of a Windows Session resolves each system color as Chrome on Windows does, in each color scheme",
    () =>
      Effect.gen(function*() {
        const { sessions } = yield* readSystemColorSessions
        for (const { session, report } of sessions) {
          const preferred = session.persona.preferences.colorScheme
          for (const scope of windowScopes) {
            const schemes = report[scope].schemes
            const where = `${session.persona.id} ${scope}`
            assert.isNotNull(schemes, where)
            assert.deepStrictEqual(schemes.light.keywords, windowsSystemColors.light.keywords, `${where} light`)
            assert.deepStrictEqual(schemes.dark.keywords, windowsSystemColors.dark.keywords, `${where} dark`)
            // A "light dark" scheme follows the Session's preference.
            assert.deepStrictEqual(
              schemes["light dark"].keywords,
              windowsSystemColors[preferred].keywords,
              `${where} light dark`
            )
          }
        }
      }).pipe(Effect.scoped)
  )

  run(
    "a Windows Session's canvases and controls take the colors Chrome on Windows gives them",
    () =>
      Effect.gen(function*() {
        const { sessions } = yield* readSystemColorSessions
        for (const { session, report } of sessions) {
          const preferred = session.persona.preferences.colorScheme
          for (const scope of windowScopes) {
            const schemes = report[scope].schemes
            const where = `${session.persona.id} ${scope}`
            assert.isNotNull(schemes, where)
            for (
              const [scheme, expected] of [
                ["light", windowsSystemColors.light],
                ["dark", windowsSystemColors.dark],
                ["light dark", windowsSystemColors[preferred]]
              ] as const
            ) {
              assert.deepStrictEqual(schemes[scheme].canvas, expected.canvas, `${where} ${scheme} canvas`)
              assert.deepStrictEqual(schemes[scheme].controls, expected.controls, `${where} ${scheme} controls`)
            }
          }
          for (const scope of [...windowScopes, "worker"] as const) {
            assert.deepStrictEqual(
              report[scope].offscreenCanvas,
              windowsSystemColors.offscreenCanvas,
              `${session.persona.id} ${scope} OffscreenCanvas`
            )
          }
        }
      }).pipe(Effect.scoped)
  )

  run("a BrowserContext without a Persona keeps the host's system colors", () =>
    Effect.gen(function*() {
      const { host } = yield* readSystemColorSessions
      for (const scope of windowScopes) {
        const schemes = host[scope].schemes
        assert.isNotNull(schemes, scope)
        for (const scheme of ["light", "dark"] as const) {
          const expected = linuxSystemColors[scheme]
          assert.deepInclude(schemes[scheme].keywords, expected.keywords, `${scope} ${scheme}`)
          assert.deepInclude(schemes[scheme].controls, expected.controls, `${scope} ${scheme} controls`)
        }
      }
    }).pipe(Effect.scoped))

  it.effect.skipIf(!implemented.has("linuxSystemColors"))(
    "every window of a Linux Session resolves each system color as Chrome on its desktop's theme does",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readEachSession(linuxSessionsFor, readSystemColors)
        for (const { session, report } of results) {
          // The theme of the desktop the Session was modeled on: Yaru, Breeze, Mint-Y-Aqua or Adwaita.
          const { theme } = linuxMeasuredFor(session.persona.id)
          for (const scope of windowScopes) {
            const where = `${session.persona.id} ${scope}`
            assert.deepStrictEqual(report[scope].schemes, theme.schemes, where)
            assert.deepStrictEqual(report[scope].offscreenCanvas, theme.offscreenCanvas, `${where} OffscreenCanvas`)
          }
          assert.deepStrictEqual(
            report.worker.offscreenCanvas,
            theme.workerOffscreenCanvas,
            `${session.persona.id} worker OffscreenCanvas`
          )
        }
      }).pipe(Effect.scoped)
  )
})
