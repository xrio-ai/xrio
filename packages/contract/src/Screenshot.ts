// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { described } from "./Field.ts"

/**
 * The widest and the tallest, in the image's own pixels, that a Screenshot of
 * the whole page is: a page wider or taller is cut there, from its top left.
 * The browser draws the image uncompressed, 4 bytes a pixel, before it is
 * encoded, so the largest image takes 268 MB, and a page 1,920 pixels wide cut
 * at this height 126 MB, where one 40,000 pixels tall would take 307 MB. The
 * width is more than the widest viewport of the Personas Xrio ships, 2,560
 * pixels; a whole page in a Session that presents its machine's own, wider
 * screen is cut at this width.
 */
export const maxScreenshotSize = { width: 4_096, height: 16_384 } as const

/**
 * The time, in milliseconds, a request that asks for a Screenshot keeps of
 * its `timeoutMs` for drawing it, at most half of `timeoutMs`: every wait of
 * the page, the Retry Rules' wait on a block and the request's wait
 * condition alike, ends that much sooner, so that the page, a block
 * included, is drawn in time.
 *
 * A whole page cut at `maxScreenshotSize` whose pixels do not compress, a
 * canvas of random values, took 5.1 to 6.2 seconds to draw in Chrome for
 * Testing 156.0.8078.80 and a Chromium 156 build, on a Mac and on a Linux
 * server, headless and with windows alike, where a plain gradient took under
 * one, or 3.2 as the first image Chrome for Testing drew on Linux; at a
 * fractional device pixel ratio a whole page can be drawn twice, to meet the
 * cut. A page whose
 * waits run to their end, as a refused page's do under the default Retry
 * Rules, has the time kept and the tenth of `timeoutMs` kept for reading
 * left to be drawn in, and one that takes longer to draw then fails the
 * Fetch with `Timeout`, as one that does not compress can at a short
 * `timeoutMs`. A page read sooner leaves more of `timeoutMs` for drawing it.
 */
export const screenshotTimeMs = { viewport: 1_000, page: 12_000 } as const

/**
 * The longest one Screenshot may be, in characters of its base64
 * (`Screenshot.data`): 67,108,864, 64 Mi, a PNG of 48 MiB. A whole page
 * whose pixels do not compress passes it, as one cut at `maxScreenshotSize`
 * of random values does at 269,286,308 characters, and one 1,920 pixels wide
 * of them at about 126 million; a page of text, photographs and plain areas
 * compresses far below it. A Screenshot past it is not kept: the Fetch fails
 * with `InvalidRequest`, its message naming the bound, which the Retry Rules
 * do not try again, since another attempt draws the same page, and which is
 * not cached. A refused page's, which `Blocked` carries (`FetchRequest.blockedPage`), is
 * left out of `Blocked.page`, as one the browser failed to draw. A page that
 * goes on to another document while its image is drawn or checked, one it
 * comes back to included, has that image given up rather than refused: the
 * Fetch then draws the document that replaced it, or ends as it would
 * without the image, as with `Timeout` when its time runs out first.
 */
export const maxScreenshotLength = 67_108_864

/**
 * The longest all the Screenshots of one `FetchUrlsRequest` may be
 * together, in characters: 100,663,296, 96 Mi. One JavaScript string holds
 * 536,870,888 characters, and ten pages may take 33,554,432 each in Formats
 * (`maxFormatsLength`) and 10,000,000 in their scripts' values
 * (`maxScriptBytes`), which leaves 101,326,568 for their Screenshots and the
 * rest of each page, its `meta` and its final URL among them. That alone
 * does not keep the response one string, so once all have ended the pages
 * keep their Screenshots, the results' first, in the order of `urls`, then
 * the refused pages' (`Blocked.page`), in that order too, so that a refused
 * page's image never costs a result its own: a page keeps its Screenshot
 * when the Screenshots kept before it stay within this bound with it, and
 * some choice for the pages counted after it keeps the response, written as
 * JSON, within the 536,870,888 characters one string holds. So the response
 * fits whenever any choice of Screenshots does, and the earliest pages so
 * counted that can keep theirs do. A result that
 * loses its Screenshot fails with `InvalidRequest`, naming the bound its
 * Screenshot would pass, its Formats not given, with its Fetch's `meta`,
 * none for a result from the cache; a refused page stays refused without
 * it. It bounds the response: while its pages run, a request holds each
 * one's Screenshot as it is drawn, up to `maxScreenshotLength` each.
 */
