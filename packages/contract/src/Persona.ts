// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { propertyRelations } from "./PropertyRelations.ts"

/** A bounded library identifier, never a filename or a path. */
export const PersonaId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/))
export type PersonaId = typeof PersonaId.Type

/** The exact four-part browser version against which a Persona was measured. */
export const BrowserVersion = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,3}\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})$/)
)
export type BrowserVersion = typeof BrowserVersion.Type

const platformVersion = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})$/)
)
const architecture = Schema.Literals(["x86", "arm"])

/** Device OS inputs to native UA and Client Hints generation, without UA text. */
export const PersonaOperatingSystem = Schema.Union([
  Schema.Struct({
    name: Schema.Literal("windows"),
    platformVersion,
    architecture: Schema.Literal("x86"),
    bitness: Schema.Literal("64"),
    wow64: Schema.Boolean
  }),
  Schema.Struct({
    name: Schema.Literal("windows"),
    platformVersion,
    architecture: Schema.Literal("x86"),
    bitness: Schema.Literal("32"),
    wow64: Schema.Literal(false)
  }),
  Schema.Struct({
    name: Schema.Literal("windows"),
    platformVersion,
    architecture: Schema.Literal("arm"),
    bitness: Schema.Literal("64"),
    wow64: Schema.Literal(false)
  }),
  Schema.Struct({
    name: Schema.Literal("macos"),
    platformVersion,
    architecture,
    bitness: Schema.Literal("64"),
    wow64: Schema.Literal(false)
  }),
  Schema.Struct({
    name: Schema.Literal("linux"),
    platformVersion: Schema.Literal(""),
    architecture,
    bitness: Schema.Literal("64"),
    wow64: Schema.Literal(false)
  })
])
export type PersonaOperatingSystem = typeof PersonaOperatingSystem.Type

/**
 * Core hardware claims. Bounds protect the wire format; resource eligibility
 * must also prove that the execution host can implement each claim.
 */
export const PersonaHardware = Schema.Struct({
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })),
  // navigator.deviceMemory, in GiB: Chromium 154 desktop rounds and clamps it
  // to 2..32. An unavailable API is distinct from a zero or an omitted
  // measurement.
  deviceMemory: Schema.NullOr(Schema.Literals([2, 4, 8, 16, 32])),
  /** Absent means not measured; null means measured and unavailable. */
  cpuPerformance: Schema.optionalKey(Schema.NullOr(Schema.Literals([0, 1, 2, 3, 4])))
})
export type PersonaHardware = typeof PersonaHardware.Type

const pixels = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32768 }))
const offset = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 32767 }))
const position = Schema.Int.check(Schema.isBetween({ minimum: -32768, maximum: 32767 }))
const depth = Schema.Literals([24, 30, 32])

/**
 * The one screen a device has, in CSS pixels, with the backing device pixel
 * ratio. The work area is the screen without the taskbar, at its offset.
 */
export const PersonaDisplay = Schema.Struct({
  width: pixels,
  height: pixels,
  availableWidth: pixels,
  availableHeight: pixels,
  /** Where the work area starts: non-zero only for a taskbar on the left or at the top. */
  availableLeft: offset,
  availableTop: offset,
  colorDepth: depth,
  pixelDepth: depth,
  devicePixelRatio: Schema.Finite.check(Schema.isBetween({ minimum: 0.25, maximum: 8 })),
  /**
   * The Windows Text size setting, by which Chrome multiplies the display's
   * scale to make `devicePixelRatio`. A page that declares the `text-scale`
   * meta tag sees screen and window sizes multiplied by it. Absent means 1.
   */
  textScale: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 2.25 }))),
  /**
   * The display scale Windows was signed in at, which it keeps for the
   * system metrics older programs read until the user signs out again.
   * Chrome measures the frame it takes off a maximized window's outer bounds
   * with them, so a scale changed without signing out moves those bounds by
   * a few pixels. Absent means the display's own scale, `devicePixelRatio`
   * over `textScale`.
   */
  systemScale: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 5 }))),
  /** The widest color gamut the screen covers, as the `color-gamut` media query reports. */
  colorGamut: Schema.Literals(["srgb", "p3", "rec2020"]),
  /** Whether the screen shows high dynamic range, as the `dynamic-range` media query reports. */
  highDynamicRange: Schema.Boolean
}).check(
  propertyRelations([
    { left: "availableWidth", operator: "atMost", right: "width" },
    { left: "availableHeight", operator: "atMost", right: "height" },
    { left: "pixelDepth", operator: "equal", right: "colorDepth" }
  ]).annotate({ identifier: "xrio/PersonaDisplay/coherence" })
)
export type PersonaDisplay = typeof PersonaDisplay.Type

