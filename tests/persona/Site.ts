// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { systemColorKeywords, windowsGraphics } from "./Measured.ts"
import { readMath } from "./WindowsMath.ts"

const DetailedScreen = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  availableWidth: Schema.Finite,
  availableHeight: Schema.Finite,
  availableLeft: Schema.Finite,
  availableTop: Schema.Finite,
  colorDepth: Schema.Finite,
  pixelDepth: Schema.Finite,
  devicePixelRatio: Schema.Finite,
  left: Schema.Finite,
  top: Schema.Finite,
  label: Schema.String,
  internal: Schema.Boolean,
  primary: Schema.Boolean
})
/** What the permissioned screen list, current screen and extended-screen status report. */
export const ScreenDetailsReport = Schema.Struct({
  extended: Schema.Boolean,
  screens: Schema.Array(DetailedScreen),
  current: DetailedScreen
})

/** What one WebGL context reports. */
const WebGlReport = Schema.Struct({
  /** GL errors before probing, after supported queries, and after drawing. */
  errors: Schema.Struct({ creation: Schema.Int, queries: Schema.Int, drawing: Schema.Int }),
  unmaskedVendor: Schema.String,
  unmaskedRenderer: Schema.String,
  parameters: Schema.Record(Schema.String, Schema.Unknown),
  extensions: Schema.Array(Schema.String),
  /** Each shader and precision's range and precision. */
  precision: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
  /** Each probed renderbuffer format's sample counts, in WebGL 2. */
  sampleCounts: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
  /** The probed extensions `getExtension` gives, in the probe's order. */
  enabledExtensions: Schema.Array(Schema.String),
  /** Extension limits and compressed formats once those are enabled, null where invalid. */
  extensionParameters: Schema.Record(Schema.String, Schema.Unknown),
  /** What `WEBGL_debug_shaders` gives for `vertexShaderSource`, once its program is linked and drawn with. */
  translatedVertexShader: Schema.NullOr(Schema.String)
})

/** What WebGPU reports, without a device. */
const WebGpuAdapterReport = Schema.NullOr(Schema.Struct({
  info: Schema.Record(Schema.String, Schema.Unknown),
  features: Schema.Array(Schema.String),
  limits: Schema.Record(Schema.String, Schema.Number)
}))
const WebGpuReport = Schema.Struct({
  preferredCanvasFormat: Schema.String,
  wgslLanguageFeatures: Schema.Array(Schema.String),
  /** The adapter for each power preference a page can ask for. */
  adapters: Schema.Struct({
    default: WebGpuAdapterReport,
    lowPower: WebGpuAdapterReport,
    highPerformance: WebGpuAdapterReport
  })
})

/**
 * The keyboard layout map, as key code and character pairs in code order;
 * null where its permissions policy refuses the window, as in a cross-site
 * frame.
 */
const KeyboardLayout = Schema.NullOr(Schema.Array(Schema.Tuple([Schema.String, Schema.String])))

/** What one scope reads about its browser. */
const ScopeReport = Schema.Struct({
  hardwareConcurrency: Schema.Number,
  deviceMemory: Schema.NullOr(Schema.Number),
  cpuPerformance: Schema.NullOr(Schema.Number),
  platform: Schema.String,
  userAgent: Schema.String,
  appVersion: Schema.String,
  userAgentData: Schema.NullOr(Schema.Struct({
    platform: Schema.String,
    mobile: Schema.Boolean,
    platformVersion: Schema.String,
    architecture: Schema.String,
    bitness: Schema.String,
    wow64: Schema.Boolean
  })),
  /**
   * The versions the scope's `navigator.userAgentData` gives: its brands, of
   * the major version, and its full version, apart from the values above so
   * that their cases keep comparing them whole.
   */
  versions: Schema.NullOr(Schema.Struct({
    brands: Schema.Array(Schema.Struct({ brand: Schema.String, version: Schema.String })),
    uaFullVersion: Schema.String,
    fullVersionList: Schema.Array(Schema.Struct({ brand: Schema.String, version: Schema.String }))
  })),
  language: Schema.String,
  languages: Schema.Array(Schema.String),
  timeZone: Schema.String,
  locale: Schema.String,
  /**
   * The text a `Blob` and a `File` of `"a\nb\r\nc\rd"` hold with native line
   * endings, and a `Blob` of it with the default, transparent ones: Chrome on
   * Windows turns each line break into CRLF, Chrome on other systems into LF,
   * and transparent endings keep the text as it was given.
   */
  lineEndings: Schema.Struct({
    nativeBlob: Schema.String,
    nativeFile: Schema.String,
    transparentBlob: Schema.String
  }),
  fonts: Schema.Struct({
    /** The families of `measuredFamilies` that change the width of text set in them. */
    measured: Schema.Array(Schema.String),
    /** The families of `loadedFamilies` that `local()` loads. */
    loaded: Schema.Array(Schema.String),
    /** The width of a test string in each generic family and each measured family alone. */
    widths: Schema.Record(Schema.String, Schema.Number),
    /**
     * An emoji drawn in a canvas in sans-serif: its width, to the hundredth
     * of a pixel, and how many of its pixels are colored, which only a color
     * emoji font gives.
     */
    emoji: Schema.Struct({ width: Schema.Number, colored: Schema.Int })
  }),
  graphics: Schema.Struct({
    webgl: Schema.NullOr(WebGlReport),
    webgl2: Schema.NullOr(WebGlReport),
    /** Null where the scope has no `navigator.gpu`. */
    webgpu: Schema.NullOr(WebGpuReport)
  }),
  /** Only windows have a screen and pointer input; workers read null. */
  view: Schema.NullOr(Schema.Struct({
    width: Schema.Number,
    height: Schema.Number,
    availWidth: Schema.Number,
    availHeight: Schema.Number,
    colorDepth: Schema.Number,
    pixelDepth: Schema.Number,
    devicePixelRatio: Schema.Number,
    maxTouchPoints: Schema.Number,
    pointer: Schema.NullOr(Schema.String),
    hover: Schema.Boolean,
    availLeft: Schema.Number,
    availTop: Schema.Number,
    colorGamuts: Schema.Array(Schema.String),
    highDynamicRange: Schema.Boolean,
    screenX: Schema.Number,
    screenY: Schema.Number,
    outerWidth: Schema.Number,
    outerHeight: Schema.Number,
    innerWidth: Schema.Number,
    innerHeight: Schema.Number,
    colorScheme: Schema.String,
    reducedMotion: Schema.Boolean,
    reducedTransparency: Schema.Boolean,
    accentColor: Schema.String,
    deviceSizeMatches: Schema.Boolean,
    resolutionMatches: Schema.Boolean,
    colorBits: Schema.NullOr(Schema.Number),
    /** Whether the window's origin may run unload handlers, by its permissions policy. */
    unload: Schema.Boolean,
    /** The encoding the window decoded its page's bytes in. */
    characterSet: Schema.String,
    keyboardLayout: KeyboardLayout,
    /** V8's heap limit, as `performance.memory` reports it. */
    jsHeapSizeLimit: Schema.NullOr(Schema.Number),
    /** The battery, with Infinity as the string "Infinity". */
    battery: Schema.Struct({
      charging: Schema.Boolean,
      chargingTime: Schema.Union([Schema.Number, Schema.Literal("Infinity")]),
      dischargingTime: Schema.Union([Schema.Number, Schema.Literal("Infinity")]),
      level: Schema.Number
    }),
    /** The fonts that elements, rather than a canvas, set text in. */
    fonts: Schema.Struct({
      measured: Schema.Array(Schema.String),
      /** As the canvas's widths, and the width of Japanese-tagged text in sans-serif. */
      widths: Schema.Record(Schema.String, Schema.Number),
      /**
       * The width of a short text in each of several scripts, in the default
       * font, to the hundredth of a pixel: the fallback font that draws it.
       */
      scripts: Schema.Record(Schema.String, Schema.Number)
    })
  }))
})