export const maxScreenshotsLength = 100_663_296

/** How much of the page a Screenshot shows. */
export const ScreenshotArea = Schema.Literals(["viewport", "page"])
export type ScreenshotArea = typeof ScreenshotArea.Type

const areaByDefault: ScreenshotArea = "viewport"

/** What a request asks of its Screenshot. */
export const ScreenshotRequest = Schema.Struct({
  /**
   * `viewport`, the default, for the part of the Session's window that shows
   * the page, scroll bar included; or `page` for the whole page, as wide and
   * as tall as its document, cut to `maxScreenshotSize`. For a PDF the
   * browser shows, `page` is one screen of its viewer, as `viewport` is (see
   * `FetchRequest.screenshot`).
   *
   * A whole page can be large: the page decides its own size and what it
   * draws, so one image, cut at `maxScreenshotSize`, would be about 269 MB of
   * base64 when its pixels do not compress, as a canvas of random values
   * measured: the image is opaque, 3 bytes a pixel before base64. That takes
   * the cut's whole width, which a page wider than its viewport, or a high
   * device pixel ratio, reaches; a page 1,920 image pixels wide stops at
   * about 126 MB. Both are past `maxScreenshotLength`, whose comment says how
   * the Fetch of such a page ends: with `InvalidRequest`, a refused page's
   * with `Blocked` without its image, and one that goes on to another
   * document meanwhile otherwise; a page of text, photographs and plain
   * areas compresses far below it. Content the page loads only once it scrolls into view,
   * such as lazy images, is drawn as it stands when the image is taken.
   *
   * Where the page's scroll bar takes room, as on Linux, the browser draws
   * the whole page without it, laid out at the viewport's whole width: 15
   * CSS pixels wider for a common scroll bar. The image's height is then
   * taken to grow in the same proportion as the width the page is laid out
   * at, by 15 parts in the width it had, so that content whose height
   * follows that width, as a full-width block of a set aspect ratio does, is
   * never cut, and a page whose height does not grow has a strip below it:
   * under a hundredth of its height in a viewport 1,920 CSS pixels wide,
   * about 1.1% at 1,366. Content narrower than the viewport by a fixed
   * margin grows faster, so a page of it loses a share of its height at the
   * bottom that grows with the margin: about 0.3%, 51 pixels of a
   * 16,000-pixel page, beside a 300-pixel sidebar at 1,366 CSS pixels wide. A
   * page that lays itself out differently at the wider width, as one with a
   * style for widths that fall between the two does, can be taller still,
   * and its bottom is then cut off: one 3,000 pixels tall at 1,905 pixels
   * wide and 6,000 at 1,920 was drawn 3,024 tall, headless and with
   * windows alike. Where scroll bars overlay the page, as on macOS, the page
   * is drawn as it was laid out.
   *
   * Drawing the whole page fires events at it that its scripts can observe,
   * after the page is read. To draw it, the browser sets the page's viewport to
   * one pixel by one and back, so each draw fires at the page, apart from the
   * cases below, a `resize` event at its window and one at its
   * `visualViewport`, in which `innerWidth`, `innerHeight` and
   * `devicePixelRatio` read as before, and a `change` event on each media query
   * the page listens to whose result differs at one pixel by one, such as
   * `(max-width: 10px)` or `(orientation: portrait)`, its `matches` as before.
   * Where scroll bars take room, the page reads, from then until it next lays
   * itself out, the viewport's whole width, and where the page also scrolls
   * sideways its whole height, in `visualViewport` and in
   * `document.documentElement.clientWidth` and `clientHeight`, and
   * `ResizeObserver` reports each element whose size follows the viewport's at
   * that size. The `resize` events and the media query changes come headless
   * and with windows alike, in Xrio Browser as in Chrome, whose way of drawing
   * a whole page it is.
   *
   * Now and then a page that runs no frame loop is laid out at one pixel by one
   * for a frame, and then its events can read a size other than the one before.
   * As Xrio takes a whole page, in one run of 20 such pages headless on macOS,
   * in Chrome for Testing 156, each of these came on 2 pages, counted each by
   * itself: a `resize` and a `visualViewport` resize that read some size
   * changed, a `change` whose `matches` changed, on `(max-width: 10px)` among
   * other queries, a `ResizeObserver` entry for an element 1 pixel wide, and a
   * second `resize` at the window. Counted by a `resize` that read `innerWidth`
   * and `innerHeight` of 1, as Xrio takes a whole page, in Chrome for Testing
   * 156 and Xrio Browser on Chromium 156, the layout came in 6 of 600 captures
   * headless and 1 of 100 with a window on macOS, in Chrome; and on Linux, in
   * Xrio Browser none of 200 headless and 1 of 200 with windows, and in Chrome
   * 1 of 200 headless and none of 200 with windows. The image still showed the
   * page at its own size. Of 2,600 whole-page captures of a still page of four
   * colored bands, in those browsers and Modes, 451 laid the page out at one
   * pixel by one, and each image had the same size, and the same red, green and
   * blue at every pixel, as the same page's image from a capture that showed no
   * sign of that layout. Nine of the 451 were among the 1,500 captures as Xrio
   * takes them. The rest came from 1,100 captures that each took the whole page
   * in one DevTools call, without the viewport image Xrio takes first, a way
   * that lays such a page out at that size far more often. A page that changes
   * what it shows when it reads that size was not tried. Separately, in Chrome
   * for Testing 156 on Linux, one still page of 20 in each Mode got two
   * `visualViewport` resizes from one draw, one of them reading every size as
   * before. And in one run with a window on macOS, in Chrome for Testing 156, 2
   * of 20 still pages saw a `resize` that read some size changed, not 1 by 1,
   * and 2 of 20 a `change` on `(min-width: 1906px)`, which the 1,512-pixel
   * window matched neither before nor at 1 by 1. Two more runs of 20, one of
   * them in a window 1,920 pixels wide, saw no such `resize`, and no `change`
   * on a query the window matched neither before nor at 1 by 1; the cause was
   * not found. With windows, the page sometimes also gets `mouseover` and
   * `mousemove` events where the pointer rests, in up to 3 of 20 pages a run,
   * and in none without a capture.
   *
   * The browser sets the viewport to one pixel by one and back in two steps.
   * Where a frame or more of the page's run between them, as on a loaded
   * machine, a page that runs a frame loop gets the `resize` at its window,
   * the one at its `visualViewport` and each such `change` twice: first a
   * `resize` in which `innerWidth` and `innerHeight` read 1, each `change`'s
   * `matches` its result at that size; that size read in each of the page's
   * frames until the next step, a run with no other size in it; then a
   * `resize` in which they read as before, each `change`'s `matches` as
   * before, before the next frame's read.
   *
   * These events are a signal a site can read, and note the Session and its
   * exit for later. A window a person resizes can give a `resize` with
   * `innerWidth`, `innerHeight` and `devicePixelRatio` as before, at a
   * fractional device pixel ratio, but it fires `change` only on a query whose
   * result its new size changed, unless the window crosses the query's
   * threshold and back within one frame. A viewport Screenshot fires none of
   * them.
   */
  area: described(
    ScreenshotArea,
    "What to draw: the viewport, or the whole page; a PDF the browser shows is drawn as one screen of its viewer either way",
    { default: areaByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(areaByDefault)),
    Schema.withConstructorDefault(Effect.succeed(areaByDefault))
  )
})
export type ScreenshotRequest = typeof ScreenshotRequest.Type

const Pixels = Schema.Int.check(Schema.isGreaterThan(0))

/**
 * An image of a fetched page as rendered, as a PNG. Its size is in the
 * image's own pixels: the size of what it shows in CSS pixels times the
 * Session's device pixel ratio, rounded to whole pixels.
 */
export const Screenshot = Schema.Struct({
  mediaType: described(Schema.Literal("image/png"), "The image's media type"),
  /** The image's bytes, in base64. */
  data: described(Schema.String.check(Schema.isBase64()), "The image, in base64"),
  width: described(Pixels, "The image's width, in pixels"),
  height: described(Pixels, "The image's height, in pixels")
})
export type Screenshot = typeof Screenshot.Type