const maxTouchPoints = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 256 }))
/** Primary pointer capabilities; touch support does not determine the pointer. */
export const PersonaInput = Schema.Union([
  Schema.Struct({ maxTouchPoints, pointer: Schema.Literal("none"), hover: Schema.Literal(false) }),
  Schema.Struct({ maxTouchPoints, pointer: Schema.Literals(["coarse", "fine"]), hover: Schema.Boolean })
])
export type PersonaInput = typeof PersonaInput.Type

/**
 * The browser window, maximized or restored, and whether the bookmarks bar
 * takes height above the page.
 *
 * A restored window is placed in device pixels, as the operating system
 * places it: on Windows, the rectangle `GetWindowRect` reports, its invisible
 * resize borders included. A page reads its position and size in CSS pixels,
 * which Chrome rounds and encloses from these, and lays itself out from the
 * window's own device pixels: two windows one device pixel apart can read
 * alike to a page yet lay it out differently. Only device pixels therefore
 * make a restored window exact.
 */
export const PersonaWindow = Schema.Union([
  Schema.Struct({ state: Schema.Literal("maximized"), bookmarksBar: Schema.Boolean }).annotate({
    identifier: "PersonaWindowMaximized"
  }),
  Schema.Struct({
    state: Schema.Literal("normal"),
    bookmarksBar: Schema.Boolean,
    x: position,
    y: position,
    width: pixels,
    height: pixels
  }).annotate({ identifier: "PersonaWindowNormal" })
]).annotate({ identifier: "PersonaWindow" })
export type PersonaWindow = typeof PersonaWindow.Type

/**
 * Settings a device's user chooses, which pages read through media queries.
 * Not the accent color: Chrome gives pages its own, except in installed web
 * apps.
 */
export const PersonaPreferences = Schema.Struct({
  colorScheme: Schema.Literals(["light", "dark"]),
  reducedMotion: Schema.Boolean,
  reducedTransparency: Schema.Boolean
})
export type PersonaPreferences = typeof PersonaPreferences.Type

/**
 * The fonts a device has besides its operating system's own. Windows installs
 * a language's font pack with the language, except Pan-European, which only a
 * user adds.
 */
export const PersonaFonts = Schema.Struct({
  packs: Schema.Array(Schema.Literals([
    "arabic",
    "bangla",
    "canadianAboriginal",
    "cherokee",
    "chineseSimplified",
    "chineseTraditional",
    "devanagari",
    "ethiopic",
    "gujarati",
    "gurmukhi",
    "hebrew",
    "japanese",
    "kannada",
    "khmer",
    "korean",
    "lao",
    "malayalam",
    "odia",
    "panEuropean",
    "sinhala",
    "syriac",
    "tamil",
    "telugu",
    "thai"
  ])).check(Schema.isUnique(), Schema.isMaxLength(24)),
  /** Families other software installs, such as Office's, by the names CSS matches. */
  extraFamilies: Schema.Array(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9 ._&'+-]{0,62}[A-Za-z0-9.])?$/))
  ).check(Schema.isUnique(), Schema.isMaxLength(256))
})
export type PersonaFonts = typeof PersonaFonts.Type

const subgroupSize = Schema.Literals([0, 4, 8, 16, 32, 64, 128])

/**
 * The GPU Chrome renders with, and what differs between devices that share
 * it. Chrome derives every other WebGL and WebGPU value from these, the
 * operating system and its own version: on Windows, from Direct3D and its
 * tables of GPUs.
 */