/** What one window's audio contexts, offline rendering and speech report. */
const SoundScopeReport = Schema.Struct({
  /** An audio context for each latency hint: running in the page, which has a gesture, and suspended in the frame. */
  contexts: Schema.Record(
    Schema.String,
    Schema.Struct({
      state: Schema.String,
      sampleRate: Schema.Number,
      baseLatency: Schema.Number,
      outputLatency: Schema.Number,
      maxChannelCount: Schema.Number
    })
  ),
  offline: Schema.Struct({
    compressorSum: Schema.Number,
    compressorHash: Schema.String,
    analyserSamplesHash: Schema.String,
    analyserFrequenciesHash: Schema.String
  }),
  voices: Schema.Struct({
    /** What the document's first `getVoices()` returned. */
    initialCount: Schema.Number,
    /** How many `voiceschanged` events fired, and how many voices the last one brought. */
    changes: Schema.Number,
    countAtLastChange: Schema.Number,
    list: Schema.Array(Schema.Struct({
      name: Schema.String,
      lang: Schema.String,
      localService: Schema.Boolean,
      default: Schema.Boolean,
      voiceURI: Schema.String
    }))
  })
})

/** What the sound page and its cross-site frame report. */
export const SoundReport = Schema.Struct({ page: SoundScopeReport, frame: SoundScopeReport })

/** What one scope reports about media: the window scopes also list devices and answer `canPlayType`. */
const MediaScopeReport = Schema.Struct({
  devices: Schema.NullOr(Schema.Array(Schema.Struct({
    kind: Schema.String,
    deviceId: Schema.String,
    groupId: Schema.String,
    label: Schema.String
  }))),
  /** The error name `getUserMedia` rejects with, for audio and for video; only the page asks. */
  userMediaErrors: Schema.NullOr(Schema.Struct({ audio: Schema.String, video: Schema.String })),
  canPlayType: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  isTypeSupported: Schema.Record(Schema.String, Schema.Boolean),
  /** `decodingInfo` for each codec and size; a worker answers from decode history, a window from the GPU. */
  decodingInfo: Schema.Record(
    Schema.String,
    Schema.Struct({ supported: Schema.Boolean, smooth: Schema.Boolean, powerEfficient: Schema.Boolean })
  ),
  hardwareDecoding: Schema.Record(Schema.String, Schema.Boolean),
  hardwareEncoding: Schema.Record(Schema.String, Schema.Boolean)
})

/** What the media page, its cross-site frame and a dedicated worker report. */
export const MediaReport = Schema.Struct({ page: MediaScopeReport, frame: MediaScopeReport, worker: MediaScopeReport })

/** Each keyword as a canvas fill style, or null where the canvas refuses it. */
const FillStyles = Schema.Record(Schema.String, Schema.NullOr(Schema.String))

/** The colors one color scheme gives a window: each keyword's, a canvas's and those of controls. */
const SchemeColors = Schema.Struct({
  keywords: Schema.Record(Schema.String, Schema.String),
  canvas: FillStyles,
  /** A select's background, a range input's color and a button's background, from Chrome's style sheets. */
  controls: Schema.Struct({ select: Schema.String, range: Schema.String, button: Schema.String })
})

/** What one scope reads of the system colors: only windows have elements and canvas elements. */
const SystemColorsScopeReport = Schema.Struct({
  schemes: Schema.NullOr(Schema.Struct({ light: SchemeColors, dark: SchemeColors, "light dark": SchemeColors })),
  offscreenCanvas: FillStyles
})

/** What the system colors page, its cross-site frame and a dedicated worker read. */
export const SystemColorsReport = Schema.Struct({
  page: SystemColorsScopeReport,
  frame: SystemColorsScopeReport,
  worker: SystemColorsScopeReport
})

/**
 * What one window reads of WebAuthn's client capabilities: every key
 * `PublicKeyCredential.getClientCapabilities()` answers, and whether a
 * user-verifying platform authenticator and conditional mediation are
 * available.
 */
const WebAuthnScopeReport = Schema.Struct({
  capabilities: Schema.Record(Schema.String, Schema.Boolean),
  userVerifyingPlatformAuthenticatorAvailable: Schema.Boolean,
  conditionalMediationAvailable: Schema.Boolean
})

/** What the WebAuthn page and its cross-site frame read; workers have no `PublicKeyCredential`. */
export const WebAuthnReport = Schema.Struct({ page: WebAuthnScopeReport, frame: WebAuthnScopeReport })

/** What the keyboard page and its cross-site frame read of the keyboard layout map. */
export const KeyboardReport = Schema.Struct({ page: KeyboardLayout, frame: KeyboardLayout })

/**
 * The media types, decoder codecs and sizes, and encoder codecs and modes the
 * media probe asks about: those of the Windows capture, so its answers compare.
 */
const mediaTypes = [
  "video/mp4; codecs=\"avc1.42E01E\"",
  "video/mp4; codecs=\"avc1.4D401F\"",
  "video/mp4; codecs=\"avc1.640028\"",
  "video/mp4; codecs=\"avc1.640033\"",
  "video/mp4; codecs=\"hvc1.1.6.L93.B0\"",
  "video/mp4; codecs=\"hev1.1.6.L93.B0\"",
  "video/mp4; codecs=\"hvc1.2.4.L153.B0\"",
  "video/mp4; codecs=\"av01.0.08M.08\"",
  "video/mp4; codecs=\"av01.0.13M.10\"",
  "video/mp4; codecs=\"vp09.00.51.08\"",
  "video/webm; codecs=\"vp8\"",
  "video/webm; codecs=\"vp9\"",
  "video/webm; codecs=\"vp09.02.51.10\"",
  "video/webm; codecs=\"av01.0.08M.08\"",
  "video/ogg; codecs=\"theora\"",
  "video/mp4; codecs=\"dvh1.05.06\"",
  "video/x-matroska; codecs=\"avc1.42E01E\"",
  "application/vnd.apple.mpegurl",
  "audio/mp4; codecs=\"mp4a.40.2\"",
  "audio/mp4; codecs=\"mp4a.40.5\"",
  "audio/mp4; codecs=\"mp4a.40.29\"",
  "audio/mp4; codecs=\"mp4a.40.42\"",
  "audio/mp4; codecs=\"ac-3\"",
  "audio/mp4; codecs=\"ec-3\"",
  "audio/mp4; codecs=\"opus\"",
  "audio/mp4; codecs=\"flac\"",
  "audio/webm; codecs=\"opus\"",
  "audio/webm; codecs=\"vorbis\"",
  "audio/ogg; codecs=\"opus\"",
  "audio/ogg; codecs=\"vorbis\"",
  "audio/ogg; codecs=\"flac\"",
  "audio/mpeg",
  "audio/flac",
  "audio/wav; codecs=\"1\"",
  "audio/aac",
  "audio/x-m4a"
] as const
export const decodeCodecs = {
  "h264-baseline": "avc1.42E033",
  "h264-main": "avc1.4D4033",
  "h264-high": "avc1.640033",
  "vp9-profile0": "vp09.00.51.08",
  "vp9-profile2": "vp09.02.51.10",
  "av1-main": "av01.0.13M.08",
  "av1-main-10": "av01.0.13M.10",
  "av1-high": "av01.1.13M.08",
  "av1-professional": "av01.2.13M.10",
  "hevc-main": "hvc1.1.6.L153.B0",
  "hevc-main10": "hvc1.2.4.L153.B0",
  "hevc-rext": "hvc1.4.10.L153.B0",
  "hevc-main-still": "hvc1.3.E.L93.B0"
} as const
/**
 * The capture's sizes, then sizes at and beyond the limits: each vendor's
 * hardware minimum and one pixel below it (64 for Intel and AMD, 96 for
 * Qualcomm, and 128 and 144 for NVIDIA's VP9 and AV1, and HEVC), the
 * 4096x4096 and 16384x16384 maxima and just past the first, and portrait
 * flips of 4096x2304 and 8192x4352.
 */
