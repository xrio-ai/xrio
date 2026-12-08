// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { personasHere } from "@xrio-dev/engine/test/Presenting"
import { Effect } from "effect"
import { beforeEach, inject } from "vitest"
import { type PersonaRegression, skipReason } from "./NoPersona.ts"

/**
 * The build's refusal of any Persona, from its answer to the project's setup
 * (`NoPersonaSetup.ts`), as the reason a case that needs a Persona skips;
 * undefined when the cases run. Where the Engine presents Personas
 * (`personasHere`, Linux), such a refusal fails with a `PersonaRegression`
 * instead (`skipReason`), and so does every case that reads it, so a build
 * that stops applying Personas fails rather than passing by skipping. So the
 * cases can skip only on macOS and Windows, whose builds apply no Persona. A
 * case reads it first, then skips with it by Vitest's
 * `test.skip(reason !== undefined, reason)`.
 */
export const buildPersonaSkip = skipReason(inject("buildPersonaAnswer") ?? undefined, personasHere)

/**
 * Skips every case of the block it is called in with the reason `skip` gives,
 * when it gives one, and fails each with what it fails with.
 */
export const skipAllBy = (skip: Effect.Effect<string | undefined, PersonaRegression>): void => {
  beforeEach(async (test) => {
    const reason = await Effect.runPromise(skip)
    test.skip(reason !== undefined, reason)
  })
}

/**
 * Skips every case of the block it is called in, with the build's answer as
 * the reason, on a build that applies no Persona, and fails each with a
 * `PersonaRegression` where the Engine presents Personas (`buildPersonaSkip`).
 * Called first in a block whose every case needs a Persona.
 */
export const skipAllWithoutPersonas = (): void => skipAllBy(buildPersonaSkip)