export const PersonaGraphics = Schema.Struct({
  gpu: Schema.Struct({
    /** The PCI vendor: NVIDIA, AMD, Intel, or Qualcomm as Windows reports it. */
    vendorId: Schema.Literals([0x10de, 0x1002, 0x8086, 0x4d4f4351]),
    /** The PCI device id; Qualcomm's fill 32 bits. */
    deviceId: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffffffff })),
    /**
     * The adapter's description as the driver gives it, which WebGL's
     * renderer string shows. Chrome removes commas and keeps 127 bytes, so a
     * Persona holds neither.
     */
    description: Schema.String.check(Schema.isPattern(/^[!-+.-~-](?:[ -+.-~-]{0,125}[!-+.-~-])?$/))
  }),
  webgl: Schema.Struct({
    /** WebGL 2's `MAX_SAMPLES`; each format's sample counts follow from it. */
    maxSamples: Schema.Literals([4, 8, 16, 32])
  }),
  /** The WebGPU adapter's values that differ between GPUs, or null where there is no adapter. */
  webgpu: Schema.NullOr(
    Schema.Struct({
      /** 0 for an adapter without subgroups. */
      subgroupMinSize: subgroupSize,
      subgroupMaxSize: subgroupSize,
      optionalFeatures: Schema.Array(Schema.Literals([
        "timestamp-query",
        "shader-f16",
        "subgroups",
        "subgroup-size-control",
        "bgra8unorm-storage",
        "texture-formats-tier2"
      ])).check(Schema.isUnique(), Schema.isMaxLength(6))
    }).check(
      propertyRelations([{ left: "subgroupMinSize", operator: "atMost", right: "subgroupMaxSize" }]).annotate({
        identifier: "xrio/PersonaGraphicsWebgpu/coherence"
      })
    )
  )
})
export type PersonaGraphics = typeof PersonaGraphics.Type

const latencyMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))

/**
 * The default audio output device, as Windows opens it in shared mode. Chrome
 * derives `baseLatency` for each latency hint from the sample rate and the
 * engine period.
 */
export const PersonaAudio = Schema.Struct({
  sampleRate: Schema.Literals([44100, 48000, 88200, 96000, 176400, 192000]),
  /** 1 for mono, 2 for stereo, up to 8 for 7.1. */
  maxChannelCount: Schema.Literals([1, 2, 4, 6, 8]),
  /** The shared-mode engine period in frames: 10 ms on most devices. */
  periodFrames: Schema.Int.check(Schema.isBetween({ minimum: 32, maximum: 16384 })),
  /**
   * The output latency Chrome measures for a context with each latency hint,
   * in milliseconds; pages read it rounded to 8.
   */
  outputLatencyMs: Schema.Struct({ interactive: latencyMs, balanced: latencyMs, playback: latencyMs })
})
export type PersonaAudio = typeof PersonaAudio.Type

/** The voices the device itself speaks with; Google Chrome adds its own network voices after them. */
export const PersonaSpeech = Schema.Struct({
  /** In the order the operating system lists them; the first is the default. */
  voices: Schema.Array(
    Schema.Struct({
      /**
       * 1 to 128 characters: printable ASCII and Latin letters with
       * diacritics (U+00C0 to U+024F, without × and ÷), as in "Microsoft Jon -
       * Norwegian (Bokmål)", without a space at either end.
       */
      name: Schema.String.check(Schema.isPattern(/^[!-~À-ÖØ-öø-ɏ](?:[ -~À-ÖØ-öø-ɏ]{0,126}[!-~À-ÖØ-öø-ɏ])?$/)),
      lang: Schema.String.check(Schema.isPattern(/^[a-z]{2,3}(?:-[A-Z][a-z]{3})?-(?:[A-Z]{2}|[0-9]{3})$/))
    })
  ).check(Schema.isMaxLength(64))
})
export type PersonaSpeech = typeof PersonaSpeech.Type

/**
 * Which kinds of media device the device has. Before a page has permission,
 * Chrome lists at most one blank entry for each.
 */
export const PersonaMediaDevices = Schema.Struct({
  audioInput: Schema.Boolean,
  videoInput: Schema.Boolean,
  audioOutput: Schema.Boolean
})
export type PersonaMediaDevices = typeof PersonaMediaDevices.Type