export const decodeSizes = [
  [1920, 1080],
  [1920, 1088],
  [2560, 1440],
  [3840, 2160],
  [4096, 2304],
  [7680, 4320],
  [8192, 8192],
  [2160, 3840],
  [4320, 7680],
  [64, 64],
  [63, 63],
  [96, 96],
  [95, 95],
  [128, 128],
  [127, 127],
  [144, 144],
  [143, 143],
  [4096, 4096],
  [4097, 4096],
  [16384, 16384],
  [2304, 4096],
  [4352, 8192]
] as const
export const decodingInfoSizes = [[1920, 1080], [3840, 2160], [7680, 4320], [8192, 8192]] as const
export const encodeCodecs = {
  "h264-baseline": "avc1.42E033",
  "h264-main": "avc1.4D4033",
  "h264-high": "avc1.640033",
  vp8: "vp8",
  vp9: "vp09.00.51.08",
  av1: "av01.0.13M.08",
  hevc: "hvc1.1.6.L153.B0"
} as const
export const encodeModes = [
  [1280, 720, 30],
  [1920, 1080, 30],
  [1920, 1080, 60],
  [1920, 1080, 120],
  [3840, 2160, 30],
  [3840, 2160, 60],
  [7680, 4320, 30]
] as const

/** What every scope of one page reads: the page, a cross-site frame and three kinds of worker. */
export const Report = Schema.Struct({
  page: ScopeReport,
  frame: ScopeReport,
  worker: ScopeReport,
  sharedWorker: ScopeReport,
  serviceWorker: ScopeReport
})
export type Report = typeof Report.Type

/** The scopes a report covers, in the order a test reads them. */
export const scopes = ["page", "frame", "worker", "sharedWorker", "serviceWorker"] as const

/** The window scopes, the only ones with a screen and pointer input. */
export const windowScopes = ["page", "frame"] as const

/** A local site whose page reports what each of its scopes reads. */
export interface Site {
  /** The probe page, on 127.0.0.1. Its frame is on localhost, another site. */
  readonly url: string
  /** The raw request headers of each request, by host, path and query. */
  readonly headers: ReadonlyMap<string, ReadonlyArray<string>>
}

/** Reads a named header from Node's alternating raw header names and values. */
export const headerValue = (rawHeaders: ReadonlyArray<string> | undefined, name: string): string | undefined => {
  for (let index = 0; index < (rawHeaders?.length ?? 0); index += 2) {
    if (rawHeaders?.[index]?.toLowerCase() === name) return rawHeaders[index + 1]
  }
  return undefined
}

/**
 * Families of Linux desktops' font sets, which Windows does not install: the
 * default fonts of the common distributions and desktops, and fonts their
 * users often add.
 */
const linuxFamilies = [
  "DejaVu Serif",
  "DejaVu Sans Mono",
  "Liberation Serif",
  "Liberation Mono",
  "Ubuntu",
  "Ubuntu Mono",
  "Ubuntu Sans",
  "Ubuntu Sans Mono",
  "Ubuntu Condensed",
  "Cantarell",
  "Noto Serif",
  "Noto Sans Mono",
  "Noto Mono",
  "Noto Color Emoji",
  "Noto Emoji",
  "Noto Sans CJK SC",
  "Noto Sans CJK JP",
  "Noto Serif CJK SC",
  "Noto Sans Arabic",
  "Noto Sans Hebrew",
  "Noto Sans Devanagari",
  "Noto Sans Thai",
  "Noto Sans Symbols",
  "Noto Sans Symbols2",
  "Noto Sans Math",
  "FreeSans",
  "FreeSerif",
  "FreeMono",
  "Droid Sans",
  "Droid Sans Fallback",
  "Droid Sans Mono",
  "Roboto",
  "Roboto Mono",
  "Open Sans",
  "Lato",
  "Source Code Pro",
  "Source Sans Pro",
  "Hack",
  "Fira Sans",
  "Fira Mono",
  "Fira Code",
  "Inter",
  "Adwaita Sans",
  "Adwaita Mono",
  "Nimbus Sans",
  "Nimbus Sans L",
  "Nimbus Roman",
  "Nimbus Mono PS",
  "URW Bookman",
  "URW Gothic",
  "C059",
  "P052",
  "Z003",
  "D050000L",
  "Bitstream Vera Sans",
  "Bitstream Vera Serif",
  "Bitstream Vera Sans Mono",
  "Lohit Devanagari",
  "Waree",
  "Garuda",
  "Loma",
  "Purisa",
  "KacstOne",
  "Mukti Narrow",
  "Padauk",
  "Khmer OS",
  "Twemoji",
  "Symbola",
  "Emoji One",
  "OpenSymbol"
] as const

/**
 * Families a page finds by measuring text set in them: Windows' own, a few
 * from its Japanese and Korean packs, a few that Office installs, fonts of
 * Linux and macOS hosts, and Linux desktops' families. "Segoe UI Light" and
 * "Arial Bold" are faces, not families: Chrome on Windows retries a name
 * without a weight suffix such as " light", but not " bold".
 */
export const measuredFamilies = [
  "Arial",
  "Arial Black",
  "Times New Roman",
  "Comic Sans MS",
  "Impact",
  "Segoe UI",
  "Segoe UI Light",
  "Arial Bold",
  "Calibri",
  "Cambria Math",
  "Consolas",
  "Bahnschrift",
  "Ink Free",
  "Yu Gothic",
  "Cascadia Code",
  "Meiryo",
  "MS Mincho",
  "Batang",
  "Gulim",
  "Century Gothic",
  "Book Antiqua",
  "Bookman Old Style",
  "DejaVu Sans",
  "Liberation Sans",
  "Noto Sans",
  "Helvetica Neue",
  "Menlo",
  ...linuxFamilies
] as const

/**
 * Fonts a page finds by loading them with `local()`, which matches a face's
 * PostScript or full name: fonts whose regular face is named after their
 * family, two icon fonts, which have no letters to measure, two faces named
 * otherwise, one font of each other Windows language pack, many of which
 * have no Latin letters to measure, fonts of Linux and macOS hosts, and
 * Linux desktops' families.
 */
export const loadedFamilies = [
  "Arial",
  "ArialMT",
  "Arial Bold",
  "Times New Roman",
  "Segoe UI",
  "Calibri",
  "Consolas",
  "HoloLens MDL2 Assets",
  "Segoe Fluent Icons",
  "Meiryo",
  "MS Mincho",
  "Batang",
  "Gulim",
  "Century Gothic",
  "Book Antiqua",
  "Bookman Old Style",
  "Traditional Arabic",
  "Vrinda",
  "Euphemia",
  "Plantagenet Cherokee",
  "SimHei",
  "DFKai-SB",
  "Mangal",
  "Nyala",
  "Shruti",
  "Raavi",
  "David",
  "Tunga",
  "DaunPenh",
  "DokChampa",
  "Kartika",
  "Kalinga",
  "Verdana Pro",
  "Iskoola Pota",
  "Estrangelo Edessa",
  "Latha",
  "Gautami",
  "Leelawadee",
  "DejaVu Sans",
  "Liberation Sans",
  "Helvetica Neue",
  "Menlo",
  ...linuxFamilies
] as const

