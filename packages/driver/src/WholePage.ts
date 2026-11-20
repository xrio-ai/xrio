// SPDX-License-Identifier: AGPL-3.0-only
import type { ScreenshotCut as Cut } from "./Page.ts"
import type { Size } from "./Png.ts"

/** A device pixel ratio for each side, as a clip is cut by. */
export interface Ratios {
  readonly width: number
  readonly height: number
}

/** The same device pixel ratio for both sides. */
export const both = (ratio: number): Ratios => ({ width: ratio, height: ratio })

/**
 * The clip, in CSS pixels, of a whole page whose document is `content`,
 * cut from its top left at `cut` by the device pixel ratio of each side.
 */
export const clip = (content: Size, cut: Cut, ratios: Ratios) => ({
  x: 0,
  y: 0,
  width: Math.min(content.width, cut.maxWidth / ratios.width),
  height: Math.min(content.height, cut.maxHeight / ratios.height),
  scale: 1
})

/** Whether a side an image was cut on keeps the cut: it is the cut's, or a pixel short. */
const keeps = (side: number, max: number) => side === max || side === max - 1

/**
 * The device pixel ratios to clip a whole page at once more, when its image
 * missed the cut, or undefined when it kept it. An image keeps the cut on a
 * side it was cut on when that side is the cut's or a pixel short; on a side
 * it was not cut on, when it is within the cut. The side is cut on when the
 * clip was shorter than the document, or when the image came out past the
 * cut anyway, as it does when the ratio read was low.
 *
 * The browser rounds each side of the image to a whole pixel, so a side the
 * image was cut on, plus half a pixel, over that side of the clip, bounds the
 * ratio it was drawn at from above, to within a pixel of that side: each
 * side is cut again by its own bound, which draws it within the cut and at
 * most a pixel short of it. A side not cut on keeps `ratios`, the ratio its
 * clip was cut by, at which it fit whole.
 */
export const ratiosToCutAgain = (
  content: Size,
  cut: Cut,
  cssClip: Size,
  image: Size,
  ratios: Ratios
): Ratios | undefined => {
  const cutWidth = cssClip.width < content.width || image.width > cut.maxWidth
  const cutHeight = cssClip.height < content.height || image.height > cut.maxHeight
  if ((!cutWidth || keeps(image.width, cut.maxWidth)) && (!cutHeight || keeps(image.height, cut.maxHeight))) {
    return undefined
  }
  return {
    width: cutWidth ? (image.width + 0.5) / cssClip.width : ratios.width,
    height: cutHeight ? (image.height + 0.5) / cssClip.height : ratios.height
  }
}