/**
 * The GPU's hardware video decoders and encoders, as Chrome finds them on
 * Windows. Every other codec answer is Chrome's own for the platform.
 */
export const PersonaMedia = Schema.Struct({
  /**
   * Each decoder's largest size on Chrome's ladder of sizes, and whether its
   * portrait flip is supported too. Chrome always decodes H.264 up to
   * 1920x1088; HEVC Main also covers Main Still Picture.
   */
  videoDecoders: Schema.Array(Schema.Struct({
    profile: Schema.Literals([
      "h264",
      "vp9Profile0",
      "vp9Profile2",
      "av1Main",
      "av1High",
      "av1Professional",
      "hevcMain",
      "hevcMain10",
      "hevcRangeExtensions"
    ]),
    maxResolution: Schema.Literals([
      "1920x1080",
      "1920x1088",
      "2560x1440",
      "3840x2160",
      "4096x2160",
      "4096x2304",
      "4096x4096",
      "7680x4320",
      "8192x4352",
      "8192x8192",
      "16384x16384"
    ]),
    portrait: Schema.Boolean
  })).check(Schema.isMaxLength(9)),
  /**
   * Each hardware encoder's profile, largest frame and highest frame rate.
   * A profile may have several ranges, such as 1080p at 60 frames a second
   * and 4K at 30, each its own entry.
   */
  videoEncoders: Schema.Array(Schema.Struct({
    profile: Schema.Literals(["h264Baseline", "h264Main", "h264High", "vp8", "vp9Profile0", "av1Main", "hevcMain"]),
    maxWidth: pixels,
    maxHeight: pixels,
    maxFramerate: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 960 }))
  })).check(Schema.isMaxLength(32))
})
export type PersonaMedia = typeof PersonaMedia.Type

/**
 * The field-trial groups Chrome assigns per installation whose effects pages
 * can see. Chrome denies `unload` handlers by default on a listed set of
 * hosts for every installation, and on a share of other hosts that depends on
 * the installation: a host is in the share when the hash of it and
 * `unloadBucket` falls below `unloadRolloutPercent`. On Chrome 154, nine
 * installations in ten have 80 and the rest 100, and the bucket is uniform.
 */
export const PersonaFieldTrials = Schema.Struct({
  unloadBucket: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })),
  unloadRolloutPercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
})
export type PersonaFieldTrials = typeof PersonaFieldTrials.Type

/**
 * Version 1 of the authoritative Persona core. The battery and resource
 * eligibility are not implemented in this initial definition.
 * Decode through decodePersona to reject undeclared fields and version drift.
 * Timezone, language and Route configuration belong to the Session.
 */
export const Persona = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  id: PersonaId,
  browserVersion: BrowserVersion,
  operatingSystem: PersonaOperatingSystem,
  hardware: PersonaHardware,
  display: PersonaDisplay,
  input: PersonaInput,
  window: PersonaWindow,
  preferences: PersonaPreferences,
  fonts: PersonaFonts,
  graphics: PersonaGraphics,
  audio: PersonaAudio,
  speech: PersonaSpeech,
  mediaDevices: PersonaMediaDevices,
  media: PersonaMedia,
  fieldTrials: PersonaFieldTrials
})
export type Persona = typeof Persona.Type

/** A Persona's measured browser differs from the exact running browser. */
export class PersonaCompatibilityError extends Schema.TaggedError<PersonaCompatibilityError>()(
  "PersonaCompatibilityError",
  { personaId: PersonaId, measuredVersion: BrowserVersion, runningVersion: BrowserVersion }
) {}

/**
 * Decode an untrusted core and require the version supplied by the running
 * browser. Structural acceptance is not permission to select a library entry.
 */
export const decodePersona = Effect.fn("Persona.decode")(function*(input: unknown, runningBrowserVersion: string) {
  const runningVersion = yield* Schema.decodeEffect(BrowserVersion)(runningBrowserVersion)
  const persona = yield* Schema.decodeUnknownEffect(Persona, { onExcessProperty: "error" })(input)
  if (persona.browserVersion !== runningVersion) {
    return yield* new PersonaCompatibilityError({
      personaId: persona.id,
      measuredVersion: persona.browserVersion,
      runningVersion
    })
  }
  return persona
})
