// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { CountryCode, PersonaOs, RequestId, ResolvedMode, Verdict } from "./Common.ts"
import { described } from "./Field.ts"

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const timings = Schema.Struct({
  total: described(
    Schema.Finite,
    "How long the request took, in milliseconds, from its start, any look into the cache included, until its result or error was made; a write to the cache comes after"
  )
})

/**
 * What a Fetch cost to obtain, whether it gave a result or ended with an
 * error. A result from the cache cost nothing, so its counts are 0, as is its
 * price when the Engine has rates.
 */
export const Cost = Schema.Struct({
  /**
   * Bytes sent and received through the request's routes, as a metered
   * Proxy Source counts them: those of every Session the request used, the
   * ones its Retry Rules closed included. Bytes that a connection which has
   * opened holds to send can count as sent, though they may never leave, so
   * a request whose upload was cut off counts more than its route carried.
   * A connection counted while it is open or still closing, as those of the
   * Session that gave the result are, among others, can count all it holds
   * then. A Session still open or closing when the Fetch answers, such as
   * one of a Fetch whose own time ran out, is counted until then, and what
   * it carries after is not. Once a connection has finished closing, it
   * still counts up to about 64 KiB of what it held on Linux, and on macOS
   * all of it. A request counts this excess for each of its connections, in
   * one Session or across its attempts.
   */
  bytes: described(NonNegativeInt, "Bytes sent and received through the request's routes, every Session counted"),
  /**
   * Browser time, in milliseconds: how long the request's Sessions held a
   * place in the browser, each from when it began preparing, its Exit IP's
   * check included, until it closed, or, for one still open or closing when
   * the result or the error was made, until then: the Session that gave the
   * result, one whose preparing the Fetch gave up, and those of a Fetch whose
   * own time ran out that were still open or closing as it answered, which
   * close after it (see `FetchRequest.timeoutMs`); one its Retry Rules closed
   * before then counts until it closed. Summed
   * over every Session the request used, the ones its Retry Rules closed
   * included, in every Mode, since `http` Mode also loads its page in a
   * Session. A wait for the browser itself to start is not counted.
   */
  browserMs: described(
    NonNegativeInt,
    "How long the request's Sessions held a place in the browser, in milliseconds"
  ),
  /**
   * An estimate of what the request cost, from the rates the Engine was
   * given: one for a gigabyte (1,000,000,000 bytes) of its Proxy Source's
   * traffic, applied to `bytes`, and one for an hour of browser time,
   * applied to `browserMs`, in whatever currency the rates are in. A rate the
   * Engine was not given counts nothing. When Sessions go Direct, through no
   * Proxy Source, the rate for traffic prices none of their bytes, though it
   * still gives a price. Without either rate, there is no price.
   */
  price: Schema.optionalKey(
    described(
      Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      "An estimate of the cost from the rates the Engine was given, in their currency; none without a rate"
    )
  )
})
export type Cost = typeof Cost.Type

/** A Session as `meta` names it. */
const MetaSession = Schema.Struct({
  id: described(Schema.String, "The Session's id"),
  os: described(PersonaOs, "The operating system the Session presented"),
  exitCountry: Schema.optionalKey(described(CountryCode, "The country of the Session's Exit IP, when it is known"))
})

