// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { createHash } from "node:crypto"
import * as VerifiedDownload from "../src/VerifiedDownload.ts"

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

describe("VerifiedDownload.readVerified", () => {
  it.effect("gives the bytes it read where they are the ones verified, and refuses a file changed since", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/download`
      const bytes = new TextEncoder().encode("the release's file")
      const expected = { size: bytes.length, sha256: sha256(bytes) }
      yield* fileSystem.writeFile(file, bytes)
      assert.deepStrictEqual(yield* VerifiedDownload.readVerified(file, expected), bytes)
      // The same length, another byte; then one byte short.
      for (const changed of [new TextEncoder().encode("the release's filE"), bytes.subarray(1)]) {
        yield* fileSystem.writeFile(file, changed)
        const error = yield* Effect.flip(VerifiedDownload.readVerified(file, expected))
        assert.strictEqual(error.message, "it is no longer the file verified")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
