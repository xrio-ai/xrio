// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Path, Random, Schema } from "effect"
import { load } from "../src/PersonaLibrary.ts"
import { atPoint, choose, colorSchemeAt, eligible, type Host } from "../src/PersonaSelection.ts"

const server: Host = { threads: 32, architecture: "x86" }

layer(NodeServices.layer, { excludeTestServices: true })("choosing a Persona from the library", (it) => {
  const library = Effect.gen(function*() {
    const path = yield* Path.Path
    return yield* load(path.join(import.meta.dirname, "..", "personas"), "154.0.8037.97")
  })

  it.effect("leaves out devices with more threads than the machine, or another CPU architecture", () =>
    Effect.gen(function*() {
      const entries = yield* library
      assert.isTrue(
        eligible(entries, { threads: 8, architecture: "x86" }).every((e) => e.device.hardware.concurrency <= 8)
      )
      assert.isBelow(eligible(entries, { threads: 8, architecture: "x86" }).length, entries.length)
      assert.deepStrictEqual(eligible(entries, { threads: 32, architecture: "arm" }), [])
    }))

  it.effect("draws a device and completes it for the Session's Windows", () =>
    Effect.gen(function*() {
      const entries = yield* library
      const persona = yield* choose(entries, server, "ja-Jpan-JP").pipe(Random.withSeed("a Session"))
      assert.deepStrictEqual(persona.fonts.packs, ["japanese"])
      assert.strictEqual(persona.speech.voices[0]?.lang, "ja-JP")
      assert.include(entries.map((entry) => entry.device.id), persona.id)
    }))

  it.effect("fails for a machine no device fits", () =>
    Effect.gen(function*() {
      const entries = yield* library
      const error = yield* Effect.flip(choose(entries, { threads: 2, architecture: "x86" }, "en-US"))
      assert.strictEqual(error._tag, "PersonaUnavailable")
      assert.include(error.reason, "x86 machine with 2 threads")
      assert.include(
        error.reason,
        `0 of ${entries.length} have another CPU architecture and ${entries.length} more threads`
      )
    }))

  it.effect("fails for a Windows whose voices are not known yet, rather than giving it another's", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(choose(yield* library, server, "fi-Latn-FI"))
      assert.include(error.reason, "fi-Latn-FI")
    }))
})

describe("atPoint", () => {
  const entries = [{ id: "a", weight: 1 }, { id: "b", weight: 3 }]

  it("gives each entry a share of the line as large as its weight", () => {
    assert.strictEqual(atPoint(entries, 0)?.id, "a")
    assert.strictEqual(atPoint(entries, 0.249)?.id, "a")
    assert.strictEqual(atPoint(entries, 0.25)?.id, "b")
    assert.strictEqual(atPoint(entries, 0.999)?.id, "b")
  })

  it("draws nothing from no entries", () => {
    assert.isUndefined(atPoint([], 0.5))
  })

  it.prop(
    "always draws an entry of the list",
    [Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 0.9999 }))],
    ([
      point
    ]) => {
      assert.include(entries, atPoint(entries, point))
    }
  )
})

describe("colorSchemeAt", () => {
  it("is dark for 3 users in 10", () => {
    assert.strictEqual(colorSchemeAt(0.29), "dark")
    assert.strictEqual(colorSchemeAt(0.3), "light")
  })
})
