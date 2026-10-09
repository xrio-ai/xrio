// SPDX-License-Identifier: AGPL-3.0-only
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
