// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Random, Schema } from "effect"
import type { Entry } from "../src/PersonaLibrary.ts"
import {
  atPoint,
  colorSchemeAt,
  drawDevice,
  eligible,
  fieldTrialsAt,
  type Host,
  machineWarning,
  memoryBucket,
  personaOf,
  sessionDevices
} from "../src/PersonaSelection.ts"
import { pinnedLibrary } from "./Library.ts"

const server: Host = { threads: 32, architecture: "x86", memory: 32 }

/** The entries of `entries` whose device presents `os`. */
const ofOs = (entries: ReadonlyArray<Entry>, os: string) =>
  entries.filter((entry) => entry.device.operatingSystem.name === os)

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

  it.effect("fails for a machine no device fits, saying what it lacks, what a Session needs and what to do", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(choose(yield* library, { threads: 2, architecture: "x86", memory: 2 }, "en-US"))
      assert.strictEqual(error._tag, "PersonaUnavailable")
      assert.strictEqual(
        error.reason,
        "no device in the Persona library fits this machine's 2 CPU threads and 3 GiB of memory or less: a Session " +
          "needs at least 4 CPU threads and more than 6 GiB of memory, and Windows, the default, at least 8 CPU " +
          "threads and more than 6 GiB of memory. Run Xrio on a machine with more CPU threads and memory"
      )
    }))

  // What a Session draws among at every size from 1 to 16 threads and each memory bucket, as the library stands:
  // its smallest Windows device has 8 threads and memory 8, and its smallest Linux one 4 threads and memory 8.
  const sizes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].flatMap((threads) =>
    [2, 4, 8, 16, 32].map((memory): Host => ({ threads, architecture: "x86", memory }))
  )

  it.effect("draws among the Windows devices that fit, as before, on a machine with 8 threads and memory 8 or more", () =>
    Effect.gen(function*() {
      const entries = yield* library
      for (const host of sizes.filter((size) => size.threads >= 8 && size.memory >= 8)) {
        assert.deepStrictEqual(
          sessionDevices(entries, "windows", false, host),
          { _tag: "Fits", os: "windows", entries: eligible(ofOs(entries, "windows"), host), fallback: undefined },
          JSON.stringify(host)
        )
        assert.isUndefined(machineWarning(entries, host), JSON.stringify(host))
      }
    }))

  it.effect("falls back to the Linux devices that fit, with a warning, on a machine with 4 to 7 threads", () =>
    Effect.gen(function*() {
      const entries = yield* library
      for (const host of sizes.filter((size) => size.threads >= 4 && size.threads < 8 && size.memory >= 8)) {
        const warning = `Sessions present Linux rather than Windows, the default: no Windows device in the Persona ` +
          `library fits this machine's ${host.threads} CPU threads, and Windows needs at least 8 CPU threads and ` +
          `more than 6 GiB of memory.`
        const linux = eligible(ofOs(entries, "linux"), host)
        assert.isAbove(linux.length, 0)
        assert.deepStrictEqual(
          sessionDevices(entries, "windows", false, host),
          { _tag: "Fits", os: "linux", entries: linux, fallback: warning },
          JSON.stringify(host)
        )
        assert.strictEqual(machineWarning(entries, host), warning)
        // No device it draws claims more threads or memory than the machine has.
        assert.isTrue(linux.every((entry) => entry.device.hardware.concurrency <= host.threads))
        assert.isTrue(linux.every((entry) => (entry.device.hardware.deviceMemory ?? 64) <= host.memory))
      }
    }))

  it.effect("refuses Windows asked for on a machine with 4 to 7 threads, and draws Linux asked for with no warning", () =>
    Effect.gen(function*() {
      const entries = yield* library
      const host: Host = { threads: 4, architecture: "x86", memory: 16 }
      assert.deepStrictEqual(sessionDevices(entries, "windows", true, host), {
        _tag: "OsTooLarge",
        reason: "no Windows device in the Persona library fits this machine's 4 CPU threads, and Windows needs at " +
          "least 8 CPU threads and more than 6 GiB of memory"
      })
      assert.deepStrictEqual(sessionDevices(entries, "linux", true, host), {
        _tag: "Fits",
        os: "linux",
        entries: eligible(ofOs(entries, "linux"), host),
        fallback: undefined
      })
    }))

  it.effect("starts no Session on a machine with under 4 threads, or memory 2 or 4, whatever is asked", () =>
    Effect.gen(function*() {
      const entries = yield* library
      for (const host of sizes.filter((size) => size.threads < 4 || size.memory < 8)) {
        for (const [os, asked] of [["windows", false], ["windows", true], ["linux", true]] as const) {
          const devices = sessionDevices(entries, os, asked, host)
          assert.strictEqual(devices._tag, "NothingFits", JSON.stringify({ host, os, asked }))
        }
        assert.match(machineWarning(entries, host) ?? "", /^No Session can start: no device in the Persona library/)
      }
    }))

  it.effect("names what falls short and the way out", () =>
    Effect.gen(function*() {
      const entries = yield* library
      assert.strictEqual(
        machineWarning(entries, { threads: 2, architecture: "x86", memory: 32 }),
        "No Session can start: no device in the Persona library fits this machine's 2 CPU threads: a Session needs at " +
          "least 4 CPU threads and more than 6 GiB of memory, and Windows, the default, at least 8 CPU threads and " +
          "more than 6 GiB of memory. Give Xrio more CPU threads, as by raising its container's CPU limit, or run it " +
          "on a larger machine."
      )
      assert.strictEqual(
        machineWarning(entries, { threads: 16, architecture: "x86", memory: 4 }),
        "No Session can start: no device in the Persona library fits this machine's 6 GiB of memory or less: a " +
          "Session needs at least 4 CPU threads and more than 6 GiB of memory, and Windows, the default, at least 8 " +
          "CPU threads and more than 6 GiB of memory. Run Xrio on a machine with more memory: a container's memory " +
          "limit is not what counts, the machine's memory is."
      )
      assert.strictEqual(
        machineWarning(entries, { threads: 1, architecture: "x86", memory: 16 }),
        "No Session can start: no device in the Persona library fits this machine's 1 CPU thread: a Session needs at " +
          "least 4 CPU threads and more than 6 GiB of memory, and Windows, the default, at least 8 CPU threads and " +
          "more than 6 GiB of memory. Give Xrio more CPU threads, as by raising its container's CPU limit, or run it " +
          "on a larger machine."
      )
      assert.strictEqual(
        machineWarning(entries, { threads: 16, architecture: "arm", memory: 32 }),
        "No Session can start: no device in the Persona library fits this machine's Arm processor: a Session needs at " +
          "least 4 CPU threads and more than 6 GiB of memory, and Windows, the default, at least 8 CPU threads and " +
          "more than 6 GiB of memory. Run Xrio on an x86 machine."
      )
    }))

  it.effect("warns of nothing and falls back to nothing where the library has no Windows device", () =>
    Effect.gen(function*() {
      const linux = ofOs(yield* library, "linux")
      const host: Host = { threads: 4, architecture: "x86", memory: 16 }
      assert.isUndefined(machineWarning(linux, host))
      assert.strictEqual(
        machineWarning(linux, { ...host, threads: 2 }),
        "No Session can start: no device in the Persona library fits this machine's 2 CPU threads: a Session needs at " +
          "least 4 CPU threads and more than 6 GiB of memory. Give Xrio more CPU threads, as by raising its " +
          "container's CPU limit, or run it on a larger machine."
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
