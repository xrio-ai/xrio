// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import {
  BrowserVersion,
  decodePersona,
  Persona,
  PersonaCompatibilityError,
  PersonaFonts,
  PersonaHardware,
  PersonaId,
  PersonaOperatingSystem
} from "../src/Persona.ts"

// A hand-authored transport fixture. It is not an eligible library record.
const fixture: Persona = {
  schemaVersion: 1,
  id: "test-windows-desktop",
  browserVersion: "154.0.8037.97",
  operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: false },
  hardware: { concurrency: 8, deviceMemory: 8, cpuPerformance: 2 },
  display: {
    width: 1920,
    height: 1080,
    availableWidth: 1920,
    availableHeight: 1040,
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio: 1,
    availableLeft: 0,
    availableTop: 0,
    colorGamut: "srgb",
    highDynamicRange: false
  },
  input: { maxTouchPoints: 0, pointer: "fine", hover: true },
  window: { state: "maximized", bookmarksBar: false },
  preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false, accentColor: "#0078d4" },
  fonts: { packs: ["japanese"], extraFamilies: ["Century Gothic", "MingLiU_HKSCS-ExtB"] }
}

const decode = (input: unknown) => decodePersona(input, "154.0.8037.97")

describe("Persona core", () => {
  it.effect("retains a complete explicit core without deriving eligibility", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* decode(fixture), fixture)
    }))

  it.effect.each([
    { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: true },
    { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "32", wow64: false },
    { name: "windows", platformVersion: "19.0.0", architecture: "arm", bitness: "64", wow64: false },
    { name: "macos", platformVersion: "15.0.0", architecture: "arm", bitness: "64", wow64: false },
    { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false }
  ])("accepts the structural OS branch %s", (operatingSystem) =>
    Effect.gen(function*() {
      assert.deepStrictEqual((yield* decode({ ...fixture, operatingSystem })).operatingSystem, operatingSystem)
    }))

  it.effect("accepts font family names as installers write them", () =>
    Effect.gen(function*() {
      const extraFamilies = ["Modern No. 20", "MingLiU_HKSCS-ExtB", "Bookshelf Symbol 7", "Tw Cen MT", "A"]
      const value = yield* decode({ ...fixture, fonts: { packs: [], extraFamilies } })
      assert.deepStrictEqual(value.fonts.extraFamilies, extraFamilies)
    }))

  it.effect("preserves unavailable memory and absent optional CPU data", () =>
    Effect.gen(function*() {
      const value = yield* decode({ ...fixture, hardware: { concurrency: 4, deviceMemory: null } })
      assert.isNull(value.hardware.deviceMemory)
      assert.isFalse(Object.hasOwn(value.hardware, "cpuPerformance"))
    }))

  it.effect("preserves an explicitly unavailable CPU API", () =>
    Effect.gen(function*() {
      const value = yield* decode({ ...fixture, hardware: { ...fixture.hardware, cpuPerformance: null } })
      assert.isNull(value.hardware.cpuPerformance)
      assert.isTrue(Object.hasOwn(value.hardware, "cpuPerformance"))
    }))

  it.effect.each([
    ["a schema version not implemented", { ...fixture, schemaVersion: 2 }],
    ["an empty identifier", { ...fixture, id: "" }],
    ["a path as an identifier", { ...fixture, id: "../../outside" }],
    ["an overlong identifier", { ...fixture, id: "a".repeat(65) }],
    ["a partial browser version", { ...fixture, browserVersion: "154" }],
    ["a noncanonical browser version", { ...fixture, browserVersion: "154.00.8037.97" }],
    ["a noncanonical platform version", {
      ...fixture,
      operatingSystem: { ...fixture.operatingSystem, platformVersion: "019.0.0" }
    }],
    ["an OS not supported", { ...fixture, operatingSystem: { ...fixture.operatingSystem, name: "android" } }],
    ["a macOS WOW64 claim", {
      ...fixture,
      operatingSystem: { ...fixture.operatingSystem, name: "macos", wow64: true }
    }],
    ["a 32-bit OS with WOW64", {
      ...fixture,
      operatingSystem: { ...fixture.operatingSystem, bitness: "32", wow64: true }
    }],
    ["ARM with x86-on-AMD64 WOW64", {
      ...fixture,
      operatingSystem: { ...fixture.operatingSystem, architecture: "arm", wow64: true }
    }],
    ["a Linux Client Hints platform version", {
      ...fixture,
      operatingSystem: { ...fixture.operatingSystem, name: "linux" }
    }],
    ["zero concurrency", { ...fixture, hardware: { ...fixture.hardware, concurrency: 0 } }],
    ["fractional concurrency", { ...fixture, hardware: { ...fixture.hardware, concurrency: 1.5 } }],
    ["non-finite concurrency", { ...fixture, hardware: { ...fixture.hardware, concurrency: Infinity } }],
    ["an unreported desktop memory value", { ...fixture, hardware: { ...fixture.hardware, deviceMemory: 3 } }],
    ["a negative CPU tier", { ...fixture, hardware: { ...fixture.hardware, cpuPerformance: -1 } }],
    ["an unknown CPU tier", { ...fixture, hardware: { ...fixture.hardware, cpuPerformance: 5 } }],
    ["an explicitly undefined CPU measurement", {
      ...fixture,
      hardware: { ...fixture.hardware, cpuPerformance: undefined }
    }],
    ["zero screen width", { ...fixture, display: { ...fixture.display, width: 0 } }],
    ["work area wider than the display", { ...fixture, display: { ...fixture.display, availableWidth: 1921 } }],
    ["work area taller than the display", { ...fixture, display: { ...fixture.display, availableHeight: 1081 } }],
    ["different pixel and color depths", { ...fixture, display: { ...fixture.display, pixelDepth: 30 } }],
    ["a non-finite DPR", { ...fixture, display: { ...fixture.display, devicePixelRatio: NaN } }],
    ["a zero DPR", { ...fixture, display: { ...fixture.display, devicePixelRatio: 0 } }],
    ["a negative touch count", { ...fixture, input: { ...fixture.input, maxTouchPoints: -1 } }],
    ["an unknown pointer", { ...fixture, input: { ...fixture.input, pointer: "mouse" } }],
    ["hover without a pointer", { ...fixture, input: { ...fixture.input, pointer: "none", hover: true } }],
    ["an unknown font pack", { ...fixture, fonts: { ...fixture.fonts, packs: ["klingon"] } }],
    ["a font pack listed twice", { ...fixture, fonts: { ...fixture.fonts, packs: ["japanese", "japanese"] } }],
    ["a font family listed twice", {
      ...fixture,
      fonts: { ...fixture.fonts, extraFamilies: ["Century Gothic", "Century Gothic"] }
    }],
    ["a font family with a leading space", { ...fixture, fonts: { ...fixture.fonts, extraFamilies: [" Arial"] } }],
    ["an overlong font family", { ...fixture, fonts: { ...fixture.fonts, extraFamilies: ["A".repeat(65)] } }],
    ["more font families than any device has", {
      ...fixture,
      fonts: { ...fixture.fonts, extraFamilies: Array.from({ length: 257 }, (_, index) => `Font ${index}`) }
    }],
    ["a Session timezone", { ...fixture, timezone: "UTC" }],
    ["Session languages", { ...fixture, languages: ["en-US"] }],
    ["Route credentials", { ...fixture, proxyPassword: "fixture" }],
    ["a filesystem path", { ...fixture, resourcePath: "/tmp/resource" }],
    ["browser flags", { ...fixture, flags: ["--fixture"] }],
    ["an arbitrary User-Agent", { ...fixture, userAgent: "fixture" }],
    ["an undeclared nested field", { ...fixture, hardware: { ...fixture.hardware, secret: "fixture" } }]
  ])("rejects %s", ([, input]) =>
    Effect.gen(function*() {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(input))))
    }))

  it.effect("returns a typed error when the measured version differs from the running browser", () =>
    Effect.gen(function*() {
      const error = yield* decodePersona(fixture, "156.0.9000.1").pipe(Effect.flip)
      assert.instanceOf(error, PersonaCompatibilityError)
      assert.strictEqual(error._tag, "PersonaCompatibilityError")
    }))

  it.effect.prop("round trips generated valid cores without defaults", [
    PersonaId,
    BrowserVersion,
    PersonaOperatingSystem,
    PersonaHardware,
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
    PersonaFonts
  ], ([id, browserVersion, operatingSystem, hardware, width, height, fonts]) =>
    Effect.gen(function*() {
      // Couple geometry deliberately instead of discarding unrelated random
      // dimensions until they happen to satisfy the cross-field rules.
      const value = {
        ...fixture,
        id,
        browserVersion,
        operatingSystem,
        hardware,
        display: { ...fixture.display, width, height, availableWidth: width, availableHeight: height },
        fonts
      }
      const encoded = yield* Schema.encodeEffect(Persona)(value)
      assert.deepStrictEqual(yield* decodePersona(encoded, value.browserVersion), value)
    }))

  it.effect.prop(
    "rejects unknown keys at every core object boundary",
    [Schema.String],
    ([key]) =>
      Effect.gen(function*() {
        const unknownKey = `unknown-${key}`
        const variants = [
          { ...fixture, [unknownKey]: true },
          { ...fixture, operatingSystem: { ...fixture.operatingSystem, [unknownKey]: true } },
          { ...fixture, hardware: { ...fixture.hardware, [unknownKey]: true } },
          { ...fixture, display: { ...fixture.display, [unknownKey]: true } },
          { ...fixture, input: { ...fixture.input, [unknownKey]: true } },
          { ...fixture, fonts: { ...fixture.fonts, [unknownKey]: true } }
        ]
        for (const value of variants) assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(value))))
      })
  )
})
