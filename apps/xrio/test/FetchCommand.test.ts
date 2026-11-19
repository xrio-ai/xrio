// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Cache, Storage } from "@xrio/engine"
import { startProblem } from "../src/FetchCommand.ts"

const input = { allow: [] }

describe("startProblem", () => {
  it("names the state directory, its database and the cache's settings as what stopped the Engine", () => {
    const storage = startProblem(
      new Storage.StorageUnavailable({ path: "/var/xrio/state", reason: "permission denied" }),
      input
    )
    assert.strictEqual(
      storage,
      "The Engine's state cannot be kept at /var/xrio/state: permission denied; --state-directory names where to keep it"
    )
    const migration = startProblem(new Storage.MigrationFailed({ reason: "it is at version 9" }), input)
    assert.strictEqual(migration, "The state directory's database cannot be used: it is at version 9")
    const settings = startProblem(new Cache.InvalidCacheSettings({ reason: "maxAgeMs: Expected an integer" }), input)
    assert.strictEqual(settings, "The cache's settings cannot be used: maxAgeMs: Expected an integer")
    for (const problem of [storage, migration, settings]) assert.notInclude(problem, "XRIO_PROXY")
  })
})
