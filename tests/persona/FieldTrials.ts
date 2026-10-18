// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import type { SessionRead } from "./Sessions.ts"
import { persistentHash } from "./SuperFastHash.ts"

/**
 * Whether Chrome denies `unload` handlers on `host`, outside its list of
 * hosts, for an installation in `bucket` with `percent` of hosts deprecated:
 * Chromium's `IsIncludedInGradualRollout`, which hashes the host, then the
 * host's hash's low byte with the bucket.
 */
export const unloadDenied = (host: string, percent: number, bucket: number): boolean => {
  if (percent >= 100) return true
  if (percent <= 0) return false
  const hostHash = persistentHash(new TextEncoder().encode(host))
  return persistentHash(Uint8Array.of(hostHash & 0xff, bucket & 0xff)) % 100 < percent
}

/**
 * Checks that each Session denies `unload` handlers on the page's host,
 * 127.0.0.1, which is on Chrome's list for every installation, and on its
 * frame's host, localhost, only as its own groups decide. The Sessions must
 * show both outcomes on localhost between them, so a single Session fails.
 */
export const assertUnload = (results: ReadonlyArray<SessionRead>) => {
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
}
