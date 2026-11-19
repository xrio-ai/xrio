// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import {
  BrowserVersion,
  decodePersona,
  Persona,
  PersonaAudio,
  PersonaCompatibilityError,
  PersonaFonts,
  PersonaGraphics,
  PersonaHardware,
  PersonaId,
  PersonaLinuxDesktop,
  PersonaMedia,
  PersonaMediaDevices,
  PersonaOperatingSystem,
  PersonaSpeech
} from "../src/Persona.ts"

// A hand-authored transport fixture. It is not an eligible library record.
const fixture: Persona = {
  schemaVersion: 1,
  id: "test-windows-desktop",
  browserVersion: "156.0.8078.80",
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

const decode = (input: unknown) => decodePersona(input, "156.0.8078.80")

// The desktop of a Linux laptop: Ubuntu 26.04's GNOME on Wayland, Yaru with its orange accent.
const linuxDesktop: PersonaLinuxDesktop = {
  displayServer: "wayland",
  fontSet: "ubuntu-26.04",
  systemUiFamily: "Ubuntu Sans",
  frame: { width: 24, height: 112 },
  selection: { background: "#f9ccbc", foreground: "#000000" },
  keyboardLayout: "us"
}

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

  it.effect("accepts a Linux desktop and the memory a device reports", () =>
    Effect.gen(function*() {
      const linux = {
        ...fixture,
        operatingSystem: { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false },
        hardware: { ...fixture.hardware, physicalMemory: 7_278_104_576 },
        graphics: {
          ...fixture.graphics,
          gpu: { vendorId: 0x8086, deviceId: 0x8a56, description: "Mesa Intel(R) UHD Graphics (ICL GT1)" }
        },
        linuxDesktop
      } as const
      assert.deepStrictEqual(yield* decode(linux), linux)
      const x11 = {
        ...linux,
        linuxDesktop: {
          ...linuxDesktop,
          displayServer: "x11",
          fontSet: "fedora-44-kde",
          systemUiFamily: "Noto Sans",
          frame: { width: 32, height: 129 },
          selection: { background: "#3daee9", foreground: "#ffffff" }
        }
      } as const
      assert.deepStrictEqual(yield* decode(x11), x11)
      // Ubuntu 24.04's work area at 1920x1080, the screen less its top bar and dock, on this desktop; the
      // fixture's window is maximized.
      const withWorkArea = {
        ...linux,
        linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 1854, height: 1048 } }
      } as const
      assert.deepStrictEqual(yield* decode(withWorkArea), withWorkArea)
      assert.isFalse(Object.hasOwn((yield* decode(linux)).linuxDesktop!, "waylandWorkArea"))
      assert.isFalse(Object.hasOwn(yield* decode(fixture), "linuxDesktop"))
      assert.isFalse(Object.hasOwn((yield* decode(fixture)).hardware, "physicalMemory"))
    }))

  it.effect("accepts GPUs as drivers report them, and no WebGPU adapter", () =>
    Effect.gen(function*() {
      const gpus = [
        { vendorId: 0x1002, deviceId: 0x747e, description: "AMD  Radeon RX 7800 XT" },
        { vendorId: 0x4d4f4351, deviceId: 0x36334330, description: "Qualcomm(R) Adreno(TM) X1-85 GPU" },
        { vendorId: 0x8086, deviceId: 0x7d51, description: "Intel(R) Arc(TM) 140T GPU (16GB)" }
      ] as const
      for (const gpu of gpus) {
        const value = yield* decode({ ...fixture, graphics: { ...fixture.graphics, gpu } })
        assert.deepStrictEqual(value.graphics.gpu, gpu)
      }
      const withoutAdapter = yield* decode({ ...fixture, graphics: { ...fixture.graphics, webgpu: null } })
      assert.isNull(withoutAdapter.graphics.webgpu)
      const withoutSubgroups = { subgroupMinSize: 0, subgroupMaxSize: 0, optionalFeatures: [] } as const
      const value = yield* decode({ ...fixture, graphics: { ...fixture.graphics, webgpu: withoutSubgroups } })
      assert.deepStrictEqual(value.graphics.webgpu, withoutSubgroups)
    }))

  it.effect("accepts voices as operating systems list them, and none", () =>
    Effect.gen(function*() {
      const voices = [
        { name: "Microsoft Hortense - French (France)", lang: "fr-FR" },
        { name: "Microsoft Pavel - Russian (Russia)", lang: "ru-RU" },
        { name: "Microsoft Sabina - Spanish (Mexico)", lang: "es-MX" },
        { name: "Microsoft Raul - Spanish (Latin America)", lang: "es-419" },
        { name: "Microsoft Dragan - Serbian (Latin, Serbia)", lang: "sr-Latn-RS" },
        { name: "Microsoft Jon - Norwegian (Bokmål)", lang: "nb-NO" }
      ]
      assert.deepStrictEqual((yield* decode({ ...fixture, speech: { voices } })).speech.voices, voices)
      assert.deepStrictEqual((yield* decode({ ...fixture, speech: { voices: [] } })).speech.voices, [])
    }))

  it.effect("accepts screen labels as Chrome reports them, and a built-in screen", () =>
    Effect.gen(function*() {
      // A monitor's EDID name, GNOME's maker and size for a monitor, Chrome's
      // name for a laptop panel under X11, and the empty label of a panel whose
      // EDID gives no name, then the longest label accepted.
      for (const label of ["DELL P2419H", "Dell Inc. 24\"", "Built-in display", "", "A".repeat(127)]) {
        const display = { ...fixture.display, label, isInternal: label === "Built-in display" }
        assert.deepStrictEqual((yield* decode({ ...fixture, display })).display, display)
      }
      assert.isFalse(Object.hasOwn((yield* decode(fixture)).display, "label"))
      assert.isFalse(Object.hasOwn((yield* decode(fixture)).display, "isInternal"))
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
    ["a partial browser version", { ...fixture, browserVersion: "156" }],
    ["a noncanonical browser version", { ...fixture, browserVersion: "156.00.8078.80" }],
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
    ["reported memory below a gigabyte", {
      ...fixture,
      hardware: { ...fixture.hardware, physicalMemory: 1_000_000_000 }
    }],
    ["fractional reported memory", { ...fixture, hardware: { ...fixture.hardware, physicalMemory: 7_278_104_576.5 } }],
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
    // Chrome trims an EDID name's trailing spaces, and the schema holds none that starts with one.
    ["a screen label ending in a space", { ...fixture, display: { ...fixture.display, label: "DELL P2419H " } }],
    ["a screen label starting with a space", { ...fixture, display: { ...fixture.display, label: " DELL P2419H" } }],
    ["a screen label with a line break", { ...fixture, display: { ...fixture.display, label: "DELL\nP2419H" } }],
    ["a localized screen label", { ...fixture, display: { ...fixture.display, label: "Écran intégré" } }],
    ["an overlong screen label", { ...fixture, display: { ...fixture.display, label: "A".repeat(128) } }],
    ["a built-in flag that is not a boolean", { ...fixture, display: { ...fixture.display, isInternal: 1 } }],
    ["an explicitly undefined screen label", { ...fixture, display: { ...fixture.display, label: undefined } }],
    ["a negative touch count", { ...fixture, input: { ...fixture.input, maxTouchPoints: -1 } }],
    ["an unknown pointer", { ...fixture, input: { ...fixture.input, pointer: "mouse" } }],
    ["hover without a pointer", { ...fixture, input: { ...fixture.input, pointer: "none", hover: true } }],
    ["a GPU vendor Windows Chrome does not list", {
      ...fixture,
      graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, vendorId: 0x1414 } }
    }],
    ["a zero device id", {
      ...fixture,
      graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, deviceId: 0 } }
    }],
    ["a device id wider than 32 bits", {
      ...fixture,
      graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, deviceId: 0x100000000 } }
    }],
    ["a GPU description with a comma", {
      ...fixture,
      graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, description: "Intel(R) UHD, Graphics" } }
    }],
    ["a GPU description with a trailing space", {
      ...fixture,
      graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, description: "Intel(R) UHD Graphics " } }
    }],
    ["a GPU description longer than Chrome keeps", {
      ...fixture,
      graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, description: "A".repeat(128) } }
    }],
    ["a sample count WebGL does not report", {
      ...fixture,
      graphics: { ...fixture.graphics, webgl: { maxSamples: 2 } }
    }],
    ["a subgroup minimum above its maximum", {
      ...fixture,
      graphics: {
        ...fixture.graphics,
        webgpu: { ...fixture.graphics.webgpu!, subgroupMinSize: 32, subgroupMaxSize: 16 }
      }
    }],
    ["a subgroup size that is not a power of two", {
      ...fixture,
      graphics: { ...fixture.graphics, webgpu: { ...fixture.graphics.webgpu!, subgroupMinSize: 12 } }
    }],
    ["a WebGPU feature every adapter has", {
      ...fixture,
      graphics: {
        ...fixture.graphics,
        webgpu: { ...fixture.graphics.webgpu!, optionalFeatures: ["texture-compression-bc"] }
      }
    }],
    ["a WebGPU feature listed twice", {
      ...fixture,
      graphics: {
        ...fixture.graphics,
        webgpu: { ...fixture.graphics.webgpu!, optionalFeatures: ["timestamp-query", "timestamp-query"] }
      }
    }],
    ["a decoder profile Chrome does not probe", {
      ...fixture,
      media: { ...fixture.media, videoDecoders: [{ profile: "mpeg2", maxResolution: "1920x1080", portrait: false }] }
    }],
    ["a decoder size off Chrome's ladder", {
      ...fixture,
      media: {
        ...fixture.media,
        videoDecoders: [{ profile: "vp9Profile0", maxResolution: "5120x2880", portrait: false }]
      }
    }],
    ["more decoders than profiles", {
      ...fixture,
      media: {
        ...fixture.media,
        videoDecoders: Array.from(
          { length: 10 },
          () => ({ profile: "h264", maxResolution: "1920x1088", portrait: false })
        )
      }
    }],
    ["an encoder frame rate of zero", {
      ...fixture,
      media: {
        ...fixture.media,
        videoEncoders: [{ profile: "h264High", maxWidth: 4096, maxHeight: 2304, maxFramerate: 0 }]
      }
    }],
    ["an encoder profile Chrome does not encode", {
      ...fixture,
      media: {
        ...fixture.media,
        videoEncoders: [{ profile: "h264High10", maxWidth: 1920, maxHeight: 1080, maxFramerate: 30 }]
      }
    }],
    ["a media device kind that does not exist", {
      ...fixture,
      mediaDevices: { ...fixture.mediaDevices, midiInput: true }
    }],
    ["a sample rate no device uses", { ...fixture, audio: { ...fixture.audio, sampleRate: 22050 } }],
    ["a channel count no device has", { ...fixture, audio: { ...fixture.audio, maxChannelCount: 3 } }],
    ["a fractional engine period", { ...fixture, audio: { ...fixture.audio, periodFrames: 480.5 } }],
    ["an engine period shorter than any device's", { ...fixture, audio: { ...fixture.audio, periodFrames: 16 } }],
    ["a negative output latency", {
      ...fixture,
      audio: { ...fixture.audio, outputLatencyMs: { ...fixture.audio.outputLatencyMs, balanced: -8 } }
    }],
    ["an output latency for a hint that does not exist", {
      ...fixture,
      audio: { ...fixture.audio, outputLatencyMs: { ...fixture.audio.outputLatencyMs, realtime: 8 } }
    }],
    ["a voice name with a leading space", {
      ...fixture,
      speech: { voices: [{ name: " Microsoft David", lang: "en-US" }] }
    }],
    ["a voice name with a character other than a Latin letter", {
      ...fixture,
      speech: { voices: [{ name: "Microsoft Jon \u{1F600}", lang: "nb-NO" }] }
    }],
    ["a voice language without a region", {
      ...fixture,
      speech: { voices: [{ name: "Microsoft David", lang: "en" }] }
    }],
    ["more voices than any device has", {
      ...fixture,
      speech: { voices: Array.from({ length: 65 }, (_, index) => ({ name: `Voice ${index}`, lang: "en-US" })) }
    }],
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
    ["a display server Chrome does not draw through", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, displayServer: "mir" }
    }],
    ["a font set the schema does not list", { ...fixture, linuxDesktop: { ...linuxDesktop, fontSet: "gentoo" } }],
    ["a system-ui family with a trailing space", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, systemUiFamily: "Ubuntu Sans " }
    }],
    ["a frame wider than any desktop draws", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, frame: { width: 257, height: 112 } }
    }],
    ["a fractional frame", { ...fixture, linuxDesktop: { ...linuxDesktop, frame: { width: 24, height: 112.5 } } }],
    ["a selection color in capitals", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, selection: { ...linuxDesktop.selection, background: "#F9CCBC" } }
    }],
    ["a selection color without its hash", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, selection: { ...linuxDesktop.selection, foreground: "000000" } }
    }],
    ["a keyboard layout without a map", { ...fixture, linuxDesktop: { ...linuxDesktop, keyboardLayout: "de" } }],
    ["a compositor's work area of no width", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 0, height: 1048 } }
    }],
    ["a fractional compositor's work area", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, waylandWorkArea: { width: 1853.5, height: 1048 } }
    }],
    ["a compositor's work area with a position", {
      ...fixture,
      linuxDesktop: { ...linuxDesktop, waylandWorkArea: { left: 66, top: 32, width: 1854, height: 1048 } }
    }],
    ["a Linux desktop without its frame", {
      ...fixture,
      linuxDesktop: {
        displayServer: "wayland",
        fontSet: "ubuntu-26.04",
        systemUiFamily: "Ubuntu Sans",
        selection: linuxDesktop.selection,
        keyboardLayout: "us"
      }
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

  it.effect.prop(
    "round trips generated valid cores without defaults",
    [
      PersonaId,
      BrowserVersion,
      PersonaOperatingSystem,
      PersonaHardware,
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 })),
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
        // Couple geometry deliberately instead of discarding unrelated random
        // dimensions until they happen to satisfy the cross-field rules.
        const value = {
          ...fixture,
          id,
          browserVersion,
          operatingSystem,
          hardware,
          display: { ...fixture.display, width, height, availableWidth: width, availableHeight: height },
          fonts,
          graphics,
          audio,
          speech,
          mediaDevices,
          media,
          ...(hasDesktop ? { linuxDesktop: desktop } : {})
        }
        const encoded = yield* Schema.encodeEffect(Persona)(value)
        assert.deepStrictEqual(yield* decodePersona(encoded, value.browserVersion), value)
      })
  )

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
          { ...fixture, fonts: { ...fixture.fonts, [unknownKey]: true } },
          { ...fixture, graphics: { ...fixture.graphics, [unknownKey]: true } },
          { ...fixture, audio: { ...fixture.audio, [unknownKey]: true } },
          { ...fixture, mediaDevices: { ...fixture.mediaDevices, [unknownKey]: true } },
          {
            ...fixture,
            media: { ...fixture.media, videoDecoders: [{ ...fixture.media.videoDecoders[0], [unknownKey]: true }] }
          },
          { ...fixture, speech: { voices: [{ ...fixture.speech.voices[0], [unknownKey]: true }] } },
          { ...fixture, graphics: { ...fixture.graphics, gpu: { ...fixture.graphics.gpu, [unknownKey]: true } } },
          { ...fixture, graphics: { ...fixture.graphics, webgpu: { ...fixture.graphics.webgpu, [unknownKey]: true } } },
          { ...fixture, linuxDesktop: { ...linuxDesktop, [unknownKey]: true } },
          { ...fixture, linuxDesktop: { ...linuxDesktop, frame: { ...linuxDesktop.frame, [unknownKey]: true } } },
          {
            ...fixture,
            linuxDesktop: { ...linuxDesktop, selection: { ...linuxDesktop.selection, [unknownKey]: true } }
          }
        ]
        for (const value of variants) assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(value))))
      })
  )
})
