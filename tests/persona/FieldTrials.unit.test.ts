// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { unloadDenied } from "./FieldTrials.ts"
import { persistentHash } from "./SuperFastHash.ts"

describe("unloadDenied", () => {
  // Read from Chrome for Testing 154.0.8037.97 with `DeprecateUnload:rollout_percent/<percent>` and
  // `DeprecateUnloadByBucket:rollout_bucket/<bucket>`, as `featurePolicy.allowsFeature("unload")` on localhost.
  it("agrees with Chrome on localhost", () => {
    for (const bucket of [0, 1, 3]) assert.isTrue(unloadDenied("localhost", 80, bucket), `bucket ${bucket}`)
    for (const bucket of [2, 4, 8]) assert.isFalse(unloadDenied("localhost", 80, bucket), `bucket ${bucket}`)
    assert.isTrue(unloadDenied("localhost", 100, 2))
  })

  it("denies on no host at 0% and on every host at 100%", () => {
    assert.isFalse(unloadDenied("example.com", 0, 7))
    assert.isTrue(unloadDenied("example.com", 100, 7))
  })

  it("puts about the rollout's share of buckets in it", () => {
    const denied = Array.from({ length: 100 }, (_, bucket) => unloadDenied("localhost", 80, bucket))
    assert.strictEqual(denied.filter(Boolean).length, 81)
  })
})

describe("persistentHash", () => {
  it("hashes nothing to 0", () => {
    assert.strictEqual(persistentHash(new Uint8Array()), 0)
  })
})
