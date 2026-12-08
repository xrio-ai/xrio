// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { googleNetworkVoices } from "./Measured.ts"
import { linuxSessionsFor, readEachSession, readSound, speechSessionsFor } from "./Sessions.ts"
import { windowScopes } from "./Site.ts"

/**
 * The voices a page lists: the device's own, local, in the order the
 * operating system gives them, then Google Chrome's network voices. Only the
 * first is the default.
 */
const expectedVoices = (session: BrowserContext.SessionSettings) =>
  [
    ...session.persona.speech.voices.map((voice) => ({ ...voice, localService: true })),
    ...googleNetworkVoices.map((voice) => ({ ...voice, localService: false }))
  ].map((voice, index) => ({
    name: voice.name,
    lang: voice.lang,
    localService: voice.localService,
    default: index === 0,
    voiceURI: voice.name
  }))

layer(NodeServices.layer, { excludeTestServices: true })("Speech", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("speech"))

  run("every window lists its own Session's voices, then Google Chrome's network voices", () =>
    Effect.gen(function*() {
      // Every Session at once, so voices that leak from one Session into another show.
      const { results } = yield* readEachSession(speechSessionsFor, readSound)
      for (const { session, report } of results) {
        const expected = expectedVoices(session)
        // A document's first getVoices() returns nothing; the voices arrive with voiceschanged.
        assert.strictEqual(report.page.voices.initialCount, 0, session.persona.id)
        for (const scope of windowScopes) {
          const where = `${session.persona.id} ${scope}`
          const { voices } = report[scope]
          assert.isAtLeast(voices.changes, 1, where)
          assert.strictEqual(voices.countAtLastChange, expected.length, where)
          assert.deepStrictEqual(voices.list, expected, where)
        }
      }
    }).pipe(Effect.scoped))

  it.effect.skipIf(!implemented.has("linuxSpeech"))(
    "every window of a Linux Session lists Google Chrome's network voices alone",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readEachSession(linuxSessionsFor, readSound)
        for (const { session, report } of results) {
          // Chrome on Linux reaches no voice of the device's own.
          const expected = expectedVoices(session)
          assert.lengthOf(expected, googleNetworkVoices.length, session.persona.id)
          assert.strictEqual(report.page.voices.initialCount, 0, session.persona.id)
          for (const scope of windowScopes) {
            const where = `${session.persona.id} ${scope}`
            assert.strictEqual(report[scope].voices.countAtLastChange, expected.length, where)
            assert.deepStrictEqual(report[scope].voices.list, expected, where)
          }
        }
      }).pipe(Effect.scoped)
  )
})
