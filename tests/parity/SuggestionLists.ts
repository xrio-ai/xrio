// SPDX-License-Identifier: AGPL-3.0-only
import type { Connection, Page } from "@xrio-dev/driver"
import { Effect, Option } from "effect"
import { browserEventBound } from "./Launch.ts"

/** A trusted click at a page's point, which also counts as the person's gesture. */
export const click = Effect.fn("SuggestionLists.click")(function*(page: Page.Page, x: number, y: number) {
  yield* page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
  yield* page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
})

/** A trusted click at a page's point, then `text` typed there, if any. */
export const clickAndType = Effect.fn("SuggestionLists.clickAndType")(
  function*(page: Page.Page, x: number, y: number, text: string) {
    yield* click(page, x, y)
    if (text !== "") yield* page.send("Input.insertText", { text })
  }
)

/** A trusted press of a key that types nothing, such as an arrow. */
export const press = Effect.fn("SuggestionLists.press")(function*(page: Page.Page, key: string, keyCode: number) {
  yield* page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: key, windowsVirtualKeyCode: keyCode })
  yield* page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: keyCode })
})

const popupInteractionHistograms = "Autofill.PopupInteraction.PopupLevel.0."

/**
 * What a list of suggestions offers, as Chromium names it in its histograms:
 * a page's datalist, or saved data of the kind.
 */
export type Offering = "DataList" | "Address" | "CreditCard" | "Autocomplete"

/** What the browser has done with lists of one kind since it started. */
export interface ListCounts {
  /** How many times it showed one. */
  readonly shown: number
  /** How many times input moved to an entry in one. */
  readonly selected: number
}

const noLists: ListCounts = { shown: 0, selected: 0 }

/**
 * A bucket's count. Chromium's `PopupInteraction` buckets: 0 a list shown, 1
 * an entry moved to, 2 an entry accepted.
 */
const bucketCount = (buckets: ReadonlyArray<{ readonly low: number; readonly count: number }>, low: number) =>
  buckets.find((bucket) => bucket.low === low)?.count ?? 0

/**
 * What the browser has done with lists of suggestions since it started, by
 * what each offered.
 *
 * Read from the histogram Chromium adds to each time it shows a list, and
 * each time input moves to an entry in one. A test cannot see a list
 * otherwise. In a headless browser, Enter on an entry filled nothing, as
 * measured; Chromium accepts an entry only once its list has painted
 * (`AutofillPopupControllerImpl::AcceptSuggestion` waits for the barrier
 * `OnPopupPainted` starts), which a headless list does not appear to do. And
 * moving to a datalist's entry previews nothing in its field, which still
 * matches no `:autofill`, as measured and from source
 * (`AutofillExternalDelegate::DidSelectSuggestion` previews no datalist
 * entry).
 */
export const listCounts = Effect.fn("SuggestionLists.listCounts")(function*(connection: Connection.Connection) {
  const { histograms } = yield* connection.send("Browser.getHistograms", { query: popupInteractionHistograms })
  return new Map(
    histograms.flatMap((histogram) =>
      histogram.name.startsWith(popupInteractionHistograms)
        ? [
          [
            histogram.name.slice(popupInteractionHistograms.length),
            { shown: bucketCount(histogram.buckets, 0), selected: bucketCount(histogram.buckets, 1) }
          ] as const
        ]
        : []
    )
  )
})

/** Waits until the counts for lists offering `offering` satisfy `done`. */
const awaitLists = Effect.fn("SuggestionLists.awaitLists")(
  function*(connection: Connection.Connection, offering: Offering, done: (counts: ListCounts) => boolean) {
    while (!done((yield* listCounts(connection)).get(offering) ?? noLists)) yield* Effect.sleep("50 millis")
  }
)

/**
 * Clicks the field at a page's point and types `prefix` there, which shows
 * the list of suggestions under it, and once the browser has shown it,
 * presses ArrowDown until input has moved to an entry in the list, up to ten
 * seconds in all. The list stays open.
 */
export const openList = Effect.fn("SuggestionLists.openList")(
  function*(
    connection: Connection.Connection,
    page: Page.Page,
    x: number,
    y: number,
    offering: Offering,
    prefix: string = ""
  ) {
    const before = (yield* listCounts(connection)).get(offering) ?? noLists
    yield* clickAndType(page, x, y, prefix)
    yield* awaitLists(connection, offering, (counts) => counts.shown > before.shown)
    // An ArrowDown sent as soon as the list showed sometimes moved to no
    // entry, measured with Chrome for Testing on macOS (why was not traced),
    // so it is sent again each half second.
    const moved = awaitLists(connection, offering, (counts) => counts.selected > before.selected)
    while (true) {
      yield* press(page, "ArrowDown", 40)
      if (yield* moved.pipe(Effect.timeoutOption("500 millis"), Effect.map(Option.isSome))) return
    }
  },
  Effect.timeout(browserEventBound)
)
