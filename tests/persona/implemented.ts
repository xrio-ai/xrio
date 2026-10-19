// SPDX-License-Identifier: AGPL-3.0-only

/** A Session surface or admission capability with its own acceptance tests. */
export type Surface =
  | "sessionContext"
  | "hardware"
  | "operatingSystem"
  | "operatingSystemAdmission"
  | "display"
  | "displayHighDynamicRange"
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
  | "linuxIdentity"
  | "linuxHardware"
  | "linuxWindow"
  | "linuxKeyboard"
  | "linuxFonts"
  | "linuxSystemColors"
  | "linuxGraphics"
  | "linuxAudio"
  | "linuxSpeech"
  | "linuxMedia"

/**
 * The surfaces Xrio Browser applies. A surface's acceptance tests run only
 * once it is listed here: the pull request that implements a surface in the
 * browser adds it, and its tests must then pass. HDR display and non-default
 * text size have separate cases so ordinary display and window acceptance
 * does not claim either capability. Window acceptance assumes display delivery.
 * WebGPU's adapter is a surface of its own, so the rest of graphics
 * acceptance does not wait for it. Adapter acceptance assumes graphics
 * delivery. `operatingSystemAdmission` gates refusal cases, including parity
 * fixtures, and is listed only once unsupported systems refuse before allocation.
 * A Linux Persona's surfaces have cases of their own, `linux*`, with values
 * measured in Chrome on Linux desktops: each is listed by the pull request
 * that delivers it for Linux. The harness's launches ask the browser to
 * admit Linux Personas, which it otherwise refuses until they are all
 * delivered (`Sessions.ts`'s `launch`).
 */
export const implemented: ReadonlySet<Surface> = new Set<Surface>([
  "sessionContext",
  "timezone",
  "languages",
  "hardware",
  "operatingSystem",
  "operatingSystemAdmission",
  "display",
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
  "linuxIdentity",
  "linuxHardware",
  "linuxAudio",
  "linuxSpeech",
  "linuxMedia",
  "linuxGraphics",
  "linuxFonts",
  "linuxWindow",
  "linuxKeyboard",
  "linuxSystemColors"
])
