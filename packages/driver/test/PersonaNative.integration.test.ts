// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import {
  BrowserVersion,
  generatePersonaJsonSchema,
  Persona,
  PersonaAudio,
  PersonaFonts,
  PersonaGraphics,
  PersonaHardware,
  PersonaId,
  PersonaLinuxDesktop,
  PersonaMedia,
  PersonaMediaDevices,
  PersonaOperatingSystem,
  PersonaPreferences,
  PersonaSpeech,
  PersonaWindow,
  propertyRelationsKeyword
} from "@xrio/contract"
import { Ajv2020 } from "ajv/dist/2020.js"
import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { generatePersonaNative } from "../scripts/PersonaNativeGeneration.ts"

const validatorPath = process.env["XRIO_PERSONA_VALIDATOR_PATH"] ?? ""
const response = Schema.Struct({
  schemaIdentity: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  runtimeVersion: BrowserVersion,
  accepted: Schema.Boolean,
  encoded: Schema.optionalKey(Schema.Unknown),
  path: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  compiled: Schema.optionalKey(Schema.Boolean)
})
class NativeFixtureError
  extends Schema.TaggedError<NativeFixtureError>()("NativeFixtureError", { reason: Schema.String })
{}
const native = Effect.fn("PersonaNativeTest.native")(
  function*(inputs: ReadonlyArray<unknown>, pattern: boolean = false) {
    const output = yield* Effect.tryPromise({
      try: (signal) =>
        new Promise<string>((resolve, reject) => {
          const child = execFile(validatorPath, pattern ? ["--pattern"] : [], {
            encoding: "utf8",
            signal,
            timeout: 10_000,
            maxBuffer: 16 * 1024 * 1024
          }, (error, stdout) => error === null ? resolve(stdout) : reject(error))
          child.stdin?.on("error", reject)
          child.stdin?.end(inputs.map((input) => JSON.stringify(input)).join("\n") + "\n")
        }),
      catch: (error) => new NativeFixtureError({ reason: String(error) })
    })
    const values = yield* Effect.forEach(
      output.trimEnd().split("\n"),
      (line) => Schema.decodeUnknownEffect(Schema.fromJsonString(response), { onExcessProperty: "error" })(line)
    )
    assert.lengthOf(values, inputs.length)
    const artifacts = yield* generatePersonaNative(Persona)
    for (const value of values) assert.strictEqual(value.schemaIdentity, artifacts.schemaIdentity)
    return values
  }
)
// Authored transport input, not an eligible Persona library record.
const fixture: Persona = {
  schemaVersion: 1,
  id: "native-control",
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
const verify = Effect.fn("PersonaNativeTest.verify")(function*(inputs: ReadonlyArray<unknown>) {
  const document = yield* generatePersonaJsonSchema(Persona)
  const validator = new Ajv2020({ strict: true })
  validator.addKeyword(propertyRelationsKeyword)
  validator.addMetaSchema(document.dialect)
  const validate = validator.compile(document.schema)
  const outputs = yield* native(inputs)
  for (const [index, input] of inputs.entries()) {
    const accepted = Schema.decodeUnknownOption(Persona, { onExcessProperty: "error" })(input)._tag === "Some"
    assert.strictEqual(validate(input), accepted)
    const output = outputs[index]
    assert.isDefined(output)
    assert.strictEqual(output?.accepted, accepted)
    if (accepted) assert.deepStrictEqual(output?.encoded, input)
    else {
      assert.isFalse(Object.hasOwn(output ?? {}, "encoded"))
      assert.isString(output?.path)
      assert.isString(output?.reason)
    }
  }
})

it.live.skipIf(validatorPath === "")(
  "round trips every OS branch and preserves absent, null, zero and false values",
  () =>
    Effect.gen(function*() {
      const systems: ReadonlyArray<PersonaOperatingSystem> = [
        { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: true },
        { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "32", wow64: false },
        { name: "windows", platformVersion: "19.0.0", architecture: "arm", bitness: "64", wow64: false },
        { name: "macos", platformVersion: "15.0.0", architecture: "arm", bitness: "64", wow64: false },
        { name: "macos", platformVersion: "15.0.0", architecture: "x86", bitness: "64", wow64: false },
        { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false },
        { name: "linux", platformVersion: "", architecture: "arm", bitness: "64", wow64: false }
      ]
      const inputs = systems.flatMap((operatingSystem) => [
        { ...fixture, operatingSystem },
        {
          ...fixture,
          operatingSystem,
          hardware: { concurrency: 1, deviceMemory: null, cpuPerformance: null },
          input: { maxTouchPoints: 0, pointer: "none", hover: false }
        },
        {
          ...fixture,
          operatingSystem,
          hardware: { concurrency: 4096, deviceMemory: 32, cpuPerformance: 0 },
          display: { ...fixture.display, colorDepth: 32, pixelDepth: 32, devicePixelRatio: 0.25 }
        }
      ])
      yield* verify(inputs)
    })
)

it.live.skipIf(validatorPath === "")(
  "round trips a screen's label and built-in flag, and refuses malformed ones",
  () =>
    verify([
      ...["DELL P2419H", "Dell Inc. 24\"", "Built-in display", "", "A".repeat(127)].map((label) => ({
        ...fixture,
        display: { ...fixture.display, label }
      })),
      { ...fixture, display: { ...fixture.display, label: "Built-in display", isInternal: true } },
      { ...fixture, display: { ...fixture.display, isInternal: false } },
      ...["DELL P2419H ", " DELL P2419H", "DELL\nP2419H", "Écran intégré", "A".repeat(128), null, 1].map((
        label
      ) => ({ ...fixture, display: { ...fixture.display, label } })),
      ...[1, "true", null].map((isInternal) => ({ ...fixture, display: { ...fixture.display, isInternal } }))
    ])
)

/** The desktop of a Linux laptop: Ubuntu 26.04's GNOME on Wayland, Yaru with its orange accent. */
const linuxDesktop: PersonaLinuxDesktop = {
  displayServer: "wayland",
  fontSet: "ubuntu-26.04",
  systemUiFamily: "Ubuntu Sans",
  frame: { width: 24, height: 112 },
  selection: { background: "#f9ccbc", foreground: "#000000" },
  keyboardLayout: "us"
}

it.live.skipIf(validatorPath === "")(
  "round trips a Linux desktop, its compositor's work area and reported memory, and refuses their malformed values",
  () =>
    Effect.gen(function*() {
      const linux = {
        ...fixture,
        operatingSystem: { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false },
        hardware: { ...fixture.hardware, physicalMemory: 7_278_104_576 },
        linuxDesktop
      } as const
      yield* verify([
        linux,
        { ...linux, linuxDesktop: { ...linuxDesktop, displayServer: "x11", frame: { width: 0, height: 0 } } },
        { ...linux, hardware: { ...linux.hardware, physicalMemory: 1_073_741_824 } },
        { ...linux, hardware: { ...linux.hardware, physicalMemory: 4_398_046_511_104 } },
        { ...linux, hardware: { ...linux.hardware, physicalMemory: 1_073_741_823 } },
        { ...linux, hardware: { ...linux.hardware, physicalMemory: 4_398_046_511_105 } },
        { ...linux, hardware: { ...linux.hardware, physicalMemory: 7_278_104_576.5 } },
        { ...linux, hardware: { ...linux.hardware, physicalMemory: "7278104576" } },
        { ...linux, linuxDesktop: null },
        { ...linux, linuxDesktop: { ...linuxDesktop, displayServer: "mir" } },
        { ...linux, linuxDesktop: { ...linuxDesktop, fontSet: "gentoo" } },
        { ...linux, linuxDesktop: { ...linuxDesktop, systemUiFamily: "Ubuntu Sans " } },
        { ...linux, linuxDesktop: { ...linuxDesktop, frame: { width: 257, height: 112 } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, frame: { width: 24 } } },
        {
          ...linux,
          linuxDesktop: { ...linuxDesktop, selection: { ...linuxDesktop.selection, background: "#F9CCBC" } }
        },
        { ...linux, linuxDesktop: { ...linuxDesktop, selection: { ...linuxDesktop.selection, foreground: "#000" } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, keyboardLayout: "de" } },
        { ...linux, linuxDesktop: { ...linuxDesktop, undeclared: true } },
        { ...linux, linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 1854, height: 1048 } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 0, height: 1048 } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 1853.5, height: 1048 } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 1854 } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 1854, height: 1048, left: 66 } } },
        { ...linux, linuxDesktop: { ...linuxDesktop, waylandWorkArea: null } }
      ])
    })
)

