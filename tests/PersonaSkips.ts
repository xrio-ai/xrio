// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { personasHere } from "@xrio-dev/engine/test/Presenting"
import { beforeEach, inject } from "vitest"
import { skipReason } from "./NoPersona.ts"

/**
 * The build's refusal of any Persona, from its answer to the project's setup
 * (`NoPersonaSetup.ts`), when the cases that need a Persona skip; undefined
 * when they run. Where the Engine presents Personas (`personasHere`, Linux),
 * such a refusal throws here instead (`skipReason`), so every file that
 * imports this fails, and a build that stops applying Personas fails the run
 * rather than passing it by skipping. So the cases can skip only on macOS and
 * Windows, whose builds apply no Persona.
 */
export const buildAppliesNoPersona: string | undefined = skipReason(
  inject("buildPersonaAnswer") ?? undefined,
  personasHere
)

/**
 * Skips every case of the block it is called in, with the build's answer as
 * the reason, on a build that applies no Persona. Called first in a block
 * whose every case needs a Persona.
 */
export const skipAllWithoutPersonas = (): void => {
  const reason = buildAppliesNoPersona
  if (reason !== undefined) beforeEach((test) => test.skip(reason))
}