/** The WebGL parameters a page reads, in WebGL 1 where they exist and in WebGL 2. */
const webGlParameters = [
  "VENDOR",
  "RENDERER",
  "VERSION",
  "SHADING_LANGUAGE_VERSION",
  "MAX_TEXTURE_SIZE",
  "MAX_CUBE_MAP_TEXTURE_SIZE",
  "MAX_RENDERBUFFER_SIZE",
  "MAX_VIEWPORT_DIMS",
  "MAX_VERTEX_ATTRIBS",
  "MAX_VERTEX_UNIFORM_VECTORS",
  "MAX_FRAGMENT_UNIFORM_VECTORS",
  "MAX_VARYING_VECTORS",
  "MAX_TEXTURE_IMAGE_UNITS",
  "MAX_VERTEX_TEXTURE_IMAGE_UNITS",
  "MAX_COMBINED_TEXTURE_IMAGE_UNITS",
  "ALIASED_LINE_WIDTH_RANGE",
  "ALIASED_POINT_SIZE_RANGE",
  "SUBPIXEL_BITS",
  "RED_BITS",
  "GREEN_BITS",
  "BLUE_BITS",
  "ALPHA_BITS",
  "DEPTH_BITS",
  "STENCIL_BITS",
  "SAMPLES",
  "SAMPLE_BUFFERS",
  "MAX_3D_TEXTURE_SIZE",
  "MAX_ARRAY_TEXTURE_LAYERS",
  "MAX_COLOR_ATTACHMENTS",
  "MAX_DRAW_BUFFERS",
  "MAX_ELEMENT_INDEX",
  "MAX_ELEMENTS_INDICES",
  "MAX_ELEMENTS_VERTICES",
  "MAX_FRAGMENT_INPUT_COMPONENTS",
  "MAX_VERTEX_OUTPUT_COMPONENTS",
  "MAX_VERTEX_UNIFORM_COMPONENTS",
  "MAX_FRAGMENT_UNIFORM_COMPONENTS",
  "MAX_VARYING_COMPONENTS",
  "MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS",
  "MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS",
  "MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS",
  "MAX_VERTEX_UNIFORM_BLOCKS",
  "MAX_FRAGMENT_UNIFORM_BLOCKS",
  "MAX_COMBINED_UNIFORM_BLOCKS",
  "MAX_UNIFORM_BUFFER_BINDINGS",
  "MAX_UNIFORM_BLOCK_SIZE",
  "UNIFORM_BUFFER_OFFSET_ALIGNMENT",
  "MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS",
  "MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS",
  "MAX_SAMPLES",
  "MAX_PROGRAM_TEXEL_OFFSET",
  "MIN_PROGRAM_TEXEL_OFFSET",
  "MAX_TEXTURE_LOD_BIAS",
  "MAX_SERVER_WAIT_TIMEOUT",
  "MAX_CLIENT_WAIT_TIMEOUT_WEBGL"
] as const

/**
 * Renderbuffer formats whose sample counts WebGL 2 reports: an 8-bit and a
 * float color format, a depth and stencil format, which multisample, and an
 * integer format, which does not.
 */
/**
 * Extensions a page may ask for: those Chrome offers on Windows, and those
 * it offers elsewhere, mostly compressed texture formats.
 */
const probedExtensions = [
  ...new Set([
    ...windowsGraphics.webgl.extensions,
    ...windowsGraphics.webgl2.extensions,
    "WEBGL_compressed_texture_astc",
    "WEBGL_compressed_texture_etc",
    "WEBGL_compressed_texture_etc1",
    "WEBGL_compressed_texture_pvrtc",
    "WEBKIT_WEBGL_compressed_texture_pvrtc",
    "WEBGL_render_shared_exponent",
    "WEBGL_shader_pixel_local_storage"
  ])
]

/** Extension limits and the compressed formats, read once the extensions are enabled. */
const extensionParameters = {
  MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
  MAX_DRAW_BUFFERS_WEBGL: 0x8824,
  MAX_COLOR_ATTACHMENTS_WEBGL: 0x8cdf,
  MAX_CLIP_DISTANCES_EXT: 0x0d32,
  MAX_CULL_DISTANCES_EXT: 0x82f9,
  MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT: 0x82fa,
  MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL: 0x88fc,
  COMPRESSED_TEXTURE_FORMATS: 0x86a3
} as const

/** A small program, whose vertex shader's translation shows the browser's graphics backend. */
const vertexShaderSource = "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}"
const fragmentShaderSource =
  "precision highp float;void main(){gl_FragColor=vec4(gl_FragCoord.x/32.,gl_FragCoord.y/32.,0.375,1.);}"

const sampledFormats = { RGBA8: 0x8058, RGBA16F: 0x881a, DEPTH24_STENCIL8: 0x88f0, R8UI: 0x8232 } as const

/** The CSS generic families. */
const genericFamilies = [
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "math",
  "emoji",
  "fangsong",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded"
] as const

/**
 * Short texts a page sets in the default font to find its fallback fonts:
 * nine scripts, mathematical symbols, other symbols, and a private-use
 * character no font has.
 */
const scriptSamples = {
  han: "中文字体",
  kana: "ひらがな",
  hangul: "한국어",
  arabic: "العربية",
  hebrew: "עברית",
  devanagari: "हिन्दी",
  thai: "ไทย",
  bengali: "বাংলা",
  tamil: "தமிழ்",
  math: "∑∫√∞",
  symbols: "☀☁☂☃",
  privateUse: "\u{10FFFD}\u{10FFFD}"
} as const

export class ProbeSiteError extends Schema.TaggedError<ProbeSiteError>()("ProbeSiteError", {
  message: Schema.String
}) {}

/**
 * Reads the keyboard layout map, or null where its permissions policy refuses
 * the window, as in a cross-site frame. Any other failure fails the reading.
 */
const readKeyboardLayout = `async function readKeyboardLayout() {
  try {
    const map = await navigator.keyboard.getLayoutMap()
    return [...map.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") return null
    throw error
  }
}`

/**
 * Runs in every scope. Screen, window and pointer input exist only in
 * windows. The accent color is read from CSS AccentColor, as #rrggbb. A
 * family is found by measurement when text set in it, before a generic
 * family, is wider or narrower than in the generic alone, for any of three.
 * Widths that depend on how text is rounded are kept to the hundredth of a
 * pixel.
 * Declares `readScope` and the functions it calls, `readFonts`,
 * `readElementFonts`, `readWebGl`, `readWebGpu` and `accentColor`, which the
 * parity harness's probe calls too.
 */