/**
 * Something the Engine noticed about a page it judged `ok` that the Verdict
 * does not say, so that a caller can weigh the result:
 *
 * - `frameOnly`: the page showed little but its frame, its header, menus,
 *   side panels and footer: at most 200 characters of text outside them,
 *   and at most 1,500 in all. An app that had not yet drawn its content
 *   when it was read shows so, as do an empty search, an error and a sign-in
 *   page; so does a page whose content is an image or a canvas, which hold
 *   no text of the page's (a canvas's fallback counts only where no script
 *   ran), or a short page whose own text is no longer than that. It reads
 *   what the page shows when it is read, so a page that draws its content
 *   only once it is scrolled into view can be flagged even when its text is
 *   in the result. A page whose content is in a frame is judged by the
 *   document read: by the frame's own where a browser reads a frame that
 *   fills the page in the page's place, and otherwise by the page's, which
 *   holds none of the frame's text, so it is flagged when the page's own text
 *   is within both bounds. A caller that expected more can fetch it again
 *   with a wait for what it expects (`waitFor`).
 * - `headingContentLeftOut`: Markdown or text of the page's main content
 *   hold under half of the words the page shows under its own heading, the
 *   `<h1>` that names it, in the part of the page that holds both that
 *   heading and the main content found, or, on a page that names itself only
 *   in a dialog's `<h1>`, in that dialog: of a page whose content stands in
 *   several blocks, as a listing, a thread or an article's sections, only
 *   one may have been taken. A caller that wants the rest can fetch the page
 *   again with `fullPage`, for Markdown and text of the whole page. About
 *   three pages flagged in ten are whole, their heading's part holding a
 *   side rail, a byline or a membership ask as well; a page whose missing
 *   part stands outside the part around its heading is not flagged, nor one
 *   with more than 250,000 elements, nor one whose main content holds half
 *   or more of the words it shows outside its header, menus, side panels
 *   and footer, as a long list can beside one of its items opened in a
 *   dialog. Content a page keeps in an `<aside>`, inside its main region or
 *   beside it, is read as part of its frame and not counted, unless the
 *   `<aside>` holds the `<h1>` that names the page, so a page whose details
 *   or reviews stand in one is not flagged. Where the Engine would render a
 *   page a browser read again with what the browser drew, and could not, as
 *   when too little time was left, the result carries no such warning. Only
 *   the Markdown or text a request asks for of the main content is checked,
 *   its Markdown where it asks for both, never those of a whole page; on a
 *   read `auto` returns early, which gives the page's other text after its
 *   main content, the main content alone. What the page shows is read from
 *   its HTML, so text a stylesheet hides counts as shown.
 * - `smallShareOfPage`: Markdown or text of the page's main content hold
 *   under 30% of the words the page shows outside its frame, whatever its
 *   heading: as when a listing's page gave a block of prose beside its
 *   items, and not the items. The frame is its header, menus and footer
 *   where they hold no `<h1>`, article or main region, and its side panels
 *   unless one holds the `<h1>` that names the page. A short article on a page of long surroundings is flagged
 *   too. A caller that wants the rest can fetch the page again with
 *   `fullPage`. Checked as `headingContentLeftOut` is, on the Markdown or
 *   text of the main content a request asks for, never those of a whole
 *   page; a page may carry both. Like `headingContentLeftOut`, it is not
 *   given where the Engine would render a page a browser read again with
 *   what the browser drew, and could not, as when too little time was left:
 *   the result then carries neither, whatever share of the page it holds.
 *
 * A newer Engine may give a warning this list does not name yet.
 */
export const Warning = Schema.Literals(["frameOnly", "headingContentLeftOut", "smallShareOfPage"])
export type Warning = typeof Warning.Type

/** How a result was obtained. */
export const Meta = Schema.Struct({
  requestId: RequestId,
  /** The HTTP status of the site's final response. */
  status: described(Schema.Int, "The HTTP status of the site's final response"),
  verdict: described(Verdict, "What the Engine made of the page: ok, or why it is not"),
  /**
   * The Mode that read the page: that of the attempt that gave the result,
   * which in `auto` may be a later one than the first, after the Retry Rules'
   * `escalate`; or `http`, in an attempt of a browser Mode, for a page whose
   * body the Engine read to give the browser and could not, sent without a
   * type, with an unknown one, or as a PDF Chrome shows: one longer than
   * 72 MiB, within the Engine's longest body (100 MiB unless its settings say
   * otherwise), as Chrome reads at most 100 MiB of one message from the
   * Engine and a body goes in one, a third longer as base64; or one the
   * browser refused to take back, as when its navigation failed meanwhile.
   * Such a page is read as `http` Mode reads one: none of its scripts ran, a
   * PDF's Formats are made of its text as in any Mode, and the result has no
   * `screenshot`. An Engine set to return a page in `auto` before the
   * browser's read of it has ended, once it is confident the read in hand
   * holds the page, gives `http` for a read of the page's main document as
   * it arrived, which none of its scripts ran on, its `rawHtml` what the
   * server sent; and `headless`, the attempt's Mode, for a read of the
   * page's DOM, which its scripts had built by then, its `rawHtml` that DOM.
   */
  mode: described(ResolvedMode, "The Mode that read the page"),
  /** The Session of the attempt that gave the result. */
  session: described(MetaSession, "The Session of the attempt that gave the result"),
  /** Whether the result came from the cache, rather than from loading the page now. */
  cached: described(Schema.Boolean, "Whether the result came from the cache, rather than from loading the page now"),
  /**
   * With `cached`, how long ago the page was loaded, in milliseconds. A
   * cached result's `status`, `verdict`, `mode` and `session` are those of
   * that load, as are its `attempts`, and its `cost` is 0, since nothing was
   * loaded for it.
   */
  ageMs: Schema.optionalKey(
    described(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      "With cached, how long ago the page was loaded, in milliseconds"
    )
  ),
  /**
   * How many attempts the result took, the first included (see `RetryRules`).
   * A cached result keeps those of the load it came from.
   */
  attempts: described(Schema.Int, "How many attempts the result took, the first included"),
  timingsMs: described(timings, "How long the request took, until its result was made"),
  cost: described(Cost, "What the request cost to obtain"),
  /**
   * What the Engine noticed about the page that its `ok` does not say, each
   * once (`Warning`); none when it noticed nothing, as for any other
   * Verdict. A cached result keeps those of the load it came from.
   */
  warnings: Schema.optionalKey(
    described(
      Schema.Array(Warning),
      "What the Engine noticed about the page that its ok does not say: frameOnly, the page showed little but its header, menus, side panels and footer, which a caller that expected more can fetch again with a wait for it (it reads what the page shows when it is read, so a page that draws its content only once it is scrolled into view can be flagged even when its text is in the result); headingContentLeftOut, the main content given holds under half of the words the page shows under its own heading, content in an aside counted as the page's frame unless the aside holds the heading that names the page, which a caller that wants the rest can fetch again with fullPage; smallShareOfPage, the main content given holds under 30% of the words the page shows outside its frame (its header, menus and footer where they hold no heading, article or main region, and its side panels unless one holds the heading that names the page), whatever its heading, as when a listing's page gave prose beside its items and not the items, which a caller that wants the rest can fetch again with fullPage"
    )
  )
})
export type Meta = typeof Meta.Type