/** The fixture with one voice named `name`. */
const withVoice = (name: string) => ({ ...fixture, speech: { voices: [{ name, lang: "nb-NO" }] } })

it.live.skipIf(validatorPath === "")(
  "agrees on voice names with Latin letters, up to 128 of them in 256 bytes, and refuses other characters",
  () =>
    Effect.gen(function*() {
      const accepted = [
        "Microsoft Jon - Norwegian (Bokmål)",
        "Microsoft Hélène - French (Ça)",
        "\u0180".repeat(128),
        `À${"a".repeat(126)}ɏ`
      ].map(withVoice)
      const refused = [
        "Microsoft Jon × 2",
        "Microsoft Jon ÷ 2",
        "Voice \u{1F600}",
        "Voice \u0085",
        "Voice \u0250",
        "\u0180".repeat(129),
        "Bokmål "
      ].map(withVoice)
      for (const input of accepted) assert.isTrue(Schema.is(Persona)(input), JSON.stringify(input.speech))
      for (const input of refused) assert.isFalse(Schema.is(Persona)(input), JSON.stringify(input.speech))
      yield* verify([...accepted, ...refused])
    })
)

it.live.skipIf(validatorPath === "")(
  "rejects missing, unknown, mistyped, out-of-bounds and contradictory core values",
  () =>
    verify([
      null,
      [],
      true,
      {},
      { ...fixture, schemaVersion: 2 },
      { ...fixture, timezone: "UTC" },
      ...Object.keys(fixture).map((field) =>
        Object.fromEntries(Object.entries(fixture).filter(([key]) => key !== field))
      ),
      ...["id", "browserVersion", "operatingSystem", "hardware", "display", "input"].map((field) => ({
        ...fixture,
        [field]: null
      })),
      ...["", "../outside", "A", "a".repeat(65), "valid\n", "\u00e9", "a\u0000"].map((id) => ({ ...fixture, id })),
      ...["156", "156.00.8078.80", "156.0.8078.80\n"].map((browserVersion) => ({ ...fixture, browserVersion })),
      ...[0, 1.5, 4097, "8"].map((concurrency) => ({ ...fixture, hardware: { ...fixture.hardware, concurrency } })),
      { ...fixture, hardware: { ...fixture.hardware, cpuPerformance: 5 } },
      { ...fixture, hardware: { ...fixture.hardware, deviceMemory: 3 } },
      { ...fixture, hardware: { ...fixture.hardware, undeclared: true } },
      { ...fixture, display: { ...fixture.display, availableWidth: 1921 } },
      { ...fixture, display: { ...fixture.display, availableHeight: 1081 } },
      { ...fixture, display: { ...fixture.display, pixelDepth: 30 } },
      ...[0, 8.01, "1"].map((devicePixelRatio) => ({ ...fixture, display: { ...fixture.display, devicePixelRatio } })),
      { ...fixture, display: { ...fixture.display, undeclared: true } },
      { ...fixture, operatingSystem: { ...fixture.operatingSystem, architecture: "arm", wow64: true } },
      { ...fixture, operatingSystem: { ...fixture.operatingSystem, bitness: "32", wow64: true } },
      { ...fixture, operatingSystem: { ...fixture.operatingSystem, undeclared: true } },
      { ...fixture, input: { maxTouchPoints: 0, pointer: "none", hover: true } },
      { ...fixture, input: { ...fixture.input, maxTouchPoints: 257 } },
      { ...fixture, input: { ...fixture.input, undeclared: true } },
      { ...fixture, fonts: { ...fixture.fonts, packs: ["klingon"] } },
      { ...fixture, fonts: { ...fixture.fonts, packs: ["japanese", "japanese"] } },
      { ...fixture, fonts: { ...fixture.fonts, extraFamilies: ["Century Gothic", "Century Gothic"] } },
      { ...fixture, fonts: { ...fixture.fonts, extraFamilies: [" Arial", "Arial "] } },
      { ...fixture, fonts: { ...fixture.fonts, extraFamilies: Array.from({ length: 257 }, (_, i) => `Font ${i}`) } },
      { ...fixture, fonts: { ...fixture.fonts, undeclared: true } },
      { ...fixture, graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, vendorId: 0x1414 } } },
      { ...fixture, graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, deviceId: 0x100000000 } } },
      { ...fixture, graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, description: "UHD, Graphics" } } },
      { ...fixture, graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, description: " UHD" } } },
      { ...fixture, graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, description: "A".repeat(128) } } },
      { ...fixture, graphics: { ...fixture.graphics, webgl: { maxSamples: 2 } } },
      { ...fixture, graphics: { ...fixture.graphics, webgpu: { ...fixture.graphics.webgpu, subgroupMinSize: 32 } } },
      {
        ...fixture,
        graphics: {
          ...fixture.graphics,
          webgpu: { ...fixture.graphics.webgpu, optionalFeatures: ["subgroups", "subgroups"] }
        }
      },
      { ...fixture, graphics: { ...fixture.graphics, webgpu: { ...fixture.graphics.webgpu, undeclared: true } } },
      { ...fixture, mediaDevices: { ...fixture.mediaDevices, audioInput: "yes" } },
      { ...fixture, mediaDevices: { audioInput: true, videoInput: true } },
      {
        ...fixture,
        media: { ...fixture.media, videoDecoders: [{ profile: "mpeg2", maxResolution: "1920x1080", portrait: false }] }
      },
      { ...fixture, media: { ...fixture.media, videoDecoders: [{ profile: "h264", maxResolution: "1920x1088" }] } },
      {
        ...fixture,
        media: { ...fixture.media, videoEncoders: [{ profile: "vp8", maxWidth: 0, maxHeight: 1080, maxFramerate: 30 }] }
      },
      {
        ...fixture,
        media: {
          ...fixture.media,
          videoEncoders: [{ profile: "vp8", maxWidth: 1920, maxHeight: 1080, maxFramerate: 961 }]
        }
      },
      { ...fixture, audio: { ...fixture.audio, sampleRate: 22050 } },
      { ...fixture, audio: { ...fixture.audio, periodFrames: 480.5 } },
      {
        ...fixture,
        audio: { ...fixture.audio, outputLatencyMs: { ...fixture.audio.outputLatencyMs, playback: 1001 } }
      },
      { ...fixture, audio: { ...fixture.audio, outputLatencyMs: { interactive: 8, balanced: 8 } } },
      { ...fixture, speech: { voices: [{ name: "Microsoft David ", lang: "en-US" }] } },
      { ...fixture, speech: { voices: [{ name: "Microsoft David", lang: "EN-us" }] } },
      { ...fixture, speech: { voices: [{ name: "Microsoft David" }] } },
      { ...fixture, speech: { voices: Array.from({ length: 65 }, (_, i) => ({ name: `Voice ${i}`, lang: "en-US" })) } }
    ])
)