export const readScope = `const measuredFamilies = ${JSON.stringify(measuredFamilies)}
const loadedFamilies = ${JSON.stringify(loadedFamilies)}
const genericFamilies = ${JSON.stringify(genericFamilies)}
const scriptSamples = ${JSON.stringify(scriptSamples)}
const fontSample = "mmmmmmmmmmlli WwQ@#0123456789"
// Each kind of line break: LF, CRLF and a lone CR.
const lineBreaks = "a\\nb\\r\\nc\\rd"
const hundredths = (value) => Math.round(value * 100) / 100
const quoted = (family) => "\\"" + family + "\\""
// What text set in each probed family finds, given a function that measures
// text in a CSS font-family list.
function measureFamilies(width) {
  const bases = ["monospace", "sans-serif", "serif"]
  return {
    measured: measuredFamilies.filter((family) => bases.some((base) => width(quoted(family) + ", " + base) !== width(base))),
    widths: Object.fromEntries([
      ...genericFamilies.map((family) => [family, width(family)]),
      ...measuredFamilies.map((family) => [family, width(quoted(family))])
    ])
  }
}
// An emoji drawn in sans-serif, its width and its colored pixels: those
// whose channels differ by more than a gray antialiased edge gives.
function readEmoji() {
  const context = new OffscreenCanvas(64, 64).getContext("2d", { willReadFrequently: true })
  context.font = "40px sans-serif"
  context.textBaseline = "top"
  context.fillStyle = "#000"
  context.fillText("\u{1F600}", 4, 8)
  const pixels = context.getImageData(0, 0, 64, 64).data
  let colored = 0
  for (let index = 0; index < pixels.length; index += 4) {
    const [red, green, blue] = [pixels[index], pixels[index + 1], pixels[index + 2]]
    if (pixels[index + 3] > 0 && Math.max(red, green, blue) - Math.min(red, green, blue) > 24) colored++
  }
  return { width: hundredths(context.measureText("\u{1F600}").width), colored }
}
async function readFonts() {
  const context = new OffscreenCanvas(1, 1).getContext("2d")
  const loads = await Promise.all(loadedFamilies.map((family) =>
    new FontFace("probe", "local(" + quoted(family) + ")").load().then(() => true, () => false)
  ))
  return {
    ...measureFamilies((family) => {
      context.font = "48px " + family
      return context.measureText(fontSample).width
    }),
    loaded: loadedFamilies.filter((_, index) => loads[index]),
    emoji: readEmoji()
  }
}
function readElementFonts() {
  const element = document.createElement("span")
  element.textContent = fontSample
  element.style.cssText = "position: absolute; white-space: nowrap; font-size: 48px"
  document.documentElement.append(element)
  const width = (family, lang = "") => {
    element.lang = lang
    element.style.fontFamily = family
    return element.getBoundingClientRect().width
  }
  const fonts = measureFamilies(width)
  fonts.widths["ja sans-serif"] = width("sans-serif", "ja")
  element.lang = ""
  element.style.fontFamily = ""
  element.style.fontSize = "32px"
  fonts.scripts = Object.fromEntries(Object.entries(scriptSamples).map(([script, text]) => {
    element.textContent = text
    return [script, hundredths(element.getBoundingClientRect().width)]
  }))
  element.remove()
  return fonts
}
${readKeyboardLayout}
const webGlParameters = ${JSON.stringify(webGlParameters)}
const sampledFormats = ${JSON.stringify(sampledFormats)}
const probedExtensions = ${JSON.stringify(probedExtensions)}
const vertexShaderSource = ${JSON.stringify(vertexShaderSource)}
const fragmentShaderSource = ${JSON.stringify(fragmentShaderSource)}
const extensionParameters = ${JSON.stringify(extensionParameters)}
// What a WebGL context reports, on a canvas in a window or an OffscreenCanvas in a worker.
function readWebGl(api) {
  const canvas = typeof document === "undefined" ? new OffscreenCanvas(1, 1) : document.createElement("canvas")
  const gl = canvas.getContext(api)
  if (!gl) return null
  const errors = { creation: gl.getError() }
  const value = (result) => ArrayBuffer.isView(result) ? Array.from(result) : result
  const debug = gl.getExtension("WEBGL_debug_renderer_info")
  const debugShaders = gl.getExtension("WEBGL_debug_shaders")
  const precision = {}
  for (const shader of ["VERTEX_SHADER", "FRAGMENT_SHADER"]) {
    for (const kind of ["LOW_FLOAT", "MEDIUM_FLOAT", "HIGH_FLOAT", "LOW_INT", "MEDIUM_INT", "HIGH_INT"]) {
      const format = gl.getShaderPrecisionFormat(gl[shader], gl[kind])
      precision[shader + "/" + kind] = [format.rangeMin, format.rangeMax, format.precision]
    }
  }
  const report = {
    unmaskedVendor: gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
    unmaskedRenderer: gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
    parameters: Object.fromEntries(webGlParameters.filter((name) => typeof gl[name] === "number")
      .map((name) => [name, value(gl.getParameter(gl[name]))])),
    extensions: gl.getSupportedExtensions(),
    precision,
    sampleCounts: {},
    enabledExtensions: [],
    extensionParameters: {},
    translatedVertexShader: null
  }
  if (api === "webgl2") {
    gl.getExtension("EXT_color_buffer_float")
    for (const [name, format] of Object.entries(sampledFormats)) {
      report.sampleCounts[name] = Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES))
    }
  }
  report.enabledExtensions = probedExtensions.filter((name) => gl.getExtension(name) !== null)
  errors.queries = gl.getError()
  for (const [name, constant] of Object.entries(extensionParameters)) {
    const result = gl.getParameter(constant)
    report.extensionParameters[name] = gl.getError() === gl.NO_ERROR ? value(result) : null
  }
  // ANGLE completes a shader's translation when its program is linked, so
  // the program is linked and drawn with, as the extensions stand, before
  // the translation is read.
  const compile = (kind, source) => {
    const shader = gl.createShader(kind)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    return shader
  }
  const vertex = compile(gl.VERTEX_SHADER, vertexShaderSource)
  const program = gl.createProgram()
  gl.attachShader(program, vertex)
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentShaderSource))
  gl.linkProgram(program)
  gl.useProgram(program)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW)
  const attribute = gl.getAttribLocation(program, "p")
  gl.enableVertexAttribArray(attribute)
  gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 0, 0)
  gl.drawArrays(gl.TRIANGLES, 0, 6)
  report.translatedVertexShader = debugShaders?.getTranslatedShaderSource(vertex) ?? null
  errors.drawing = gl.getError()
  gl.getExtension("WEBGL_lose_context")?.loseContext()
  return { ...report, errors }
}
// What WebGPU reports without a device, or null without navigator.gpu.
async function readWebGpu() {
  if (!navigator.gpu) return null
  const describe = async (options) => {
    const adapter = await navigator.gpu.requestAdapter(options)
    if (!adapter) return null
    const limits = {}
    for (const key in adapter.limits) limits[key] = adapter.limits[key]
    return {
      info: Object.fromEntries(["vendor", "architecture", "device", "description", "subgroupMinSize", "subgroupMaxSize", "isFallbackAdapter"]
        .map((key) => [key, adapter.info[key]])),
      features: [...adapter.features].sort(),
      limits
    }
  }
  return {
    preferredCanvasFormat: navigator.gpu.getPreferredCanvasFormat(),
    wgslLanguageFeatures: [...navigator.gpu.wgslLanguageFeatures].sort(),
    adapters: {
      default: await describe(),
      lowPower: await describe({ powerPreference: "low-power" }),
      highPerformance: await describe({ powerPreference: "high-performance" })
    }
  }
}
function accentColor() {
  const probe = document.createElement("span")
  probe.style.color = "AccentColor"
  document.documentElement.append(probe)
  const channels = getComputedStyle(probe).color.match(/\\d+/g) ?? []
  probe.remove()
  return "#" + channels.slice(0, 3).map((channel) => Number(channel).toString(16).padStart(2, "0")).join("")
}
async function readScope() {
  const data = navigator.userAgentData
  const highEntropy = data
    ? await data.getHighEntropyValues(["platformVersion", "architecture", "bitness", "wow64"])
    : null
  const fullVersion = data ? await data.getHighEntropyValues(["uaFullVersion", "fullVersionList"]) : null
  const battery = typeof window === "undefined" ? null : await navigator.getBattery()
  const finite = (value) => value === Infinity ? "Infinity" : value
  const view = typeof window === "undefined" ? null : {
    battery: {
      charging: battery.charging,
      chargingTime: finite(battery.chargingTime),
      dischargingTime: finite(battery.dischargingTime),
      level: battery.level
    },
    width: screen.width,
    height: screen.height,
    availWidth: screen.availWidth,
    availHeight: screen.availHeight,
    colorDepth: screen.colorDepth,
    pixelDepth: screen.pixelDepth,
    devicePixelRatio,
    maxTouchPoints: navigator.maxTouchPoints,
    pointer: ["none", "coarse", "fine"].find((value) => matchMedia("(pointer: " + value + ")").matches) ?? null,
    hover: matchMedia("(hover: hover)").matches,
    availLeft: screen.availLeft,
    availTop: screen.availTop,
    colorGamuts: ["srgb", "p3", "rec2020"].filter((value) => matchMedia("(color-gamut: " + value + ")").matches),
    highDynamicRange: matchMedia("(dynamic-range: high)").matches,
    screenX,
    screenY,
    outerWidth,
    outerHeight,
    innerWidth,
    innerHeight,
    colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    reducedTransparency: matchMedia("(prefers-reduced-transparency: reduce)").matches,
    accentColor: accentColor(),
    // Media queries must agree with the screen getters.
    deviceSizeMatches: matchMedia("(device-width: " + screen.width + "px) and (device-height: " + screen.height + "px)").matches,
    resolutionMatches: matchMedia("(resolution: " + devicePixelRatio + "dppx)").matches,
    colorBits: [8, 10, 12, 6, 5].find((bits) => matchMedia("(color: " + bits + ")").matches) ?? null,
    unload: document.featurePolicy.allowsFeature("unload"),
    characterSet: document.characterSet,
    keyboardLayout: await readKeyboardLayout(),
    jsHeapSizeLimit: performance.memory?.jsHeapSizeLimit ?? null,
    fonts: readElementFonts()
  }
  return {
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
    cpuPerformance: navigator.cpuPerformance ?? null,
    platform: navigator.platform,
    userAgent: navigator.userAgent,
    appVersion: navigator.appVersion,
    userAgentData: data ? {
      platform: data.platform,
      mobile: data.mobile,
      platformVersion: highEntropy.platformVersion,
      architecture: highEntropy.architecture,
      bitness: highEntropy.bitness,
      wow64: highEntropy.wow64
    } : null,
    versions: fullVersion ? {
      brands: data.brands.map(({ brand, version }) => ({ brand, version })),
      uaFullVersion: fullVersion.uaFullVersion,
      fullVersionList: fullVersion.fullVersionList.map(({ brand, version }) => ({ brand, version }))
    } : null,
    language: navigator.language,
    languages: [...navigator.languages],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.NumberFormat().resolvedOptions().locale,
    lineEndings: {
      nativeBlob: await new Blob([lineBreaks], { endings: "native" }).text(),
      nativeFile: await new File([lineBreaks], "lines.txt", { endings: "native" }).text(),
      transparentBlob: await new Blob([lineBreaks]).text()
    },
    fonts: await readFonts(),
    graphics: { webgl: readWebGl("webgl"), webgl2: readWebGl("webgl2"), webgpu: await readWebGpu() },
    view
  }
}`

