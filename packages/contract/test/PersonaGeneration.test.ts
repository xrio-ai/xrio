// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Ajv2020 } from "ajv/dist/2020.js"
import { Effect, Schema } from "effect"
import { readFileSync } from "node:fs"
import {
  BrowserVersion,
  decodePersona,
  Persona,
  PersonaHardware,
  PersonaId,
  PersonaLinuxDesktop,
  PersonaOperatingSystem
} from "../src/Persona.ts"
import { generatePersonaJsonSchema, UnsupportedPersonaSchema } from "../src/PersonaGeneration.ts"
import {
  personaDialectIdentity,
  propertyRelations,
  propertyRelationsIdentity,
  propertyRelationsKeyword,
  propertyRelationsVocabulary
} from "../src/PropertyRelations.ts"

// Authored transport data, not an admitted device or library entry.
const fixture: Persona = {
  schemaVersion: 1,
  id: "generation-control",
  browserVersion: "156.0.8078.80",
  operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: false },
  hardware: { concurrency: 8, deviceMemory: 8 },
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
  preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false },
  fonts: { packs: ["japanese"], extraFamilies: ["Century Gothic", "MingLiU_HKSCS-ExtB"] },
  graphics: {
    gpu: { vendorId: 0x8086, deviceId: 0x4688, description: "Intel(R) UHD Graphics" },
    webgl: { maxSamples: 8 },
    webgpu: {
      subgroupMinSize: 8,
      subgroupMaxSize: 16,
      optionalFeatures: [
        "timestamp-query",
        "shader-f16",
        "subgroups",
        "subgroup-size-control",
        "bgra8unorm-storage",
        "texture-formats-tier2"
      ]
    }
  },
  audio: {
    sampleRate: 48000,
    maxChannelCount: 2,
    periodFrames: 480,
    outputLatencyMs: { interactive: 48, balanced: 40, playback: 48 }
  },
  speech: {
    voices: [
      { name: "Microsoft David - English (United States)", lang: "en-US" },
      { name: "Microsoft Mark - English (United States)", lang: "en-US" },
      { name: "Microsoft Zira - English (United States)", lang: "en-US" }
    ]
  },
  fieldTrials: { unloadBucket: 2, unloadRolloutPercent: 80 },
  mediaDevices: { audioInput: true, videoInput: true, audioOutput: true },
  media: {
    videoDecoders: [
      { profile: "h264", maxResolution: "4096x4096", portrait: false },
      { profile: "vp9Profile0", maxResolution: "16384x16384", portrait: false },
      { profile: "vp9Profile2", maxResolution: "16384x16384", portrait: false },
      { profile: "av1Main", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcMain", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcMain10", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcRangeExtensions", maxResolution: "16384x16384", portrait: false }
    ],
    videoEncoders: []
  }
}

/**
 * A strict validator of the generated Persona document, compiled once, on
 * first use. Generation is deterministic, as a test below checks, so every
 * use would compile the same document: generating and compiling it took
 * about 20 ms, and doing so for each of a property's hundred samples went
 * past the test's 5-second limit on a busy machine.
 */
const personaValidator = Effect.runSync(Effect.cached(Effect.gen(function*() {
  const document = yield* generatePersonaJsonSchema(Persona)
  const validator = new Ajv2020({ strict: true })
  validator.addKeyword(propertyRelationsKeyword)
  validator.addMetaSchema(document.dialect)
  return validator.compile(document.schema)
})))

const linuxDesktop: PersonaLinuxDesktop = {
  displayServer: "x11",
  fontSet: "mint-22.3",
  systemUiFamily: "Ubuntu",
  frame: { width: 32, height: 129 },
  selection: { background: "#3daee9", foreground: "#ffffff" },
  keyboardLayout: "us"
}

