// SPDX-License-Identifier: AGPL-3.0-only

/** A part of what a Session presents, with its own acceptance tests. */
export type Surface =
  | "sessionContext"
  | "hardware"
  | "operatingSystem"
  | "display"
  | "input"
  | "window"
  | "preferences"
  | "fonts"
  | "graphics"
  | "audio"
  | "speech"
  | "mediaDevices"
  | "media"
  | "battery"
  | "timezone"
  | "languages"

/**
 * The surfaces Xrio Browser applies. A surface's acceptance tests run only
 * once it is listed here: the pull request that implements a surface in the
 * browser adds it, and its tests must then pass.
 */
export const implemented: ReadonlySet<Surface> = new Set<Surface>([
  "sessionContext",
  "timezone",
  "languages",
  "hardware",
  "operatingSystem"
])