// The page's window.report resolves to what every scope read.
const page = (port: number) =>
  `<!DOCTYPE html>
<title>probe</title>
<body>
<script>
${readScope}
window.report = (async () => {
  const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
  // Each Session's requests carry its page's query, so their headers are its own.
  const worker = new Worker("/worker.js" + location.search)
  const fromWorker = new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data) })
  const shared = new SharedWorker("/shared.js" + location.search)
  const fromSharedWorker = new Promise((resolve) => { shared.port.onmessage = (event) => resolve(event.data) })
  shared.port.start()
  const fromServiceWorker = new Promise((resolve) => {
    navigator.serviceWorker.onmessage = (event) => resolve(event.data)
  })
  await navigator.serviceWorker.register("/service.js" + location.search)
  const registration = await navigator.serviceWorker.ready
  registration.active.postMessage("read")
  const frame = document.createElement("iframe")
  // The full-version Client Hints, delegated to the cross-site frame, as the
  // page's Permissions-Policy allows, so that its own request carries them.
  frame.allow = "ch-ua-full-version; ch-ua-full-version-list"
  document.body.append(frame)
  // Resolve the owner's inherited color scheme before the child navigates.
  // Otherwise the frame can read Chrome's initial light frame default: it
  // waits for its window rectangle, not for its color scheme.
  void frame.offsetWidth
  frame.src = "http://localhost:${port}/frame" + location.search
  // A request from the document itself, which carries the Client Hints the
  // page asked for; Chrome does not send them for worker scripts.
  await fetch("/hints" + location.search)
  return {
    page: await readScope(),
    frame: await fromFrame,
    worker: await fromWorker,
    sharedWorker: await fromSharedWorker,
    serviceWorker: await fromServiceWorker
  }
})()
</script>`

/**
 * Reads a window's audio and speech. The offline graphs are FingerprintJS's
 * compressor and a sine wave through an analyser, written as the Windows
 * capture wrote them, so their hashes compare. Voices are read once they stop
 * changing for a second, or after `voiceWait` milliseconds, eight seconds
 * unless the caller asks for less. A running context's output latency is read
 * once Chrome reports it, or after 5 seconds. Declares `readSound` and `hash`,
 * a SHA-256 of bytes in hexadecimal.
 */
export const readSound = `async function hash(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (value) => value.toString(16).padStart(2, "0")).join("")
}
async function readSound(running, voiceWait = 8000) {
  const contexts = {}
  for (const latencyHint of ["interactive", "balanced", "playback"]) {
    const context = new AudioContext({ latencyHint })
    if (running) {
      await context.resume()
      // Chrome reports an output latency of 0 until the context has rendered
      // its first quantum of audio, which a busy machine delays: wait for it,
      // for at most 5 s, so a context that never reports one still reaches
      // the assertion as 0 rather than ending in the command's timeout.
      const deadline = performance.now() + 5000
      while (context.outputLatency === 0 && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    contexts[latencyHint] = {
      state: context.state,
      sampleRate: context.sampleRate,
      baseLatency: context.baseLatency,
      outputLatency: context.outputLatency,
      maxChannelCount: context.destination.maxChannelCount
    }
    await context.close()
  }
  // A page may ask for its own sample rate, which the context keeps.
  for (const sampleRate of [44100, 96000]) {
    const context = new AudioContext({ sampleRate })
    contexts["rate " + sampleRate] = {
      state: context.state,
      sampleRate: context.sampleRate,
      baseLatency: context.baseLatency,
      outputLatency: context.outputLatency,
      maxChannelCount: context.destination.maxChannelCount
    }
    await context.close()
  }
  const compressorContext = new OfflineAudioContext(1, 5000, 44100)
  const oscillator = compressorContext.createOscillator()
  oscillator.type = "triangle"
  oscillator.frequency.value = 10000
  const compressor = compressorContext.createDynamicsCompressor()
  compressor.threshold.value = -50
  compressor.knee.value = 40
  compressor.ratio.value = 12
  compressor.attack.value = 0
  compressor.release.value = 0.25
  oscillator.connect(compressor)
  compressor.connect(compressorContext.destination)
  oscillator.start(0)
  const compressed = (await compressorContext.startRendering()).getChannelData(0)
  let compressorSum = 0
  for (let index = 4500; index < 5000; index++) compressorSum += Math.abs(compressed[index])
  const analyserContext = new OfflineAudioContext(1, 44100, 44100)
  const sine = analyserContext.createOscillator()
  sine.type = "sine"
  sine.frequency.value = 1000
  const analyser = analyserContext.createAnalyser()
  sine.connect(analyser)
  analyser.connect(analyserContext.destination)
  sine.start(0)
  const analysed = (await analyserContext.startRendering()).getChannelData(0)
  const frequencies = new Float32Array(analyser.frequencyBinCount)
  analyser.getFloatFrequencyData(frequencies)
  let changes = 0
  let countAtLastChange = 0
  speechSynthesis.addEventListener("voiceschanged", () => {
    changes++
    countAtLastChange = speechSynthesis.getVoices().length
  })
  const initialCount = speechSynthesis.getVoices().length
  let count = -1
  let stableSince = performance.now()
  const started = performance.now()
  while (performance.now() - started < voiceWait) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    const current = speechSynthesis.getVoices().length
    if (current !== count) {
      count = current
      stableSince = performance.now()
    } else if (count > 0 && performance.now() - stableSince >= 1000) {
      break
    }
  }
  return {
    contexts,
    offline: {
      compressorSum,
      compressorHash: await hash(new Uint8Array(compressed.buffer)),
      analyserSamplesHash: await hash(new Uint8Array(analysed.buffer)),
      analyserFrequenciesHash: await hash(new Uint8Array(frequencies.buffer))
    },
    voices: {
      initialCount,
      changes,
      countAtLastChange,
      list: speechSynthesis.getVoices().map((voice) => ({
        name: voice.name, lang: voice.lang, localService: voice.localService, default: voice.default, voiceURI: voice.voiceURI
      }))
    }
  }
}`

/**
 * Reads a scope's media answers. Device lists, getUserMedia, canPlayType and
 * decodingInfo exist or are asked only where the comments in the report say,
 * and each other API is read where the scope has it: Media Source and
 * WebCodecs in windows and dedicated workers, Media Capabilities in every
 * scope. Declares `readMedia`.
 */