describe("Persona JSON Schema generation", () => {
  it.effect("validates the core and rejects an oversized work area through the generated document", () =>
    Effect.gen(function*() {
      const validate = yield* personaValidator
      assert.isTrue(validate(fixture))
      assert.isFalse(validate({ ...fixture, display: { ...fixture.display, availableWidth: 1921 } }))
    }))

  it.effect.each([
    { ...fixture, display: { ...fixture.display, availableHeight: 1081 } },
    { ...fixture, display: { ...fixture.display, pixelDepth: 30 } },
    { ...fixture, hardware: { ...fixture.hardware, concurrency: 1.5 } },
    { ...fixture, hardware: { ...fixture.hardware, concurrency: 4097 } },
    { ...fixture, hardware: { ...fixture.hardware, deviceMemory: 3 } },
    { ...fixture, operatingSystem: { ...fixture.operatingSystem, architecture: "arm", wow64: true } },
    { ...fixture, id: "../outside" },
    { ...fixture, browserVersion: "156.00.8078.80" },
    { ...fixture, input: { maxTouchPoints: 0, pointer: "none", hover: true } },
    { ...fixture, credentials: "not-device-data" },
    { ...fixture, operatingSystem: { ...fixture.operatingSystem, undeclared: true } },
    { ...fixture, hardware: { ...fixture.hardware, undeclared: true } },
    { ...fixture, display: { ...fixture.display, undeclared: true } },
    { ...fixture, input: { ...fixture.input, undeclared: true } },
    { ...fixture, hardware: { ...fixture.hardware, physicalMemory: 1_073_741_823 } },
    { ...fixture, hardware: { ...fixture.hardware, physicalMemory: 7_278_104_576.5 } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, displayServer: "mir" } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, fontSet: "gentoo" } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, systemUiFamily: " Ubuntu" } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, frame: { width: 32, height: 513 } } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, selection: { ...linuxDesktop.selection, background: "#3DAEE9" } } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, keyboardLayout: "de" } },
    { ...fixture, linuxDesktop: { ...linuxDesktop, undeclared: true } }
  ])("rejects a contradictory or undeclared JSON core %s", (value) =>
    Effect.gen(function*() {
      const validate = yield* personaValidator
      assert.isFalse(validate(value))
    }))

  it.effect.each<PersonaHardware>([
    { concurrency: 1, deviceMemory: null },
    { concurrency: 4096, deviceMemory: 32, cpuPerformance: null },
    { concurrency: 8, deviceMemory: 8, cpuPerformance: 0 }
  ])("preserves unavailable, unmeasured and zero hardware values %s", (hardware) =>
    Effect.gen(function*() {
      const validate = yield* personaValidator
      const value = { ...fixture, hardware }
      assert.isTrue(validate(value))
      assert.deepStrictEqual(yield* decodePersona(value, fixture.browserVersion), value)
    }))

  it.effect("requires the declared vocabulary instead of accepting a weakened core", () =>
    Effect.gen(function*() {
      const document = yield* generatePersonaJsonSchema(Persona)
      assert.strictEqual(document.schema.$schema, personaDialectIdentity)
      assert.strictEqual(document.dialect.$vocabulary[propertyRelationsVocabulary], true)
      const validator = new Ajv2020({ strict: true })
      validator.addMetaSchema(document.dialect)
      assert.throws(() => validator.compile(document.schema), /unknown keyword/)
    }))

  it.effect("generates identical bytes for the same definition", () =>
    Effect.gen(function*() {
      const first = yield* generatePersonaJsonSchema(Persona)
      const second = yield* generatePersonaJsonSchema(Persona)
      assert.strictEqual(JSON.stringify(first), JSON.stringify(second))
    }))

  it.effect.each<readonly [Schema.Top, string, string]>([
    [Schema.Struct({}), "$", "empty object semantics"],
    [Schema.Struct({ nested: Schema.Struct({}) }), "$/nested", "empty object semantics"],
    [
      Schema.Struct({ nested: Schema.Array(Schema.String) }),
      "$/nested",
      "unbounded list: bound it with Schema.isMaxLength"
    ],
    [
      Schema.Struct({ nested: Schema.Tuple([Schema.String]).check(Schema.isMaxLength(1)) }),
      "$/nested",
      "tuple: a list must have one item type"
    ],
    [
      Schema.Struct({
        nested: Schema.Array(Schema.Struct({ a: Schema.Boolean })).check(Schema.isMaxLength(2), Schema.isUnique())
      }),
      "$/nested/checks/1",
      "uniqueness of a list whose items are not plain values"
    ],
    [
      Schema.Struct({ nested: Schema.String.check(Schema.isMaxLength(2)) }),
      "$/nested/checks/0",
      "length bound on a non-list"
    ],
    [Schema.Struct({ nested: Schema.Unknown }), "$/nested", "Unknown"],
    [
      Schema.Struct({ nested: Schema.String.check(Schema.isPattern(/^.$/)) }),
      "$/nested/checks/0",
      "pattern requires a supported expression"
    ],
    [
      Schema.Struct({ nested: Schema.String.check(Schema.isPattern(/^[^a]$/)) }),
      "$/nested/checks/0",
      "pattern requires a supported expression"
    ],
    ...["^\u{1F600}$", "^[a-\u{1F600}]$", "^\u0085$", "^\u0007$", "^[\uD7FF-\uE000]{2}$", "^[a-z\uD7FF-\uE000]$"].map((
      source
    ): readonly [Schema.Top, string, string] => [
      Schema.Struct({ nested: Schema.String.check(Schema.isPattern(new RegExp(source, ""))) }),
      "$/nested/checks/0",
      "pattern requires a supported expression"
    ]),
    ...["]", "}", "a{b}", "a{1,"].map((source): readonly [Schema.Top, string, string] => [
      Schema.Struct({ nested: Schema.String.check(Schema.isPattern(new RegExp(source))) }),
      "$/nested/checks/0",
      "pattern incompatible with Unicode regex mode"
    ]),
    [Schema.Struct({ nested: Schema.Date }), "$/nested", "Declaration"],
    [Schema.Struct({ nested: Schema.NumberFromString }), "$/nested", "transformation"],
    [
      Schema.Struct({ nested: Schema.String.check(Schema.isPattern(/a/i)) }),
      "$/nested/checks/0",
      "invalid effect/schema/isPattern payload"
    ],
    [
      Schema.Struct({ nested: Schema.String.check(Schema.makeFilter((value) => value === "a")) }),
      "$/nested/checks/0",
      "opaque refinement without representation"
    ],
    [
      Schema.Struct({
        nested: Schema.String.check(
          Schema.makeFilter(() => true, { representation: { id: "future/check", payload: null } })
        )
      }),
      "$/nested/checks/0",
      "future/check"
    ],
    [
      Schema.Struct({
        nested: Schema.Struct({ a: Schema.Int }).check(
          propertyRelations([{ left: "a", operator: "equal", right: "missing" }])
        )
      }),
      "$/nested/checks/0",
      "relation requires a declared required numeric property: missing"
    ],
    [
      Schema.Struct({
        nested: Schema.Struct({ a: Schema.Int, b: Schema.optionalKey(Schema.Int) }).check(
          propertyRelations([{ left: "a", operator: "equal", right: "b" }])
        )
      }),
      "$/nested/checks/0",
      "relation requires a declared required numeric property: b"
    ],
    [
      Schema.Struct({
        nested: Schema.Struct({ a: Schema.Int }).check(
          Schema.makeFilter(() => true, {
            representation: { id: propertyRelationsIdentity, payload: [{ left: "a", operator: "future", right: "a" }] }
          })
        )
      }),
      "$/nested/checks/0",
      "invalid xrio/schema/propertyRelations/1 payload"
    ]
  ])(
    "fails unsupported schema semantics with their location %s",
    ([definition, path, construct]) =>
      Effect.gen(function*() {
        const error = yield* generatePersonaJsonSchema(definition).pipe(Effect.flip)
        assert.instanceOf(error, UnsupportedPersonaSchema)
        assert.strictEqual(error.path, path)
        assert.strictEqual(error.construct, construct)
      })
  )

  it.effect.prop("agrees with strict Effect decoding for generated JSON cores", [
    PersonaId,
    BrowserVersion,
    PersonaOperatingSystem,
    PersonaHardware,
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
    PersonaLinuxDesktop,
    Schema.Boolean
  ], ([id, browserVersion, operatingSystem, hardware, width, height, desktop, hasDesktop]) =>
    Effect.gen(function*() {
      const validate = yield* personaValidator
      const value = {
        ...fixture,
        id,
        browserVersion,
        operatingSystem,
        hardware,
        display: { ...fixture.display, width, height, availableWidth: width, availableHeight: height },
        ...(hasDesktop ? { linuxDesktop: desktop } : {})
      }
      assert.isTrue(validate(value))
      assert.deepStrictEqual(yield* decodePersona(value, browserVersion), value)
      const contradiction = { ...value, display: { ...value.display, availableWidth: width + 1 } }
      assert.isFalse(validate(contradiction))
      assert.isFalse(Schema.decodeUnknownOption(Persona, { onExcessProperty: "error" })(contradiction)._tag === "Some")
    }))

  it.effect.prop("preserves generated ASCII expression semantics", [
    Schema.String.check(Schema.isPattern(/^[a-z0-9]{1,16}$/))
  ], ([literal]) =>
    Effect.gen(function*() {
      const definition = Schema.String.check(Schema.isPattern(new RegExp(`^${literal}$`)))
      const document = yield* generatePersonaJsonSchema(definition)
      const validator = new Ajv2020({ strict: true })
      validator.addKeyword(propertyRelationsKeyword)
      validator.addMetaSchema(document.dialect)
      const validate = validator.compile(document.schema)
      assert.isTrue(validate(literal))
      for (const value of [`${literal}x`, `${literal}\n`, `${String.fromCodePoint(0x1f600)}${literal}`]) {
        assert.isFalse(validate(value))
        assert.isFalse(Schema.is(definition)(value))
      }
    }))

  it.effect.prop("preserves the semantics of Basic Multilingual Plane characters", [
    Schema.String.check(Schema.isPattern(/^[A-Za-zÀ-ÖØ-öø-ɏ ]{0,12}$/))
  ], ([text]) =>
    Effect.gen(function*() {
      const definition = Schema.String.check(Schema.isPattern(/^[A-Za-zÀ-ÖØ-öø-ɏ ]{1,12}$/))
      const document = yield* generatePersonaJsonSchema(definition)
      const validator = new Ajv2020({ strict: true })
      validator.addKeyword(propertyRelationsKeyword)
      validator.addMetaSchema(document.dialect)
      const validate = validator.compile(document.schema)
      for (const value of [text, `${text}×`, `${text}\u{1F600}`, `${text}ɐ`, "Bokmål", "naïve"]) {
        assert.strictEqual(validate(value), Schema.is(definition)(value), JSON.stringify(value))
      }
    }))

  it.effect("compiles a bounded list of one item type that validates as Effect decodes", () =>
    Effect.gen(function*() {
      const family = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ]{1,64}$/))
      const definition = Schema.Struct({
        families: Schema.Array(family).check(Schema.isMaxLength(3), Schema.isMinLength(1), Schema.isUnique())
      })
      const document = yield* generatePersonaJsonSchema(definition)
      assert.deepPropertyVal(document.schema, "properties", {
        families: {
          type: "array",
          items: { type: "string", allOf: [{ pattern: "^[A-Za-z0-9 ]{1,64}$" }] },
          allOf: [{ maxItems: 3 }, { minItems: 1 }, { uniqueItems: true }]
        }
      })
      const validator = new Ajv2020({ strict: true })
      validator.addKeyword(propertyRelationsKeyword)
      validator.addMetaSchema(document.dialect)
      const validate = validator.compile(document.schema)
      for (
        const value of [
          { families: ["Segoe UI"] },
          { families: ["Arial", "Segoe UI Emoji", "Times New Roman"] },
          { families: [] },
          { families: ["Arial", "Arial"] },
          { families: ["A", "B", "C", "D"] },
          { families: ["Segoe-UI"] }
        ]
      ) assert.strictEqual(validate(value), Schema.is(definition)(value), JSON.stringify(value))
    }))

  it.effect("finds a list's maximum length inside a group of checks", () =>
    Effect.gen(function*() {
      const document = yield* generatePersonaJsonSchema(
        Schema.Struct({ flags: Schema.Array(Schema.Boolean).check(Schema.isMaxLength(3).and(Schema.isMinLength(1))) })
      )
      assert.deepPropertyVal(document.schema, "properties", {
        flags: { type: "array", items: { type: "boolean" }, allOf: [{ allOf: [{ maxItems: 3 }, { minItems: 1 }] }] }
      })
    }))

  it.effect("keeps the committed schema and dialect synchronized with the definition", () =>
    Effect.gen(function*() {
      const document = yield* generatePersonaJsonSchema(Persona)
      assert.strictEqual(
        readFileSync(new URL("../generated/persona.schema.json", import.meta.url), "utf8"),
        JSON.stringify(document.schema, null, 2) + "\n"
      )
      assert.strictEqual(
        readFileSync(new URL("../generated/persona-dialect.schema.json", import.meta.url), "utf8"),
        JSON.stringify(document.dialect, null, 2) + "\n"
      )
    }))

  it.effect("retains comparisons through named numeric references", () =>
    Effect.gen(function*() {
      const amount = Schema.Int.annotate({ identifier: "test/Amount" })
      const definition = Schema.Struct({ a: amount, b: amount }).check(propertyRelations([
        { left: "a", operator: "atMost", right: "b" }
      ]))
      const document = yield* generatePersonaJsonSchema(definition)
      const validator = new Ajv2020({ strict: true })
      validator.addKeyword(propertyRelationsKeyword)
      validator.addMetaSchema(document.dialect)
      const validate = validator.compile(document.schema)
      assert.isTrue(validate({ a: 1, b: 2 }))
      assert.isFalse(validate({ a: 3, b: 2 }))
    }))
})