/**
 * How a Fetch that ended with an error ran, once at least one of its
 * attempts began: its fields mean what a result's `meta` holds under the same
 * names, but for `attempts`. `mode` and `session` are those of the Fetch's
 * last attempt that began, and `attempts` is that attempt's number, where a
 * result's counts an attempt after it too; `timingsMs` and `cost` are the
 * whole Fetch's. It has no `status` or `verdict`, which an error that has them, such as `Blocked`, gives itself,
 * nor the cache's fields, since an error is never cached; and the request's
 * id is the error's own (`ErrorReport.requestId`). A request refused before
 * any attempt began, as a malformed one, a target the Engine refuses or one
 * whose page had no turn among its Site's requests in time, has none. So a
 * Fetch that ends before any attempt began, refused or not, reports no cost,
 * though a Session prepared for it may have used some: its Exit IP's check
 * through its route, and its browser time, which for a page that had no turn
 * in time lasts until that wait ended.
 */
export const FailureMeta = Schema.Struct({
  /** The Mode of the last attempt that began. */
  mode: described(ResolvedMode, "The Mode of the last attempt that began"),
  /** The Session of the last attempt that began, when one opened. */
  session: Schema.optionalKey(described(MetaSession, "The Session of the last attempt that began, when one opened")),
  /**
   * The number of the last attempt that began, every attempt before it
   * counted, the first included (see `RetryRules`): at least one, since one
   * began. A later attempt that did not begin, as one whose page the browser
   * failed before it was asked for, is not counted.
   */
  attempts: described(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    "The number of the last attempt that began, the first included"
  ),
  /** From the Fetch's start until it ended with the error. */
  timingsMs: described(timings, "How long the whole Fetch took, until it ended with the error"),
  /**
   * What every attempt cost, as a result's `cost` counts it: every Session
   * the Fetch used, each until it closed, or, for one still closing as the
   * Fetch ended, until then.
   */
  cost: described(Cost, "What every attempt of the Fetch cost")
})
export type FailureMeta = typeof FailureMeta.Type

/**
 * How the Fetch that gave a result ran, as an error that replaces that
 * result reports it (`FailureMeta`): none for a result from the cache, whose
 * Fetch began no attempt, since the attempts and the cost in its `meta` are
 * those of the load it came from.
 */
export const failureMetaOf = (meta: Meta): FailureMeta | undefined => {
  if (meta.cached) return undefined
  const { attempts, cost, mode, session, timingsMs } = meta
  return { mode, ...(session === undefined ? {} : { session }), attempts, timingsMs: { total: timingsMs.total }, cost }
}