export const readMedia = `const mediaTypes = ${JSON.stringify(mediaTypes)}
const decodeCodecs = ${JSON.stringify(decodeCodecs)}
const decodeSizes = ${JSON.stringify(decodeSizes)}
const decodingInfoSizes = ${JSON.stringify(decodingInfoSizes)}
const encodeCodecs = ${JSON.stringify(encodeCodecs)}
const encodeModes = ${JSON.stringify(encodeModes)}
async function readMedia(askUser) {
  const inWindow = typeof document !== "undefined"
  const errorName = (promise) => promise.then((stream) => { stream.getTracks().forEach((track) => track.stop()); return "none" }, (error) => error.name)
  const video = inWindow ? document.createElement("video") : null
  const report = {
    devices: inWindow
      ? (await navigator.mediaDevices.enumerateDevices()).map((device) => ({ kind: device.kind, deviceId: device.deviceId, groupId: device.groupId, label: device.label }))
      : null,
    userMediaErrors: inWindow && askUser
      ? { audio: await errorName(navigator.mediaDevices.getUserMedia({ audio: true })), video: await errorName(navigator.mediaDevices.getUserMedia({ video: true })) }
      : null,
    canPlayType: video ? Object.fromEntries(mediaTypes.map((type) => [type, video.canPlayType(type)])) : null,
    isTypeSupported: typeof MediaSource === "function"
      ? Object.fromEntries(mediaTypes.map((type) => [type, MediaSource.isTypeSupported(type)]))
      : {},
    decodingInfo: {},
    hardwareDecoding: {},
    hardwareEncoding: {}
  }
  if (navigator.mediaCapabilities) {
    for (const [name, codec] of Object.entries(decodeCodecs)) {
      for (const [width, height] of decodingInfoSizes) {
        const info = await navigator.mediaCapabilities.decodingInfo({
          type: "media-source",
          video: { contentType: 'video/mp4; codecs="' + codec + '"', width, height, bitrate: 20000000, framerate: 30 }
        })
        report.decodingInfo[name + " " + width + "x" + height] = { supported: info.supported, smooth: info.smooth, powerEfficient: info.powerEfficient }
      }
    }
  }
  for (const [name, codec] of typeof VideoDecoder === "function" ? Object.entries(decodeCodecs) : []) {
    for (const [width, height] of decodeSizes) {
      report.hardwareDecoding[name + " " + width + "x" + height] = (await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height, hardwareAcceleration: "prefer-hardware" })).supported
    }
  }
  for (const [name, codec] of typeof VideoEncoder === "function" ? Object.entries(encodeCodecs) : []) {
    for (const [width, height, framerate] of encodeModes) {
      report.hardwareEncoding[name + " " + width + "x" + height + "@" + framerate] = (await VideoEncoder.isConfigSupported({ codec, width, height, framerate, bitrate: 8000000, hardwareAcceleration: "prefer-hardware" })).supported
    }
  }
  return report
}`

/**
 * Reads the colors a scope resolves for each CSS system color keyword: in a
 * window, in a light, a dark and a "light dark" color scheme, which follows
 * the preference, as an element's color and a canvas's fill style, with the
 * colors Chrome's style sheets give a select, a range input and a button;
 * and as the fill style of an OffscreenCanvas, which a worker has too.
 * Declares `readSystemColors`.
 */
const readSystemColors = `const systemColorKeywords = ${JSON.stringify(systemColorKeywords)}
function readFillStyles(context) {
  const unset = "#010203"
  return Object.fromEntries(systemColorKeywords.map((keyword) => {
    context.fillStyle = unset
    context.fillStyle = keyword
    return [keyword, context.fillStyle === unset ? null : context.fillStyle]
  }))
}
function readSystemColors() {
  const offscreenCanvas = readFillStyles(new OffscreenCanvas(1, 1).getContext("2d"))
  if (typeof document === "undefined") return { schemes: null, offscreenCanvas }
  const schemes = {}
  for (const scheme of ["light", "dark", "light dark"]) {
    const holder = document.createElement("div")
    holder.style.colorScheme = scheme
    holder.innerHTML =
      '<span></span><canvas></canvas><select><option>One</option></select><input type="range"><button>Go</button>'
    document.body.append(holder)
    const [probe, canvas, select, range, button] = holder.children
    const context = canvas.getContext("2d")
    // A context takes its canvas's color scheme once the canvas's style is
    // computed.
    void getComputedStyle(canvas).color
    const keywords = {}
    for (const keyword of systemColorKeywords) {
      probe.style.color = keyword
      keywords[keyword] = getComputedStyle(probe).color
    }
    schemes[scheme] = {
      keywords,
      canvas: readFillStyles(context),
      controls: {
        select: getComputedStyle(select).backgroundColor,
        range: getComputedStyle(range).color,
        button: getComputedStyle(button).backgroundColor
      }
    }
    holder.remove()
  }
  return { schemes, offscreenCanvas }
}`

/**
 * Reads WebAuthn's client capabilities in a window, asking the three
 * questions at once, as a page does, so that an answer that waits holds back
 * none of the others.
 */
const readWebAuthn = `async function readWebAuthn() {
  const [capabilities, userVerifyingPlatformAuthenticatorAvailable, conditionalMediationAvailable] = await Promise.all([
    PublicKeyCredential.getClientCapabilities(),
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
    PublicKeyCredential.isConditionalMediationAvailable()
  ])
  return { capabilities, userVerifyingPlatformAuthenticatorAvailable, conditionalMediationAvailable }
}`

