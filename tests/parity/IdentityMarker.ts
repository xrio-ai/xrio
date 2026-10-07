// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"

/** Rejects project names, hexadecimal source revisions and commit positions in native identity. */
export const assertUnmarked = (value: string, where: string): void => {
  assert.notMatch(value, /xrio/iu, where)
  assert.notMatch(value, /\b[a-f0-9]{7,40}\b|@\{#\d+\}/iu, `${where}: no source revision`)
}
