// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { decodePersona } from "@xrio/contract"
import { Effect, FileSystem, Path } from "effect"
import { complete, load } from "../src/PersonaLibrary.ts"

// The library's own entries, checked against the Chromium version the
// browser is built from, so that an invalid or stale entry fails CI.
layer(NodeServices.layer, { excludeTestServices: true })("the Persona library", (it) => {
  const library = Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const repository = path.join(import.meta.dirname, "..", "..", "..")
    const version = (yield* fs.readFileString(path.join(repository, "browser", "chromium_version.txt"))).trim()
    const entries = yield* load(path.join(import.meta.dirname, "..", "personas"), version)
    return { entries, version }
  })

  it.effect("holds only entries that pass every check, for the pinned browser version", () =>
    Effect.gen(function*() {
      const { entries } = yield* library
      assert.isAbove(entries.length, 0)
    }))

  it.effect("completes every entry into a Persona the contract accepts", () =>
    Effect.gen(function*() {
      const { entries, version } = yield* library
      for (const entry of entries) {
        for (const language of ["en-US", "de-DE", "ja-JP", "zh-TW", "ar-SA"]) {
          const persona = complete(entry.device, language, "dark", { unloadBucket: 0, unloadRolloutPercent: 100 })
          assert.isDefined(persona, `${entry.device.id} in ${language}`)
          yield* decodePersona(persona, version)
        }
      }
    }))
})