const files = (port: number): Readonly<Record<string, { readonly type: string; readonly body: string }>> => ({
  "/": { type: "text/html", body: page(port) },
  "/hints": { type: "text/plain", body: "" },
  // Where a Session goes after the probe page, so that a navigation, which
  // the browser sends rather than the page, carries the Client Hints too.
  "/next": { type: "text/plain", body: "" },
  // A page taller than its window, so a vertical scrollbar takes width from
  // the visual viewport, and a short page without one.
  "/scroll": {
    type: "text/html",
    body: `<!DOCTYPE html><body style="margin:0"><div style="height:5000px"></div><script>window.report = {
  innerWidth, innerHeight, viewportWidth: visualViewport.width, viewportHeight: visualViewport.height
}</script>`
  },
  "/plain": {
    type: "text/html",
    body: `<!DOCTYPE html><body style="margin:0"><script>window.report = {
  innerWidth, innerHeight, viewportWidth: visualViewport.width, viewportHeight: visualViewport.height
}</script>`
  },
  // A page that declares the text-scale meta tag, which changes the screen
  // and window sizes Chrome reports to it by the device's text scale.
  "/text-scale": {
    type: "text/html",
    body: `<!DOCTYPE html><meta name="text-scale" content="scale"><script>window.report = {
  width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
  screenX, screenY, outerWidth, outerHeight
}</script>`
  },
  // A page whose readMath(rows) reads math functions' results where a page
  // reads them exactly (WindowsMath.ts).
  "/math": {
    type: "text/html",
    body: `<!DOCTYPE html><style>
#stage { position: absolute; left: 0; top: 0; width: 10px; height: 10px; overflow: hidden; visibility: hidden }
#stage div { position: relative }
</style><body><div id="stage"></div><script>${readMath}</script>`
  },
  // A page whose window.readSoundAll(), run with a user gesture, reads its own
  // sound with running contexts and its cross-site frame's without.
  "/sound": {
    type: "text/html",
    body: `<!DOCTYPE html><body><script>${readSound}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const frame = document.createElement("iframe")
frame.src = "http://localhost:${port}/sound-frame" + location.search
document.body.append(frame)
window.readSoundAll = async () => ({ page: await readSound(true), frame: await fromFrame })
</script>`
  },
  // A page whose window.report resolves to its own, its cross-site frame's
  // and a dedicated worker's media answers.
  "/media": {
    type: "text/html",
    body: `<!DOCTYPE html><body><script>${readMedia}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const frame = document.createElement("iframe")
frame.src = "http://localhost:${port}/media-frame" + location.search
document.body.append(frame)
const worker = new Worker("/media-worker.js" + location.search)
const fromWorker = new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data) })
window.report = (async () => ({ page: await readMedia(true), frame: await fromFrame, worker: await fromWorker }))()
</script>`
  },
  "/media-frame": {
    type: "text/html",
    body:
      `<!DOCTYPE html><script>${readMedia}\nreadMedia(false).then((report) => parent.postMessage(report, "*"))</script>`
  },
  // A page whose window.report resolves to what it, its cross-site frame and
  // a dedicated worker read of the system colors.
  "/system-colors": {
    type: "text/html",
    body: `<!DOCTYPE html><body><script>${readSystemColors}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const frame = document.createElement("iframe")
document.body.append(frame)
// Resolve the frame's inherited color scheme before it navigates, as the
// probe page does, so that its script reads the Session's preference.
void frame.offsetWidth
frame.src = "http://localhost:${port}/system-colors-frame" + location.search
const worker = new Worker("/system-colors-worker.js" + location.search)
const fromWorker = new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data) })
window.report = (async () => ({ page: readSystemColors(), frame: await fromFrame, worker: await fromWorker }))()
</script>`
  },
  "/system-colors-frame": {
    type: "text/html",
    body: `<!DOCTYPE html><body><script>${readSystemColors}\nparent.postMessage(readSystemColors(), "*")</script>`
  },
  "/system-colors-worker.js": {
    type: "text/javascript",
    body: `${readSystemColors}\npostMessage(readSystemColors())`
  },
  // A page whose window.report resolves to what it and its cross-site frame
  // read of WebAuthn's client capabilities.
  "/webauthn": {
    type: "text/html",
    body: `<!DOCTYPE html><body><script>${readWebAuthn}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const frame = document.createElement("iframe")
frame.src = "http://localhost:${port}/webauthn-frame" + location.search
document.body.append(frame)
window.report = (async () => ({ page: await readWebAuthn(), frame: await fromFrame }))()
</script>`
  },
  "/webauthn-frame": {
    type: "text/html",
    body:
      `<!DOCTYPE html><script>${readWebAuthn}\nreadWebAuthn().then((report) => parent.postMessage(report, "*"))</script>`
  },
  // A page whose window.report resolves to what it and its cross-site frame
  // read of the keyboard layout map, and nothing else, so that many Sessions
  // can read it at once within an ASan run's memory.
  "/keyboard": {
    type: "text/html",
    body: `<!DOCTYPE html><body><script>${readKeyboardLayout}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const frame = document.createElement("iframe")
frame.src = "http://localhost:${port}/keyboard-frame" + location.search
document.body.append(frame)
window.report = (async () => ({ page: await readKeyboardLayout(), frame: await fromFrame }))()
</script>`
  },
  "/keyboard-frame": {
    type: "text/html",
    body: `<!DOCTYPE html><script>${readKeyboardLayout}
readKeyboardLayout().then((layout) => parent.postMessage(layout, "*"))</script>`
  },
  "/media-worker.js": {
    type: "text/javascript",
    body: `${readMedia}\nreadMedia(false).then((report) => postMessage(report))`
  },
  "/sound-frame": {
    type: "text/html",
    body:
      `<!DOCTYPE html><script>${readSound}\nreadSound(false).then((report) => parent.postMessage(report, "*"))</script>`
  },
  "/frame": {
    type: "text/html",
    // Chrome can deliver a cross-site frame's window rectangle after load.
    // Its width is positive once the whole rectangle arrives; coordinates can be zero.
    // Bound the wait so a missing rectangle still fails the window assertion.
    body: `<!DOCTYPE html><script>${readScope}
addEventListener("load", async () => {
  const deadline = performance.now() + 1000
  while (outerWidth === 0 && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  // A request from the frame's own document, which carries the Client Hints
  // the page delegates to it.
  await fetch("/hints" + location.search)
  parent.postMessage(await readScope(), "*")
})
</script>`
  },
  "/worker.js": { type: "text/javascript", body: `${readScope}\nreadScope().then((report) => postMessage(report))` },
  "/shared.js": {
    type: "text/javascript",
    body: `${readScope}\nonconnect = (event) => { readScope().then((report) => event.ports[0].postMessage(report)) }`
  },
  "/service.js": {
    type: "text/javascript",
    body: `${readScope}
addEventListener("message", (event) => {
  event.waitUntil(readScope().then((report) => event.source.postMessage(report)))
})`
  }
})

/**
 * The page asks for the Client Hints a page only gets by asking, so that its
 * later requests, its fetch of `/hints` and the navigation to `/next`, carry
 * them.
 */
const acceptClientHints = [
  "Sec-CH-UA-Platform-Version",
  "Sec-CH-UA-Arch",
  "Sec-CH-UA-Bitness",
  "Sec-CH-UA-WoW64",
  "Sec-CH-UA-Full-Version",
  "Sec-CH-UA-Full-Version-List",
  "Sec-CH-Prefers-Color-Scheme",
  "Sec-CH-Prefers-Reduced-Motion",
  "Sec-CH-Prefers-Reduced-Transparency",
  "Sec-CH-DPR",
  "Sec-CH-Viewport-Width",
  "Sec-CH-Viewport-Height"
].join(", ")

/** The Client Hints the probe page delegates to its cross-site frame. */
const delegatedClientHints = "ch-ua-full-version=*, ch-ua-full-version-list=*"

/**
 * Serves the probe site on a free loopback port while the scope is open. The
 * page and its frame are on two hosts, 127.0.0.1 and localhost, so the frame
 * is cross-site and runs in a renderer of its own.
 */
export const serve = Effect.fn("Site.serve")(function*() {
  const headers = new Map<string, ReadonlyArray<string>>()
  let port = 0
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/"
    headers.set(`${request.headers.host ?? ""}${path}`, request.rawHeaders)
    const pathname = new URL(path, "http://probe").pathname
    const file = files(port)[pathname]
    if (file === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      // The pages hold text beyond ASCII: the script samples and the emoji.
      // Chrome reads a page that names no charset in its default legacy
      // encoding, Windows-1252 in English, but the expected values were
      // measured on pages served as UTF-8.
      "content-type": `${file.type}; charset=utf-8`,
      "cache-control": "no-store",
      ...(pathname === "/" ? { "accept-ch": acceptClientHints, "permissions-policy": delegatedClientHints } : {})
    }).end(file.body)
  }
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, ProbeSiteError>((resume) => {
      const started = createServer(handle)
      started.once("error", (error) => resume(Effect.fail(new ProbeSiteError({ message: error.message }))))
      started.listen(0, "127.0.0.1", () => resume(Effect.succeed(started)))
    }),
    (started) =>
      Effect.callback<void>((resume) => {
        started.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* new ProbeSiteError({ message: "The probe site has no port" })
  }
  port = address.port
  const site: Site = { url: `http://127.0.0.1:${port}/`, headers }
  return site
})

/** What a page that declares the text-scale meta tag reads of its screen and window. */
export const TextScaledReport = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  availWidth: Schema.Number,
  availHeight: Schema.Number,
  screenX: Schema.Number,
  screenY: Schema.Number,
  outerWidth: Schema.Number,
  outerHeight: Schema.Number
})

/** What a page reads of its inner size and its visual viewport. */
export const ViewportReport = Schema.Struct({
  innerWidth: Schema.Number,
  innerHeight: Schema.Number,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number
})

/** What a page reads of its window and inner size, in and out of fullscreen. */
export const GeometryReport = Schema.Struct({
  screenX: Schema.Number,
  screenY: Schema.Number,
  outerWidth: Schema.Number,
  outerHeight: Schema.Number,
  innerWidth: Schema.Number,
  innerHeight: Schema.Number
})
