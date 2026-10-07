// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"

/** Where a page's window is, and how large it and the page are. */
interface Geometry {
  readonly screenX: number
  readonly screenY: number
  readonly outerWidth: number
  readonly outerHeight: number
  readonly innerWidth: number
  readonly innerHeight: number
}

/** The size of a page's visual viewport. */
interface Viewport {
  readonly width: number
  readonly height: number
}

/**
 * A window measured in Google Chrome 154 on a Windows 11 laptop, with what
 * its page read. Chrome lays its window out in device pixels, so the sizes a
 * page reads depend on the display scale by rounding, and no constant holds
 * at every scale: these are the values a browser must reproduce.
 */
export interface MeasuredWindow {
  readonly id: string
  readonly display: Persona["display"]
  readonly window: Persona["window"]
  readonly geometry: Geometry
  /** The visual viewport of a page that does not scroll, where measured. */
  readonly viewport?: Viewport
  /**
   * The visual viewport of a page that scrolls, where measured, or at 100%,
   * where device and CSS pixels are the same and the 15-pixel scrollbar comes
   * off whole.
   */
  readonly scrolledViewport?: Viewport
  /** The geometry in fullscreen, where measured. */
  readonly fullscreen?: Geometry
}

// The laptop's 2560x1600 panel at each display scale, with HDR on and a
// 48-pixel taskbar at the bottom.
const panel = (devicePixelRatio: number, width: number, height: number): Persona["display"] => ({
  width,
  height,
  availableWidth: width,
  availableHeight: height - 48,
  colorDepth: 30,
  pixelDepth: 30,
  devicePixelRatio,
  availableLeft: 0,
  availableTop: 0,
  colorGamut: "p3",
  highDynamicRange: true
})
const at100 = panel(1, 2560, 1600)
const at125 = panel(1.25, 2048, 1280)
const at150 = panel(1.5, 1707, 1067)

const maximized = { state: "maximized", bookmarksBar: false } as const
const maximizedWithBar = { state: "maximized", bookmarksBar: true } as const

/** Every window measured, at 100%, 125% and 150%, maximized and restored, with and without the bookmarks bar. */
export const measuredWindows: ReadonlyArray<MeasuredWindow> = [
  {
    id: "measured-100-maximized",
    display: at100,
    window: maximized,
    geometry: { screenX: 3, screenY: 3, outerWidth: 2554, outerHeight: 1546, innerWidth: 2560, innerHeight: 1465 },
    viewport: { width: 2560, height: 1465 },
    scrolledViewport: { width: 2545, height: 1465 }
  },
  {
    id: "measured-100-maximized-bookmarks",
    display: at100,
    window: maximizedWithBar,
    geometry: { screenX: 3, screenY: 3, outerWidth: 2554, outerHeight: 1546, innerWidth: 2560, innerHeight: 1431 },
    viewport: { width: 2560, height: 1431 },
    scrolledViewport: { width: 2545, height: 1431 }
  },
  {
    id: "measured-100-normal",
    display: at100,
    window: { state: "normal", bookmarksBar: false, screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003 },
    geometry: { screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003, innerWidth: 1038, innerHeight: 908 },
    viewport: { width: 1038, height: 908 },
    scrolledViewport: { width: 1023, height: 908 },
    fullscreen: { screenX: 0, screenY: 0, outerWidth: 2560, outerHeight: 1600, innerWidth: 2560, innerHeight: 1600 }
  },
  {
    id: "measured-100-normal-bookmarks",
    display: at100,
    window: { state: "normal", bookmarksBar: true, screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003 },
    geometry: { screenX: 798, screenY: 24, outerWidth: 1054, outerHeight: 1003, innerWidth: 1038, innerHeight: 874 },
    viewport: { width: 1038, height: 874 },
    scrolledViewport: { width: 1023, height: 874 }
  },
  {
    id: "measured-125-maximized",
    display: at125,
    window: maximized,
    geometry: { screenX: 2, screenY: 2, outerWidth: 2046, outerHeight: 1230, innerWidth: 2048, innerHeight: 1146 },
    viewport: { width: 2048, height: 1145.5999755859375 }
  },
  {
    id: "measured-125-maximized-bookmarks",
    display: at125,
    window: maximizedWithBar,
    geometry: { screenX: 2, screenY: 2, outerWidth: 2046, outerHeight: 1230, innerWidth: 2048, innerHeight: 1111 },
    viewport: { width: 2048, height: 1111.199951171875 }
  },
  {
    id: "measured-125-normal",
    display: at125,
    window: { state: "normal", bookmarksBar: false, screenX: 638, screenY: 19, outerWidth: 844, outerHeight: 803 },
    geometry: { screenX: 638, screenY: 19, outerWidth: 844, outerHeight: 803, innerWidth: 830, innerHeight: 710 },
    scrolledViewport: { width: 814.4000244140625, height: 709.5999755859375 },
    fullscreen: { screenX: 0, screenY: 0, outerWidth: 2048, outerHeight: 1280, innerWidth: 2048, innerHeight: 1280 }
  },
  {
    id: "measured-125-normal-bookmarks",
    display: at125,
    window: { state: "normal", bookmarksBar: true, screenX: 638, screenY: 19, outerWidth: 1055, outerHeight: 1004 },
    geometry: { screenX: 638, screenY: 19, outerWidth: 1055, outerHeight: 1004, innerWidth: 1040, innerHeight: 875 },
    viewport: { width: 1040, height: 875.20001220703125 }
  },
  {
    id: "measured-150-maximized",
    display: at150,
    window: maximized,
    geometry: { screenX: 0, screenY: 0, outerWidth: 1707, outerHeight: 1019, innerWidth: 1707, innerHeight: 932 },
    viewport: { width: 1707.3333740234375, height: 932 },
    fullscreen: { screenX: 7, screenY: 7, outerWidth: 1693, outerHeight: 1053, innerWidth: 1707, innerHeight: 1067 }
  },
  {
    id: "measured-150-maximized-bookmarks",
    display: at150,
    window: maximizedWithBar,
    geometry: { screenX: 0, screenY: 0, outerWidth: 1707, outerHeight: 1019, innerWidth: 1707, innerHeight: 898 },
    viewport: { width: 1707.3333740234375, height: 898 }
  },
  {
    id: "measured-150-normal",
    display: at150,
    window: { state: "normal", bookmarksBar: false, screenX: 532, screenY: 16, outerWidth: 1054, outerHeight: 1004 },
    geometry: { screenX: 532, screenY: 16, outerWidth: 1054, outerHeight: 1004, innerWidth: 1040, innerHeight: 909 },
    viewport: { width: 1040, height: 909.33331298828125 }
  },
  {
    id: "measured-150-normal-bookmarks",
    display: at150,
    window: { state: "normal", bookmarksBar: true, screenX: 532, screenY: 15, outerWidth: 1054, outerHeight: 1004 },
    geometry: { screenX: 532, screenY: 15, outerWidth: 1054, outerHeight: 1004, innerWidth: 1040, innerHeight: 875 },
    viewport: { width: 1040, height: 875.33331298828125 }
  }
]
