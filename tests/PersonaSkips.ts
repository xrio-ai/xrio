// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, inject } from "vitest"

/**
 * The build's refusal of any Persona, as the project's setup found it
 * (`NoPersonaSetup.ts`, with its type in `NoPersona.ts`), when the cases that
 * need a Persona skip; undefined when they run, as they do wherever the Engine
 * presents Personas.
 */
export const buildAppliesNoPersona: string | undefined = inject("buildAppliesNoPersona") ?? undefined

/**
 * Skips every case of the block it is called in, with the build's answer as
 * the reason, on a build that applies no Persona. Called first in a block
 * whose every case needs a Persona.
 */
export const skipAllWithoutPersonas = (): void => {
  const reason = buildAppliesNoPersona
  if (reason !== undefined) beforeEach((test) => test.skip(reason))
}