it.live.prop(
  "agrees across Effect, JSON Schema and native decoding for generated cores and contradictions",
  [
    PersonaId,
    BrowserVersion,
    PersonaOperatingSystem,
    PersonaHardware,
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
    PersonaWindow,
    PersonaPreferences,
    PersonaFonts,
    PersonaGraphics,
    PersonaAudio,
    PersonaSpeech,
    PersonaMediaDevices,
    PersonaMedia,
    PersonaLinuxDesktop,
    Schema.Boolean
  ],
  (
    [
      id,
      browserVersion,
      operatingSystem,
      hardware,
      width,
      height,
      window,
      preferences,
      fonts,
      graphics,
      audio,
      speech,
      mediaDevices,
      media,
      desktop,
      hasDesktop
    ]
  ) =>
    Effect.gen(function*() {
      const value = {
        ...fixture,
        id,
        browserVersion,
        operatingSystem,
        hardware,
        display: { ...fixture.display, width, height, availableWidth: width, availableHeight: height },
        window,
        preferences,
        fonts,
        graphics,
        audio,
        speech,
        mediaDevices,
        media,
        ...(hasDesktop ? { linuxDesktop: desktop } : {})
      }
      const key = `unknown-${id}`
      yield* verify([
        value,
        { ...value, display: { ...value.display, availableWidth: width + 1 } },
        { ...value, hardware: { ...hardware, concurrency: Math.min(hardware.concurrency, 4095) + 0.5 } },
        { ...value, [key]: true },
        { ...value, operatingSystem: { ...operatingSystem, [key]: true } },
        { ...value, hardware: { ...hardware, [key]: true } },
        { ...value, display: { ...value.display, [key]: true } },
        { ...value, input: { ...value.input, [key]: true } },
        { ...value, window: { ...window, [key]: true } },
        { ...value, preferences: { ...preferences, [key]: true } },
        { ...value, preferences: { ...preferences, colorScheme: "blue" } },
        { ...value, fonts: { ...fonts, [key]: true } },
        { ...value, graphics: { ...graphics, gpu: { ...graphics.gpu, [key]: true } } },
        { ...value, audio: { ...audio, outputLatencyMs: { ...audio.outputLatencyMs, [key]: true } } },
        { ...value, mediaDevices: { ...mediaDevices, [key]: true } },
        {
          ...value,
          media: {
            ...media,
            videoEncoders: [{ profile: "vp8", maxWidth: 1920, maxHeight: 1080, maxFramerate: 30, [key]: 1 }]
          }
        },
        {
          ...value,
          speech: { voices: [...speech.voices.slice(0, 63), { name: "Voice", lang: "en-US", [key]: true }] }
        },
        {
          ...value,
          graphics: { ...graphics, webgpu: { subgroupMinSize: 128, subgroupMaxSize: 64, optionalFeatures: [] } }
        },
        { ...value, fonts: { ...fonts, extraFamilies: [...fonts.extraFamilies.slice(0, 254), "Arial", "Arial"] } },
        { ...value, linuxDesktop: { ...desktop, frame: { ...desktop.frame, [key]: true } } },
        { ...value, linuxDesktop: { ...desktop, selection: { ...desktop.selection, [key]: true } } }
      ])
    }),
  { skip: validatorPath === "", arbitrary: { runs: 100, seed: 2601006 } }
)

