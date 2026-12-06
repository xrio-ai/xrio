// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { presentsPersonasOn } from "../src/SessionPool.ts"

/**
 * Whether a Session here can carry a Persona: where the Engine presents
 * Personas (`SessionPool.presentsPersonasOn`). Elsewhere, as on macOS, it
 * presents the machine, and Xrio Browser refuses a Persona by name.
 */
export const personasHere = presentsPersonasOn(process.platform)

/** Why a case that makes a Session with a Persona skips where `personasHere` is false. */
export const withoutPersonas = "the Engine presents this machine, so its Sessions carry no Persona"
