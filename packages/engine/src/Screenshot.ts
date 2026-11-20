// SPDX-License-Identifier: AGPL-3.0-only
import {
  type FetchRequest,
  Internal,
  maxScreenshotSize,
  type Screenshot,
  type ScreenshotRequest,
  screenshotTimeMs
} from "@xrio/contract"
import { Page, Png } from "@xrio/driver"
import { type Duration, Effect } from "effect"

/**
 * How long, in milliseconds, `request` keeps of its `timeoutMs` for drawing
 * its Screenshot: `screenshotTimeMs` for its area, at most half of
 * `timeoutMs`, or none when it asks for no Screenshot.
 */
export const timeKept = (request: Pick<FetchRequest, "screenshot" | "timeoutMs">): number =>
  request.screenshot === undefined
    ? 0
    : Math.min(screenshotTimeMs[request.screenshot.area], request.timeoutMs / 2)

/**
 * Captures the page's Screenshot as `request` asks, as the contract returns
 * it: a PNG of its viewport, or of the whole page cut at
 * `maxScreenshotSize` of the image's pixels, within `timeout` for each
 * capture.
 */
export const capture = Effect.fn("Screenshot.capture")(
  function*(page: Page.Page, request: ScreenshotRequest, timeout: Duration.Input) {
    const data = yield* Page.screenshot(page, {
      format: "png",
      ...(request.area === "page"
        ? { wholePage: { maxWidth: maxScreenshotSize.width, maxHeight: maxScreenshotSize.height } }
        : {}),
      timeout
    })
    const size = Png.sizeOfBase64(data)
    if (size === undefined) return yield* new Internal({ message: "The browser's Screenshot is not a PNG" })
    const pastCut = size.width > maxScreenshotSize.width || size.height > maxScreenshotSize.height
    if (request.area === "page" && pastCut) {
      return yield* new Internal({ message: "The browser's Screenshot of the whole page is larger than its cut" })
    }
    const screenshot: Screenshot = { mediaType: "image/png", data, ...size }
    return screenshot
  }
)