it.live.prop("preserves finite ASCII grammar semantics in the pinned native matcher", [
  Schema.String.check(Schema.isPattern(/^[a-z0-9]{1,16}$/)),
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))
], ([literal, count]) =>
  Effect.gen(function*() {
    const patterns = [
      `^${literal}$`,
      `^(?:${literal}|[a-z]){0,${count}}$`,
      "^(a?b){0,3}$",
      "^[a-z._-]{1,16}$",
      "^a{0}$",
      "^[-a]{0,4}$",
      "^[a-]{0,4}$",
      "^(?:a|b){0,3}?$",
      "^[a$^]{1,3}$",
      "^(?:a|)$"
    ]
    for (const pattern of patterns) {
      const definition = Schema.String.check(Schema.isPattern(new RegExp(pattern)))
      yield* generatePersonaNative(definition)
      const inputs = [
        literal,
        "",
        "a",
        "b",
        "ab",
        "bb",
        "-._",
        "a".repeat(count),
        `${literal}\n`,
        `${literal}\r\n`,
        `\u00e9${literal}`,
        `${literal}\u0000`
      ]
      const outputs = yield* native(inputs.map((value) => ({ pattern, value })), true)
      for (const [index, value] of inputs.entries()) {
        assert.isTrue(outputs[index]?.compiled)
        assert.strictEqual(outputs[index]?.accepted, Schema.is(definition)(value), JSON.stringify({ pattern, value }))
      }
    }
  }), { skip: validatorPath === "", arbitrary: { runs: 100, seed: 2601007 } })

