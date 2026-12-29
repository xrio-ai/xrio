// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A Session surface or admission capability with its own acceptance tests,
 * or Sessions that a surface's cases take once it is implemented.
 */
export type Surface =
  | "sessionContext"
  | "browserVersion"
  | "hardware"
  | "operatingSystem"
  | "operatingSystemAdmission"
  | "display"
  | "displayHighDynamicRange"
  | "screenIdentity"
  | "textScale"
  | "input"
  | "window"
  | "preferences"
  | "fonts"
  | "systemColors"
  | "graphics"
  | "graphicsWebGpu"
  | "audio"
  | "speech"
  | "mediaDevices"
  | "media"
  | "battery"
  | "timezone"
  | "languages"
  | "fieldTrials"
  | "lineEndings"
  | "webAuthn"
  | "keyboard"
  | "linuxIdentity"
  | "linuxHardware"
  | "linuxWindow"
  | "linuxMaximizedWindow"
  | "linuxKeyboard"
  | "linuxFonts"
  | "linuxFontSets"
  | "linuxSystemColors"
  | "linuxGraphics"
  | "linuxAudio"
  | "linuxSpeech"
  | "linuxMedia"
  | "windowsMathLog"
  | "windowsMathLog2"
  | "windowsMathExp"
  | "windowsMathPow"
  | "windowsMathHypot"
  | "windowsMathSin"
  | "windowsMathCos"
  | "windowsMathTan"
  | "windowsMathAsin"
  | "windowsMathAcos"
  | "windowsMathAtan"
  | "windowsMathAtan2"
  | "windowsMathLog2f"
  | "windowsMathExp2f"
  | "windowsMathPowf"
  | "windowsMathHypotf"
  | "windowsMathSinf"
  | "windowsMathCosf"
  | "windowsMathTanf"
  | "windowsMathAcosf"
  | "windowsMathAtan2f"
  | "windowsMathCss"
  | "windowsMathTransforms"
  | "windowsMathSvgPaths"
  | "windowsMathScriptPow"
  | "windowsMathWebAudio"
  | "windowsMathResampling"

/**
 * The surfaces Xrio Browser applies. A surface's acceptance tests run only
 * once it is listed here: the pull request that implements a surface in the
 * browser adds it, and its tests must then pass. HDR display and non-default
 * text size have separate cases so ordinary display and window acceptance
 * does not claim either capability. `screenIdentity` is a Persona's screen
 * label and whether it is built in, in a headless launch and in one with
 * windows, where the browser creates Persona-backed Sessions once it
 * presents the label and the flag; its Sessions include Linux Personas, so
 * its cases also wait for `linuxIdentity` and `linuxFontSets`. Window
 * acceptance assumes display delivery.
 * WebGPU's adapter is a surface of its own, so the rest of graphics
 * acceptance does not wait for it. Adapter acceptance assumes graphics
 * delivery. `operatingSystemAdmission` gates refusal cases, including parity
 * fixtures, and is listed only once unsupported systems refuse before allocation.
 * A Linux Persona's surfaces have cases of their own, `linux*`, with values
 * measured in Chrome on Linux desktops: each is listed by the pull request
 * that delivers it for Linux. `linuxFontSets` adds four desktops with Ubuntu
 * 24.04's, Linux Mint 22.3's and Debian 13's font sets to every Linux case;
 * other distributions' sets come with gates of their own. `linuxMaximizedWindow`
 * adds the laptop and those four desktops with their windows maximized.
 * `browserVersion` is the full Chrome version a Session gives: its Persona's
 * `browserVersion`, which may be any version of the build's own major, minor
 * and build numbers, as Chrome's stable channels release one build under
 * another patch number on one system than on another.
 * A Windows Session's math functions give Windows' results by two kinds of
 * surface (`WindowsMath.test.ts`): `windowsMath<Function>`, one per C library
 * function, listed once the browser has Windows' own port of it, and
 * `windowsMath<Area>`, one per area of browser code that reaches those
 * functions (`Css`, `Transforms`, `SvgPaths`, `ScriptPow` for `Math.pow` and
 * `**`, `WebAudio` and `Resampling`), listed once that area's calls go to the
 * Session's library. A row of that test runs once its area's surface, each
 * of its functions' and any other area's it passes through are listed: the
 * pull request that routes an
 * area lists it with the functions already ported, and a port that lands
 * after an area's routing lists its function.
 */
export const implemented: ReadonlySet<Surface> = new Set<Surface>([
  "sessionContext",
  "timezone",
  "languages",
  "hardware",
  "operatingSystem",
  "operatingSystemAdmission",
  "display",
  "screenIdentity",
  "fieldTrials",
  "battery",
  "window",
  "mediaDevices",
  "speech",
  "input",
  "preferences",
  "media",
  "graphics",
  "graphicsWebGpu",
  "audio",
  "fonts",
  "systemColors",
  "lineEndings",
  "webAuthn",
  "keyboard",
  "linuxIdentity",
  "linuxHardware",
  "linuxAudio",
  "linuxSpeech",
  "linuxMedia",
  "linuxGraphics",
  "linuxFonts",
  "linuxWindow",
  "linuxMaximizedWindow",
  "linuxKeyboard",
  "linuxSystemColors",
  "linuxFontSets",
  "windowsMathCss",
  "windowsMathLog",
  "windowsMathLog2",
  "windowsMathExp",
  "windowsMathPow",
  "windowsMathHypot",
  "windowsMathTan",
  "windowsMathAsin",
  "windowsMathAcos",
  "windowsMathAtan",
  "windowsMathAtan2",
  "windowsMathTransforms",
  "windowsMathSin",
  "windowsMathCos",
  "windowsMathSinf",
  "windowsMathCosf",
  "windowsMathTanf",
  "windowsMathAtan2f",
  "windowsMathHypotf",
  "windowsMathSvgPaths",
  "windowsMathScriptPow",
  "windowsMathWebAudio",
  "windowsMathResampling",
  "windowsMathLog2f",
  "windowsMathExp2f",
  "windowsMathPowf",
  "windowsMathAcosf",
  "browserVersion"
])
