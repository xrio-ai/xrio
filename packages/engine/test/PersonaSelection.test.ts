// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Random, Schema } from "effect"
import {
  atPoint,
  colorSchemeAt,
  drawDevice,
  eligible,
  fieldTrialsAt,
  type Host,
  memoryBucket,
  personaOf
} from "../src/PersonaSelection.ts"
import { pinnedLibrary } from "./Library.ts"

const server: Host = { threads: 32, architecture: "x86", memory: 32 }

/** A Persona drawn from `entries` for `host`, completed for `windowsLocale`. */
const choose = (entries: Parameters<typeof drawDevice>[0], host: Host, windowsLocale: string) =>
  Effect.flatMap(drawDevice(entries, host), (drawn) => personaOf(drawn, windowsLocale))

layer(NodeServices.layer, { excludeTestServices: true })("choosing a Persona from the library", (it) => {
  const library = Effect.map(pinnedLibrary, ({ entries }) => entries)

  it.effect("leaves out devices with more threads or memory than the machine, or another CPU architecture", () =>
    Effect.gen(function*() {
      const entries = yield* library
      const fewThreads = eligible(entries, { ...server, threads: 8 })
      assert.isTrue(fewThreads.every((e) => e.device.hardware.concurrency <= 8))
      assert.isBelow(fewThreads.length, entries.length)
      const littleMemory = eligible(entries, { ...server, memory: 8 })
      assert.isTrue(littleMemory.every((e) => (e.device.hardware.deviceMemory ?? 64) <= 8))
      assert.isBelow(littleMemory.length, entries.length)
      assert.deepStrictEqual(eligible(entries, server), entries)
      assert.deepStrictEqual(eligible(entries, { ...server, architecture: "arm" }), [])
    }))

  it.effect("has a Windows device and a Linux device for a machine with 8 threads", () =>
    Effect.gen(function*() {
      const systems = eligible(yield* library, { ...server, threads: 8 }).map((entry) =>
        entry.device.operatingSystem.name
      )
      assert.include(systems, "windows")
      assert.include(systems, "linux")
    }))

  it.effect("draws a Windows device and completes it for the Session's Windows", () =>
    Effect.gen(function*() {
      const entries = (yield* library).filter((entry) => entry.device.operatingSystem.name === "windows")
      const persona = yield* choose(entries, server, "ja-Jpan-JP").pipe(Random.withSeed("a Session"))
      assert.deepStrictEqual(persona.fonts.packs, ["japanese"])
      assert.strictEqual(persona.speech.voices[0]?.lang, "ja-JP")
      assert.include(entries.map((entry) => entry.device.id), persona.id)
    }))

  it.effect("draws the same device whatever the place it is completed for, which changes only its Windows' language", () =>
    Effect.gen(function*() {
      const entries = yield* library
      for (const seed of ["a Session", "another Session", "a third Session"]) {
        const drawn = yield* drawDevice(entries, server).pipe(Random.withSeed(seed))
        const inJapan = yield* personaOf(drawn, "ja-Jpan-JP")
        const inGermany = yield* personaOf(drawn, "de-DE")
        const { fonts: _japanFonts, speech: _japanSpeech, ...japanRest } = inJapan
        const { fonts: _germanyFonts, speech: _germanySpeech, ...germanyRest } = inGermany
        assert.deepStrictEqual(japanRest, germanyRest)
        assert.strictEqual(inJapan.id, drawn.device.id)
      }
    }))

  it.effect("draws a Linux device with no font pack, no voice and the light scheme", () =>
    Effect.gen(function*() {
      const entries = (yield* library).filter((entry) => entry.device.operatingSystem.name === "linux")
      assert.isAbove(entries.length, 0)
      for (const seed of ["a Session", "another Session", "a third Session"]) {
        const persona = yield* choose(entries, server, "ja-Jpan-JP").pipe(Random.withSeed(seed))
        assert.deepStrictEqual(persona.fonts, { packs: [], extraFamilies: [] })
        assert.deepStrictEqual(persona.speech.voices, [])
        assert.strictEqual(persona.preferences.colorScheme, "light")
        assert.include(entries.map((entry) => entry.device.id), persona.id)
      }
    }))

  it.effect("fails for a machine no device fits", () =>
    Effect.gen(function*() {
      const entries = yield* library
      const error = yield* Effect.flip(choose(entries, { threads: 2, architecture: "x86", memory: 2 }, "en-US"))
      assert.strictEqual(error._tag, "PersonaUnavailable")
      assert.include(error.reason, "x86 machine with 2 threads and memory bucket 2")
      assert.include(
        error.reason,
        `0 of ${entries.length} have another CPU architecture, ${entries.length} more threads and ${entries.length} more memory`
      )
    }))

  it.effect("fails for a Windows locale that is not a language tag", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(choose(yield* library, server, "x-foo"))
      assert.include(error.reason, `"x-foo" is not a language tag`)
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

describe("memoryBucket", () => {
  const gib = 2 ** 30
  const mib = 2 ** 20

  it.each<readonly [string, number, number]>([
    ["8 GiB", 8 * gib, 8],
    ["a 16 GB machine's 15.6 GiB", 15_974 * mib, 16],
    ["12 GiB, halfway, rounded down", 12 * gib, 8],
    ["just over 12 GiB", 12 * gib + mib, 16],
    ["24 GiB, halfway, rounded down", 24 * gib, 16],
    ["1 GiB, below the least", gib, 2],
    ["128 GiB, above the most", 128 * gib, 32],
    ["a byte short of 2 GiB", 2 * gib - 1, 2]
  ])("buckets %s as Chrome does: %d", (_, bytes, bucket) => {
    assert.strictEqual(memoryBucket(bytes), bucket)
  })
})

describe("colorSchemeAt", () => {
  it("is dark for 3 users in 10", () => {
    assert.strictEqual(colorSchemeAt(0.29), "dark")
    assert.strictEqual(colorSchemeAt(0.3), "light")
  })
})

describe("fieldTrialsAt", () => {
  it("spreads the unload bucket over 0 to 99", () => {
    assert.strictEqual(fieldTrialsAt(0).unloadBucket, 0)
    assert.strictEqual(fieldTrialsAt(0.505).unloadBucket, 50)
    assert.strictEqual(fieldTrialsAt(0.999_999).unloadBucket, 99)
  })

  it("gives every installation 100% of other hosts", () => {
    assert.strictEqual(fieldTrialsAt(0).unloadRolloutPercent, 100)
    assert.strictEqual(fieldTrialsAt(0.999_999).unloadRolloutPercent, 100)
  })
})