it.live.skipIf(validatorPath === "")(
  "enforces RE2's nested repetition limit at generation",
  () =>
    Effect.gen(function*() {
      for (const pattern of ["^(a{600}){2}$", "^(?:a{400}){3}$", "^(?:a{20}){60}$"]) {
        const definition = Schema.String.check(Schema.isPattern(new RegExp(pattern)))
        const value = "a".repeat(1200)
        assert.isTrue(Schema.is(definition)(value))
        const output = yield* native([{ pattern, value }], true)
        assert.isFalse(output[0]?.compiled)
        const error = yield* generatePersonaNative(definition).pipe(Effect.flip)
        assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
        assert.include(error.construct, "nested repetition")
      }
      for (const pattern of ["^(a{499}){2}$", "^(a{500}){2}$", "^(?:a{20}){50}$", "^(?:a{1000}){0}$"]) {
        const definition = Schema.String.check(Schema.isPattern(new RegExp(pattern)))
        yield* generatePersonaNative(definition)
        const inputs = ["", "a".repeat(998), "a".repeat(999), "a".repeat(1000), "a".repeat(1001)]
        const outputs = yield* native(inputs.map((value) => ({ pattern, value })), true)
        for (const [index, value] of inputs.entries()) {
          assert.isTrue(outputs[index]?.compiled)
          assert.strictEqual(outputs[index]?.accepted, Schema.is(definition)(value))
        }
      }
    })
)
