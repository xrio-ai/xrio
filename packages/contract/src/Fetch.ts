// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import {
  CountryCode,
  Format,
  HttpUrl,
  httpUrlRule,
  Mode,
  PersonaOs,
  requestMetaAlone,
  timeoutMsField
} from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { ErrorBody, type InvalidRequest, metaOnlyAfterAttempts } from "./Errors.ts"
import { FetchData } from "./FetchData.ts"
import { Meta } from "./FetchMeta.ts"
import { described } from "./Field.ts"
import { RetryRules } from "./RetryRules.ts"
import { ScreenshotRequest } from "./Screenshot.ts"

// Each default, written once: the value a field a request leaves out takes,
// when the request is decoded from its wire form and when one is constructed
// in code, and the default the OpenAPI document gives it. `timeoutMs`'s is
// in `Common.ts`, which every request with a time limit shares.
const formatsByDefault: readonly [Format, ...Array<Format>] = ["markdown"]
const modeByDefault: Mode = "auto"
const fullPageByDefault = false
const humanizeByDefault = true
const httpInAutoByDefault = false
const blockedPageByDefault = true
// Every rule left out keeps its own default.
const retryRulesByDefault = {}

/**
 * How old, in milliseconds, a cached result may be for a request to take it
 * instead of fetching the page live. 0 takes none.
 */
export const MaxAgeMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export type MaxAgeMs = typeof MaxAgeMs.Type

/**
 * How long the Engine keeps a cached result, unless its settings say
 * otherwise: 7 days, or the Engine's own maximum age when that is longer.
 * Then the result is no longer returned, and a request that would allow it
 * older fetches the page live. Its file is removed within about an hour
 * after, while an Engine runs on the same state directory, or as the next
 * one starts. An Engine given a shorter time to keep results also removes
 * sooner those already kept, by it or another Engine on the same state
 * directory; an Engine that leaves its setting out lowers nothing,
 * whatever its maximum age.
 */
export const defaultCacheRetentionMs = 7 * 24 * 60 * 60 * 1_000

/** What a request asks its Session to present. */
export const PersonaRequest = Schema.Struct({
  /**
   * The operating system. Without one, a Session presents the machine's own
   * system, except in Xrio Browser on Linux, where it presents Windows if the
   * machine fits a Windows device of the browser's Persona library, and Linux
   * if it fits only a Linux one. A system the request names is never swapped
   * for another: where the Session cannot present it, the request fails.
   */
  os: Schema.optionalKey(described(
    PersonaOs,
    "The operating system the Session presents: windows, macos or linux. Without one, a Session presents the "
      + "machine's own system, except in Xrio Browser on Linux, where it presents Windows if the machine fits a "
      + "Windows device of the browser's Persona library, and Linux if it fits only a Linux one. A system the request "
      + "names is never swapped for another: where the Session cannot present it, the request fails."
  ))
})
export type PersonaRequest = typeof PersonaRequest.Type

const visibleByDefault = false

/**
 * A condition that says when a page is ready to read, beyond the default wait:
 *
 * - `selector`: an element that `selector`, a CSS selector, matches in the
 *   page's document, the first one in document order. With `visible`, it must
 *   also be rendered, with a box of some width and height, and not hidden by
 *   `visibility`; one outside the viewport, or covered by another, counts.
 *   Elements in frames and in shadow roots are not searched. A selector the
 *   browser cannot read fails the Fetch with `InvalidRequest`, before the page
 *   is asked for.
 * - `text`: `text`, as written, case included, within the text of the page's
 *   own document, as the `text` Format of the whole page (`fullPage`) has
 *   that document. Frames' text is not read, so not that of a frame that
 *   fills the page, though the Formats are then made of the frame's document.
 * - `networkQuiet`: none of the requests the page's main document makes, its
 *   subresources and its scripts' requests, in flight for half a second,
 *   where the default wait allows two in flight. The requests of its
 *   frames, of its own site or another, and of its workers are not counted,
 *   as the default wait counts none either: a page whose content a frame
 *   brings in, or a worker fetches, can be quiet before it is there, so wait
 *   for the selector or the text it brings instead. A page that keeps one of
 *   its own requests open, as one that streams updates may, never goes
 *   quiet.
 * - `time`: `ms` milliseconds more.
 */
export const WaitCondition = Schema.Union([
  Schema.Struct({
    type: described(Schema.Literal("selector"), "Wait for an element a CSS selector matches"),
    selector: described(Schema.NonEmptyString, "The CSS selector"),
    visible: described(Schema.Boolean, "Whether the first element it matches must also be visible", {
      default: visibleByDefault
    })
      .pipe(
        Schema.withDecodingDefault(Effect.succeed(visibleByDefault)),
        Schema.withConstructorDefault(Effect.succeed(visibleByDefault))
      )
  }),
  Schema.Struct({
    type: described(
      Schema.Literal("text"),
      "Wait for the text of the page's own document, not its frames', to hold a text"
    ),
    text: described(Schema.NonEmptyString, "The text, as written")
  }),
  Schema.Struct({
    type: described(
      Schema.Literal("networkQuiet"),
      "Wait until none of the page's own requests has been in flight for half a second"
    )
  }),
  Schema.Struct({
    type: described(Schema.Literal("time"), "Wait for a time after the page's default wait"),
    ms: described(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 })), "How long, in milliseconds")
  })
])
export type WaitCondition = typeof WaitCondition.Type

/** The most frames, one within another, that an action's element may be in. */
const maxFrameDepth = 10

/**
 * The frame an action's element is in: a selector of the frame in the
 * page's document, or a list of selectors, outermost first, for a frame
 * within a frame, each read in the document of the frame before it; up to
 * 10.
 */
const FrameSelector = described(
  Schema.Union([
    Schema.NonEmptyString,
    Schema.NonEmptyArray(Schema.NonEmptyString).check(
      Schema.isMaxLength(maxFrameDepth, { message: `Expected at most ${maxFrameDepth} frames, one within another` })
    )
  ]),
  "The frame the element is in: a CSS selector of its frame element, or one for each frame, outermost first"
)

/**
 * Where an action's element is: the first one `selector`, a CSS selector,
 * matches in the page's document, or, with `frame`, in the document of the
 * first frame `frame` matches there, or of the innermost of the frames it
 * lists. Each frame must be of the page's own site and not sandboxed without
 * `allow-same-origin`. Elements in shadow roots are not searched.
 */
const elementFields = {
  selector: described(Schema.NonEmptyString, "A CSS selector of the element the action acts on"),
  frame: Schema.optionalKey(FrameSelector)
}

/** The farthest one scroll goes in each direction, in CSS pixels. */
const scrollDistance = Schema.Int.check(Schema.isBetween({ minimum: -100_000, maximum: 100_000 }))

const distanceByDefault = 0

/** The field of one direction of a scroll, in CSS pixels, 0 when it is left out. */
const scrollDistanceField = (direction: string) =>
  described(scrollDistance, `How far to scroll ${direction}, in CSS pixels; a scroll needs x or y other than 0`, {
    default: distanceByDefault
  }).pipe(
    Schema.withDecodingDefault(Effect.succeed(distanceByDefault)),
    Schema.withConstructorDefault(Effect.succeed(distanceByDefault))
  )

/**
 * One step on the page: input, sent as a person's input, which the page reads
 * as trusted events, with no script in the page's own world for it, though a
 * scroll reads where the page's boxes have scrolled to, and with `humanize` a
 * click tests where it lands, in a world of the Session's own beside the
 * page's, which the page's script cannot reach, made with the one exception
 * `script` names below; a wait, which sends nothing; or a script of the
 * caller's, run apart from the page's own scripts, whose own events, as an
 * `element.click()` dispatches, the page reads as untrusted. How fast input
 * goes, and the path the pointer takes, depend on the request's `humanize`:
 *
 * - `click`: a click with the left mouse button on the element, scrolled into
 *   view first if it is not: at its center when its whole box is on screen, or
 *   near it with `humanize`, and otherwise inside the part that is, of the
 *   first of its boxes with one, as for a link that wraps across lines; each to
 *   the nearest pixel of the screen inside the box, as a mouse reports its
 *   place, within 64 of it; on a box with none inside it, as one a pixel wide,
 *   the nearest on its left or top edge, which the box takes as its own, when
 *   it is drawn upright; and on a box with neither, as one less than a pixel
 *   wide or one drawn turned or mirrored, the point as it is, between pixels.
 *   It lands on whatever the page shows at that point, as a person's does, an
 *   element laid over it included. With `humanize`, it lands only where the
 *   browser's hit test finds a press would reach the element, and otherwise at
 *   that center or point. An element in a frame, which the hit test does not
 *   read, is pressed at that center or point. What lies inside a closed shadow
 *   root over the landing is read as the root's host. What the page changes
 *   between the last test and the press can still take the press elsewhere.
 * - `type`: a click on the element as `click` makes, then `text`, a key on the
 *   US keyboard layout, which every Session presents, for each character it
 *   has one for, Shift included; a line break presses Enter, which can submit
 *   the form a field is in, and a tab presses Tab. A run of characters with no
 *   key on that layout, such as `é`, is committed whole, as an input method
 *   commits text, with no key's events. The keys go to whatever has the
 *   keyboard's focus as they are sent, as a person's do: should the page
 *   move the focus after the click, as in the pause before the hand reaches
 *   the keyboard with `humanize`, the text goes where the page put it.
 * - `scroll`: the mouse wheel, turned `x` pixels right and then `y` down,
 *   negative for left and up, with the pointer over the element `selector`
 *   names, scrolled into view first, as for a click, or over the viewport's
 *   center without one. It needs `x` or `y` other than 0. It turns in
 *   notches, each of what a wheel's notch scrolls on the operating system the
 *   Session presents: 100 pixels on Windows, 120 on Linux and 40 on macOS.
 *   With `humanize`, it turns whole notches, so the wheel turns up to half a
 *   notch more or less than asked, and at least one notch, so a scroll
 *   shorter than half a notch turns a whole one; without it, the last notch
 *   is cut short, so that the wheel turns the distance asked. How far each
 *   notch moves a box is the browser's and the page's, and the wheel can stop
 *   early, as below. As a device's wheel does, it keeps to the box its first
 *   notch scrolls, the first under the pointer that can scroll that way, the
 *   page's included, and stops at that box's end. A page in quirks mode whose
 *   root and body both scroll, whose viewport's end the browser does not
 *   give, takes one notch that way. One notch can reach another box before it
 *   stops: one the page puts under the pointer, or the box around one whose
 *   end cannot be seen. Frames here are `iframe`, `frame` and `object`
 *   elements holding a document. A box in a frame whose document the page
 *   cannot read, as one of another origin or one sandboxed without
 *   `allow-same-origin`, in an `embed`'s document, or in a closed shadow
 *   root, cannot be seen at all, so there the wheel turns as asked until a
 *   box around it moves. Inside a frame the page can read, every box of the
 *   frame counts, so a box there that scrolls itself as the wheel turns,
 *   beside the one under the pointer, can stop it early, and a first notch
 *   there that moves no box ends the turns that way, before the other axis's.
 *   Elsewhere, where no box moves, the wheel turns all the same, for a page
 *   that scrolls on it itself, while the boxes under the pointer stay the
 *   same. A page that draws no frame within half a second of a notch, as a
 *   hidden one, ends the scroll there, both ways, since where it went cannot
 *   be seen, and so do 30 seconds between two of the wheel's reads of the
 *   page, as after a notch the page takes that long to answer. Where the
 *   wheel cannot tell where a notch went, it stops rather than turn on, so a
 *   scroll can end short of the distance asked. A page whose own script puts
 *   a box back, keeps its `scroll` events from other listeners, or scrolls or
 *   restyles a box as a notch comes can steer the wheel, and then more than
 *   one notch can reach another box. A scroll over an element scrolls nothing
 *   back while any part of the element is in view, within the viewport and
 *   each box and frame that clips it; should the wheel have left none of it
 *   in view, it is brought back into view, as for a click, unless it has gone
 *   with its document, been taken out of the document, or renders no box.
 *   Where it cannot be told whether any of the element is in view, as when
 *   the page draws no frame within half a second once the wheel has stopped
 *   or does not answer within a second, nothing is brought back. An element
 *   drawn turned is measured by the upright box around it, which can reach
 *   into view where the element does not.
 * - `wait`: until `for` holds, a `WaitCondition` as the request's `waitFor`
 *   takes, checked from the action on; a quiet network counts the page's
 *   requests from before it was asked for.
 * - `script`: JavaScript of the caller's, `code`, run as the body of an
 *   async function in an isolated world of the page's main frame: a world of
 *   its own, which shares the page's document but none of its globals, so
 *   that it reads and changes what the page shows while the page's own
 *   scripts see none of the globals it makes. Inside, `this` is the world's
 *   global object, as in a function called alone, but in strict code
 *   (`"use strict"`), where it is `undefined` and `globalThis` is the
 *   global; `await` waits, and `return` gives the script's value
 *   (see `FetchData.scripts`). The scripts of one document share its world,
 *   and with it what they leave in it, a built-in they replace included, as
 *   `Promise.prototype.then`, which then acts on the scripts after them; a
 *   new document starts a new one. What a script adds to the document is
 *   the page's: a `<script>` element it inserts, or an `onclick` attribute it
 *   sets, runs as the page's own code, in the page's own world, where the
 *   page can see it. Xrio runs the caller's script in the isolated world and
 *   nothing of its own in the page's own world, with one exception: as a
 *   world is made, one check reads a single global of a random name,
 *   changing nothing, and it can land in the page's own world, or one of its
 *   frames', only if the page goes to another site at that moment. `code`
 *   starts right after the function's opening brace, on its line, so that
 *   its lines keep their numbers in an error's stack; so it cannot start
 *   with `-->`, a comment JavaScript reads only at the start of a line. A
 *   script runs in the browser, never in the Engine.
 *
 * An element that is not there when its action comes, has no box to aim at,
 * or is in a frame the action cannot reach, of another site or sandboxed,
 * fails the Fetch with `ActionFailed`: an action does not wait for its
 * element, so a `wait` for it goes before it. So does a click, typing or a
 * scroll once input, cut short or failed, left the page with a button or a
 * key down that the browser refused to release, twice, as the page would
 * not read what the action sends as it says: the action sends no press,
 * move, wheel or text after that.
 *
 * A script that throws, or whose promise rejects, fails the Fetch with
 * `ActionFailed`, whose `scriptError` has what it threw, with its stack when
 * it has one, whose line numbers are those of `code`; so does one whose value
 * JSON cannot hold, a cycle or a BigInt, one nested more than 1,000 arrays
 * and objects deep, which JSON can hold and the Engine refuses, and one whose
 * value takes more than the bytes a page's scripts may return
 * (`maxScriptBytes`). Code that is no function body, as one with a syntax
 * error, fails the request with `InvalidRequest` before the page is asked
 * for, whose `scriptError` has the browser's `SyntaxError`. Code nested
 * deeper than the browser's parser can hold, a depth that depends on how the
 * browser was built, fails the same way, with the browser's `RangeError` in
 * `scriptError`. `ActionFailed.scriptError` and `InvalidRequest.scriptError`
 * each hold at most `maxScriptErrorLength` characters of their text; one cut
 * there ends with a line that says how many more were left out.
 * A script can send input of its own, such as a
 * form's submission, so it counts as input, as a click does: a page whose
 * script has begun takes no other attempt. One that takes the page to
 * another document, as setting `location` does, is followed as a click's
 * navigation is; one whose document goes before its promise settles gives no
 * value.
 */
export const Action = Schema.Union([
  Schema.Struct({ type: described(Schema.Literal("click"), "Click an element"), ...elementFields }),
  Schema.Struct({
    type: described(Schema.Literal("type"), "Type a text into an element"),
    ...elementFields,
    text: described(Schema.NonEmptyString, "The text to type; a line break presses Enter")
  }),
  Schema.Struct({
    type: described(Schema.Literal("scroll"), "Scroll the page, or the element the pointer is over"),
    x: scrollDistanceField("sideways, right when positive"),
    y: scrollDistanceField("down when positive"),
    selector: Schema.optionalKey(
      described(
        Schema.NonEmptyString,
        "A CSS selector of the element the pointer is over; a scroll with a frame needs it"
      )
    ),
    frame: Schema.optionalKey(FrameSelector)
  }).check(
    Schema.makeFilter((scroll) => scroll.x !== 0 || scroll.y !== 0 ? undefined : "Expected x or y to scroll"),
    Schema.makeFilter((scroll) =>
      scroll.frame === undefined || scroll.selector !== undefined ? undefined : "Expected a selector with the frame"
    )
  ),
  Schema.Struct({
    type: described(Schema.Literal("wait"), "Wait for a condition"),
    for: described(WaitCondition, "The condition to wait for")
  }),
  Schema.Struct({
    type: described(Schema.Literal("script"), "Run a script in the page, apart from the page's own scripts"),
    code: described(Schema.NonEmptyString, "The script's code, a function body whose return value is kept")
  })
])
export type Action = typeof Action.Type

/**
 * The most bytes the values of one page's scripts may take together, as
 * their JSON in UTF-8: 10 MB. A script whose value takes more than those
 * left fails the Fetch with `ActionFailed`.
 */
export const maxScriptBytes = 10_000_000

/** The most actions one request takes. */
export const maxActions = 50

/**
 * Retrieve one URL and return its content in the requested Formats: a Fetch
 * of one URL. A Fetch of several, up to 10, is a `FetchUrlsRequest`.
 *
 * A URL that answers with a PDF returns the PDF's text, in every Mode: its
 * headings, paragraphs and lists, in reading order, as read from how its
 * text is laid out, and the title the PDF names, in `metadata`. Every word of
 * the pages it can read comes out, page numbers included. Text not read as
 * a heading or a list is a paragraph, and a numbered or lettered list item
 * keeps its number or letter. Text in images, as on a scanned page, is not
 * read, so a PDF with no text of its own returns empty `markdown` and
 * `text`, with any title it names, and the Verdict `empty`. A PDF that needs
 * a password to open, or that is too damaged to read or too large for the
 * memory the Engine gives a PDF's reader, fails with `InvalidRequest`, which
 * says which.
 *
 * In a browser Mode, each dialog the page or one of its frames opens is
 * answered: an `alert` with OK, and the question before leaving a page with
 * Leave, so that the page goes on; a `confirm` and a `prompt` with Cancel,
 * so that nothing the page asks is agreed to, and the page reads `false` and
 * `null`. No request answers them otherwise. Each is answered after a pause
 * with `humanize`, and at once without it (see `humanize`).
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface decodes a request with `decodeFetchRequest`, which refuses it.
 */
export class FetchRequest extends Schema.Class<FetchRequest>("FetchRequest")({
  url: described(HttpUrl, `The URL to fetch: ${httpUrlRule}`),
  formats: described(
    Schema.NonEmptyArray(Format).check(
      Schema.isUnique({ message: "Expected each Format once" })
    ),
    "The Formats to answer with, each once",
    { default: formatsByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(formatsByDefault)),
    Schema.withConstructorDefault(Effect.succeed(formatsByDefault))
  ),
  mode: described(Mode, "How to carry the request out: auto, http, headless or headed", { default: modeByDefault })
    .pipe(
      Schema.withDecodingDefault(Effect.succeed(modeByDefault)),
      Schema.withConstructorDefault(Effect.succeed(modeByDefault))
    ),
  /**
   * Lets `auto` read the page in `http` Mode, as the server sent it, without
   * running it: the request starts there when the Site's Playbook expects
   * `http` to succeed, a share of the Site's requests start there to learn
   * whether it does, and the Retry Rules move on to a browser Mode when it
   * falls short. Where it works, a page is read several times faster, with a
   * small part of the traffic.
   *
   * Off by default, because a page read in `http` can be judged `ok` and
   * still not be the page a browser shows: a site may send a page whose
   * content its scripts build, or that differs from the one it serves a
   * browser, and the Verdict cannot always tell. Without it, `auto` starts in
   * `headless`, starts no attempt in `http`, and moves on to `headed` as its
   * Retry Rules say, but for a Site the Engine's settings pin to `http` (see
   * the Playbooks' `pinnedModes`), the Engine operator's own choice. Such a
   * Site still starts in `headless` for a request that waits, acts or asks
   * for a Screenshot, which only a browser Mode can do, and, with this set,
   * when its Playbook cannot be read. A browser Mode still reads some
   * responses as `http` Mode reads one (see `Meta.mode`).
   *
   * Only `auto` takes it: a request that names another Mode and sets it to
   * `true` fails with `InvalidRequest`.
   */
  httpInAuto: described(
    Schema.Boolean,
    "Whether auto may read the page in http, as the server sent it. A Site the Engine's settings pin to a Mode starts in that Mode either way, except that a request to a Site pinned to http starts in headless when it waits, acts or asks for a Screenshot, or, with this set, when the Site's Playbook cannot be read. Only auto takes it: a request that names another Mode and sets it to true is refused",
    {
      default: httpInAutoByDefault
    }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(httpInAutoByDefault)),
    Schema.withConstructorDefault(Effect.succeed(httpInAutoByDefault))
  ),
  /** Where the Exit IP should be. Timezone and language follow it. */
  country: Schema.optionalKey(described(CountryCode, "The country the Exit IP is to be in, such as US")),
  persona: Schema.optionalKey(described(PersonaRequest, "What the Session is to present")),
  /**
   * The page the Fetch arrives from, such as a search's results. The Session
   * then reaches `url` as a link on that page opened in a new tab: its
   * request is a click's on the link, header for header. Its `Referer`,
   * which the page reads as `document.referrer`, is what Chrome's default
   * referrer policy keeps of this URL: the origin alone for another origin,
   * the whole URL for the same origin, and nothing for an http `url` from an
   * https page. For an https `url`, name a page whose own policy sends its
   * origin alone, as some search engines' results do, by that origin. Only
   * Xrio Browser arrives that way, so with another browser a referer named
   * here is refused with `InvalidRequest`: a Fetch of several URLs as a
   * whole, before any page starts; a Fetch of one URL, or each page of a
   * Batch, the Batch being accepted first, once the Guard lets the page
   * through.
   *
   * Without one, the Fetch arrives from Google's results as a click on one
   * of them does: under the results page's policy, its `Referer` is
   * `https://www.google.com/`, for an http `url` too. Each Fetch runs in a
   * Fresh Session, so its page is the Session's first visit to the Site.
   * Some sites refuse such a visit that they serve when it comes as an
   * address typed in, so when the site refuses the first attempt
   * (`blocked`), the second attempt the Retry Rules take arrives from no
   * page, as with `null`, and any attempt after it from Google's results
   * again. In any browser other than Xrio Browser it sends no referer. With
   * `null`, it arrives from no page and sends no referer, in any browser.
   */
  referer: Schema.optionalKey(
    described(
      Schema.NullOr(HttpUrl),
      `The page the Fetch arrives from, as a link on it opened, ${httpUrlRule}. Only Xrio Browser arrives that way, so with another browser a referer named here is refused with invalid_request: a Fetch of several URLs as a whole, before any page starts; a Fetch of one URL, or each page of a Batch, the Batch being accepted first, once the Guard lets the page through. Without one, the Fetch arrives from Google's results in Xrio Browser, but for a second attempt after a first the site refused as blocked, which arrives from no page, and with no referer in another; with null, from no page`
    )
  ),
  /**
   * Markdown and text of the whole page instead of its main content. A
   * PDF's Markdown and text are of the whole PDF either way, and so are those
   * of a page whose main content is not found, or that is too large or too
   * deep to search: one whose cleaned HTML is more than 5,242,880
   * characters, or whose cleaned tree has an element more than 128 levels
   * deep, counting `<html>` as the first and the elements a `<noscript>`
   * holds. The search's time grows with a page's size, and far faster with
   * how deep it nests; 128 is twice the depth of the deepest of about 8,900
   * real pages measured. So are those of a page whose main content, as
   * found, is mostly a dialog shown over the page, such as its cookie
   * settings; is mostly the page's footer, such as the legal notices a home
   * page of cards and links ends with, while the footer holds no `<h1>`,
   * `<article>` or `<main>` and shows less than half of the page's text; is
   * mostly outside the `<main>`, or the element with the `main` role, that
   * the page shows with text in it, as a cookie notice without a dialog's
   * role is; is mostly the page's frame, its `<header>`, `<nav>` and
   * `<aside>` or the elements with their roles, each outside every other,
   * holding no `<h1>`, `<article>` or `<main>` and inside no `<article>`,
   * `<aside>`, `<main>`, `<nav>` or `<section>`, however much of the page it
   * shows, with its footer as above, while the page shows more text outside
   * that frame than the main content holds there, as on a store's front
   * page that has drawn little more than its header; or is a sliver of it:
   * under 1,000 characters
   * of the text it shows, on a page that shows more than four times as much,
   * as on a store's front page, a profile or a listing, where it can be a
   * promotion or one item's caption, and as for a short article under long
   * lists of links.
   */
  fullPage: described(
    Schema.Boolean,
    "Whether markdown and text hold the whole page, not its main content alone; without it they still hold the whole page where its main content cannot be found, as for a PDF, or a page too large or too deep to search, and where what is found is mostly a dialog shown over the page, or the page's footer while it holds no h1, article or main element and shows less than half of the page's text, or outside a main region the page shows with text in it, or the page's header, menus, side panels and footer while none of them holds an h1, article or main element and the page shows more text outside them than it holds there, or shows under 1,000 characters on a page that shows more than four times as much",
    {
      default: fullPageByDefault
    }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(fullPageByDefault)),
    Schema.withConstructorDefault(Effect.succeed(fullPageByDefault))
  ),
  /**
   * An image of the page as rendered, beside the Formats, in
   * `data.screenshot`: a PNG of the page's viewport, or of the whole page
   * with `area: "page"` (see `ScreenshotRequest`). It is taken once the page
   * is read, of the same document as the Formats, in time the request keeps
   * for it (`screenshotTimeMs`), and is asked for apart from them because it
   * costs more to make. A page the site refused has one in the error's
   * `page`, unless `blockedPage` is `false`. In `http` Mode, where nothing
   * renders, a Screenshot fails the request with `InvalidRequest`, and
   * `auto` loads a page asked for one in a browser.
   *
   * A page that goes on to another document while its Screenshot is drawn
   * is waited for, read again and drawn again, in three captures at most.
   * A frame that fills the page, whose document the Formats are then made
   * of, may go on to another document by itself while the page is drawn,
   * and the image then shows that one.
   * One that goes on during all three fails the request with
   * `InvalidRequest`, which Xrio does not try again: the page did it; a
   * refused page the error carries (`blockedPage`) ends `Blocked` instead, its
   * page without the image (see `Blocked.page`). A page
   * that loads another document at the `resize` event each draw of a whole
   * page fires at it (see `ScreenshotRequest.area`) commonly does so, and
   * the error's message then says why; a viewport Screenshot fires no such
   * event. A capture is kept when the page is still on the document it drew
   * once the capture is done.
   *
   * A PDF the browser shows has the Formats of its text and an image of the
   * browser's PDF viewer, one screen of it whatever the `area`, since the
   * viewer scrolls within itself. A PDF the browser would save as a file,
   * as one sent as `application/octet-stream` or as an attachment is, shows
   * no page, so its result has its Formats and no `screenshot`: a result
   * without one, when the request asked for one, is of a response that
   * showed no page. So is one a browser Mode could not give the browser, a
   * PDF Chrome shows or a page sent without a type or with an unknown one,
   * longer than 72 MiB or refused by the browser as it was handed back,
   * whose `meta.mode` is `http` (see `Meta.mode`).
   */
  screenshot: Schema.optionalKey(
    described(ScreenshotRequest, "A Screenshot of the page as rendered, as PNG; http Mode refuses it")
  ),
  /**
   * How long the request may take, in milliseconds, from 1,000 to 290,000,
   * 60,000 by default, counted from the start of its live load, after any
   * look into the cache, whose reads and writes come on top. The Fetch
   * answers as it ends, if not before: with its result, or with an error,
   * `Timeout` when nothing else ended it within the time. What the request
   * was doing then is stopped, and its pages and Sessions finish closing
   * after the Fetch has answered: only the part of that stopping which runs
   * at once, on the Engine's own thread, comes before the answer. So the
   * answer comes a few milliseconds past the end while that thread runs the
   * timer, that part and the answer, and later while other work holds the
   * thread, such as another request's page read on it or a garbage
   * collection. Its `meta.cost` counts a Session that is still open or
   * closing when the Fetch answers only until then (see `Cost`). The page's
   * own waits and actions get this time less the tenth kept for reading and
   * rendering it, and less the time kept for its Screenshot when the request
   * asks for one (`screenshotTimeMs`); see `waitFor` and `actions`.
   */
  timeoutMs: timeoutMsField(
    "How long the Fetch of a page may take, in milliseconds, counted from the start of its live load; reading and writing the cache come on top. In a Fetch of several URLs or a Batch, it is each page's own"
  ),
  /**
   * When the page is ready to read (see `WaitCondition`). Without one, it is
   * read after the default wait: its `load` event and then its network going
   * quiet, by whichever measure says so first: at most two of the requests
   * its main document makes in flight for half a second, as Chrome measures
   * it; or none of them in flight for a whole half second after the load,
   * as the wait below counts them, so that a page holding three or more
   * bodies it never reads, or beacons or POSTs to another site never
   * answered, is not left to its deadline. With no actions either, a
   * page judged `ok` and quiet so, but with one of them still in flight or a
   * navigation it started under way, is then waited on until none has been
   * in flight for half a second and no navigation it started is under way,
   * for at most 5 seconds, and read again once its network is idle or that
   * wait ends, so that a page an app draws from data it asks for after its
   * load is read once that data has come. For this wait, a request whose
   * response has come and then no data for a second, a beacon or a CORS
   * preflight open two seconds, or a POST to another site than the page's,
   * by registrable domain, as one to `example.net` from a page on
   * `www.example.com`, with no answer in two seconds, is no longer in
   * flight until its answer comes, so that a body the page never reads, or
   * a beacon or a report the site never answers, does not hold it; any
   * other request waiting for its answer, a script's POST to the page's own
   * site among them, is, however long it takes. So a body whose data
   * pauses over a second can be read before the rest of it comes. The wait also ends once a quarter of
   * the page's time left has passed while none of its requests but beacons
   * and preflights is in flight and no navigation it started is under way,
   * and once half of it has passed in any case.
   * A page it goes on to meanwhile is given until the end of that wait to
   * load, is then read
   * by a deadline of its own, which leaves the Retry Rules time for their
   * actions, and is waited on so in turn when judged `ok`. A page judged
   * `empty` is first waited on by the Retry Rules' own wait for its content
   * (see `RetryRules`), and then so, once that wait reads it `ok`, though
   * its network is idle then, for half a second at least within the same
   * bounds, since an app can ask for its data a moment after it draws its
   * frame; a page
   * that wait goes on to, read `ok` before it has loaded and gone quiet, is
   * first given until the end of the same 5-second wait to do so. A block
   * met before or during these waits is given the Retry Rules' wait on it,
   * once an attempt. With one, it is read once the condition holds, checked
   * from the end of the default wait on.
   *
   * The condition is waited for once the page's Verdict is not a block, so a
   * block is judged, and the Retry Rules act on it, as without one; the page
   * is then judged again as it is read. It must hold within the time the
   * request gives the page, `timeoutMs` less a tenth kept for reading and
   * rendering, and less the time kept for its Screenshot when it asks for
   * one (`screenshotTimeMs`): otherwise the Fetch fails with `Timeout`, and
   * the Retry Rules try no other attempt, since that time has run out. Only
   * a browser Mode renders the page, so `auto` then uses one, and `http`
   * fails the request with `InvalidRequest`. A PDF is read once its body has
   * arrived, without the condition: its text is never in the page. A page
   * that is no PDF and that a browser Mode could not give the browser, as one
   * of over 72 MiB (see `Meta.mode`), cannot have the condition checked, and
   * fails the request with `InvalidRequest`, in `headless` and `headed` Mode
   * alike, rather than with `Timeout`.
   */
  waitFor: Schema.optionalKey(
    described(
      WaitCondition,
      "A condition to wait for before the page is read; a PDF is read without waiting for it, and http Mode refuses it"
    )
  ),
  /**
   * Input to send to the page, and scripts to run in it, before it is read,
   * in order, up to 50 (see `Action`). They run once the default wait has
   * ended and the page's Verdict is no block, so that a block is judged, and
   * the Retry Rules act on it, as without them; `waitFor`, if given, is then
   * waited for after the last one. After a click, typing, a scroll or a
   * script that takes the page to another document, as a link or a form's
   * submission does, the next action waits for that document's default
   * wait. The page read is the document the actions left, judged with its
   * own status.
   *
   * Every selector, and every script's code, is checked before the page is
   * asked for, and one the browser cannot read fails the request with
   * `InvalidRequest`. The actions run within the time the request gives the
   * page, as `waitFor` does, and one that does not end by then fails the
   * Fetch with `Timeout`; a script still running then is stopped. A page
   * whose renderer crashes while they run ends its attempt at once; the
   * Fetch fails with `NavigationFailed` and `PAGE_CRASHED` once an input
   * action has begun, or when no attempt is left.
   *
   * An action can change something on the site, such as a form sent, so a page
   * whose first input action, a click, typing, a scroll or a script, has begun
   * takes no other attempt, whatever it ends with: the Retry Rules act only on
   * how the page ended before it. A click, typing or scroll begins once its
   * pause with Humanize and its read of the page are done, as the Engine hands
   * it to the driver, which then looks up its element, if any; a script begins
   * as it starts. A page whose renderer crashes before then can still be tried
   * again. A `wait` sends nothing to the site, so a page whose actions so far
   * are waits can still be tried again, as after a renderer's crash. A caller
   * whose action leads to a page that runs a check can end with a `wait` for
   * what the page after it holds. Each page of a request of several URLs, and
   * of a Batch, runs them all in its own Session; a Batch's page that its
   * Engine stopped while fetching, and that another fetches again from the
   * start, runs them again. Only a browser Mode renders the page, so `auto`
   * then uses one, and `http` fails the request with `InvalidRequest`.
   *
   * A PDF's text is read from its body and is never in the page, so a request
   * whose page is a PDF, one Chrome shows or one it would save, fails with
   * `ActionFailed` for its first action, before any runs. Its text is read
   * first, so one whose text cannot be read fails with `InvalidRequest` (see
   * `InvalidRequest`); and a readable one is judged as any page is, so one the
   * site refused fails with `Blocked`. An action may take the page on to a PDF
   * Chrome shows, which is then read as the document the actions left, without
   * `waitFor`; the actions after it act on Chrome's viewer, which holds none
   * of the PDF's text. A PDF Chrome would save leaves the page where it was,
   * as in Chrome.
   *
   * A response the Engine reads whole (see `InvalidRequest`) that is past
   * the body's bound (`maxBodyMiB`) ends the request with `InvalidRequest`.
   * A browser Mode reads some responses as `http` Mode reads one, in place of
   * giving them to the browser (see `Meta.mode`): one within the bound of
   * over 72 MiB, and, as the request's own page, one the browser refused to
   * take back as its first navigation failed. Such a page is still held to
   * the bound on the HTML Content parses (`maxFormatsLength`), so this path
   * serves a PDF, or HTML of at most 33,554,432 characters; one longer fails
   * with `InvalidRequest` before its Verdict. One within it is judged as
   * any page is, so a page the site refused is `Blocked`. Otherwise it ends the
   * actions, and one fails with `ActionFailed`: the one after the action in
   * progress once that action has sent its input, as a click its press; the
   * action in progress, as a `wait`, before then; or, for the request's own
   * page, the first, and none runs. None fails once every action has ended,
   * or the last has sent its input.
   *
   * This is the one place these cases are given; the rest of the contract
   * refers here. The Engine asks the browser to fail each response they
   * name, and the browser may refuse, as it does a response a newer
   * navigation replaced. The request's own page, of over 72 MiB or refused
   * as it was handed back, is read as above whatever the browser answers.
   * For any other, the browser's answer races the page's time and its
   * command's own: the request then ends as above, or goes on as the browser
   * left the page, and the caller does not control which. A later
   * navigation's response that the browser refuses to take back goes on as
   * the browser left the page.
   */
  actions: Schema.optionalKey(
    described(
      Schema.Array(Action).check(
        Schema.isMinLength(1, { message: "Expected an action; leave actions out for none" }),
        Schema.isMaxLength(maxActions, { message: `Expected at most ${maxActions} actions` })
      ),
      "Actions to run on the page, in order, before it is read. http Mode refuses them. A page that is a PDF before the first action fails with action_failed once its text is read; one whose text cannot be read, as a damaged or locked PDF, with invalid_request; and a readable one the site refused fails with blocked, as any refused page does. A PDF Chrome shows, reached by the page during the actions, is read as the page the actions left, and the actions after it run on its viewer; but one the browser cannot be given fails, with action_failed, the first action it keeps from completing, and one past the Engine's bound on a body, 100 MiB unless its settings say otherwise, fails with invalid_request. Each such failure is that page's own: the request's one page, or, of several URLs or a Batch, that page alone"
    )
  ),
  /**
   * Whether input goes at a person's pace (Humanize), as it does unless this is
   * `false`. It counts in the cache's key, and in the bytes of a Batch's
   * stored requests, where each page's request names it, so a Batch at the
   * edge of the queue's limit can now pass it. Each time below is drawn anew
   * within the range in parentheses, around the typical value it names. Most
   * ranges are taken from published measurements and models of how people
   * point and type; the pace of a scroll's notches, and how long Shift is
   * held around its key, which none of them measures, are estimates:
   *
   * - Before each `click`, `type` and `scroll`, a pause of about a second
   *   (0.5 to 2 s), as a person takes before acting. It comes before a
   *   Verdict in one case only: when the first action is one of these, its
   *   pause comes before the attempt first judges the page, so that the
   *   Verdict reads the page that input then reaches; but a page that draws
   *   a CAPTCHA over the viewport while it loads, when the Retry Rules'
   *   next action for a `captcha` is `wait`, is judged first, and as that
   *   block goes on to the wait with no pause, since no input reaches it;
   *   read as anything else, it takes the pause and is judged again. Every
   *   other pause comes after the last Verdict read, so a page that
   *   replaces itself during that pause gets the input under the Verdict
   *   read before it.
   * - The pointer travels from where it is to its point along a slightly
   *   curved path, quick in the middle and slow at each end, in the time a
   *   person's hand takes for that distance and that size of target. A
   *   click lands near the point `click` names, where the browser's hit
   *   test finds a press there would reach the element, and otherwise at
   *   that point, as for an element in a frame. Its button is held about a
   *   tenth of a second (60 to 140 ms).
   * - Typing starts once the hand would have reached the keyboard, about 0.4
   *   seconds after the click (0.3 to 0.5 s), and presses each key a typist's
   *   varying gap after the last, about 0.2 seconds (from 60 ms to three times
   *   the typist's own median gap, itself 150 to 260 ms), holding it about as
   *   long as a person does (70 to 170 ms), so that one key can go down before
   *   the last is up. Shift goes down before its key (30 to 80 ms) and comes
   *   up after it (20 to 60 ms).
   * - A scroll turns the wheel in whole notches, in short bursts of up to 5
   *   notches (40 to 90 ms apart), with a pause between bursts (250 to 600
   *   ms).
   * - A `wait` and a `script` send no input of Humanize's, and are the same
   *   either way: Humanize gives no pace to a script's code, nor to the
   *   events it dispatches.
   *
   * It costs time within what the request gives the page: about 1.7 seconds
   * a click; for typing, a click's time, about 0.4 seconds more, and then 0.2
   * seconds a character; and about 3 seconds for 1,000 pixels of scrolling.
   * A request with many actions needs a longer `timeoutMs`, or
   * `humanize: false`.
   *
   * It also covers a page's dialogs, in a browser Mode, with or without
   * actions, so that every request's dialogs are answered alike: each is
   * answered after a pause of about a second and a half (0.8 to 2.5 s), as a
   * person reads one. In each Session, only the first 3 dialogs wait, for 5
   * seconds at most in all; the last of them can then wait less than its
   * range, once the others have taken most of the 5 seconds. The rest are
   * answered at once, so that a page that opens dialog after dialog cannot
   * spend more than 5 seconds of a Session's time on them.
   *
   * With `false`, input and dialogs' answers go at once, as fast as the page
   * takes them, the pointer jumps to the point a `click` names, and a scroll
   * turns the wheel the distance asked, its last notch cut short, though it
   * can still stop early, as `scroll` says.
   */
  humanize: described(Schema.Boolean, "Whether actions' input, and answers to dialogs, come at a person's pace", {
    default: humanizeByDefault
  }).pipe(
    Schema.withDecodingDefault(Effect.succeed(humanizeByDefault)),
    Schema.withConstructorDefault(Effect.succeed(humanizeByDefault))
  ),
  /**
   * The oldest cached result the request takes, in milliseconds, instead of
   * fetching the page live. Without one, the Engine's own setting, which is 0
   * unless changed: every page is fetched live, and nothing is added to the
   * cache. A stale page is a wrong answer, so caching is the caller's choice.
   *
   * A request with a maximum age above 0 takes the result cached for the
   * same request, one at most, if it is no older, and otherwise fetches the
   * page live and caches the result in its place, if its Verdict is `ok`:
   * never a block, an error or an empty page.
   *
   * A request with a maximum age of 0, a fresh read, takes no cached result.
   * Where a result is cached for the same request, its own result, if its
   * Verdict is `ok`, is cached in place of it, so that the next request that
   * allows a maximum age takes the newer read; a fresh read that fails, is
   * blocked or reads an empty page leaves the cached result as it was. Where
   * none is cached, it caches nothing.
   *
   * Two requests are the same for the cache when they have the same `url`, as
   * the URL Standard parses it, so that `HTTP://Example.com` and
   * `http://example.com/` are one; the same `formats`, in any order; and the
   * same `fullPage`, `mode`, `httpInAuto`, `waitFor`, `actions`, in their
   * order, `humanize`, `country`, `persona` and `referer`, where leaving
   * `referer` out and `null` are two different requests, whose arrivals
   * `referer` describes, and a named one counts as the URL Standard parses
   * it; and the same Screenshot `area`, or no Screenshot. `timeoutMs`,
   * `maxAgeMs`, `retryRules` and `blockedPage` do not count. Results are also
   * kept apart by the Engine's own settings that change them: its browser and
   * screen; where Sessions learn their location; how they leave; the private
   * destinations it lets through, so that a page it no longer lets through is
   * never returned; and the Sites it pins to `http`, so that a page read
   * there under a pin is never returned to a request without `httpInAuto`
   * once the pin is gone.
   *
   * The Engine keeps a cached result for a time of its own, 7 days unless
   * its settings say otherwise (`defaultCacheRetentionMs`), and returns it
   * no longer than that, so a request that allows more takes none older.
   */
  maxAgeMs: Schema.optionalKey(
    described(
      MaxAgeMs,
      "How old, in milliseconds, a cached result may be; 0 for a live load, whose ok result replaces one cached for the same request. Without it, the Engine's own setting, 0 unless changed"
    )
  ),
  /**
   * What to do when an attempt's Verdict is not `ok` (see `RetryRules`):
   * each rule or limit given replaces its default, and the others keep
   * theirs. Every attempt runs within `timeoutMs`.
   */
  retryRules: described(
    RetryRules,
    "What to do when an attempt's Verdict is not ok; each rule left out keeps its default",
    { default: retryRulesByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(retryRulesByDefault)),
    Schema.withConstructorDefault(Effect.sync(() => new RetryRules(retryRulesByDefault)))
  ),
  /**
   * Also the page the site refused, which is never a result, so that a
   * caller can read what the site answered in place of the page; on by
   * default. A Fetch that ends with `Blocked` carries the page of the last
   * attempt the site sent a response to, as `Blocked` says, in the error's
   * `page`, never in `data`, in the request's Formats, with `fullPage` as
   * asked, and with its Screenshot when the request asks for one and one was
   * drawn (see `Blocked.page`). With `false`, `Blocked` carries none, and no
   * Screenshot of the block is drawn. The pages of the attempts before that
   * one are not kept, and nothing of a refused page is cached.
   */
  blockedPage: described(
    Schema.Boolean,
    "Whether a page the site refused is carried in the blocked error, never in data: that of the last attempt the site sent a response to. Its text is what the site answered in place of the page, not the page's content; false leaves it out",
    { default: blockedPageByDefault }
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(blockedPageByDefault)),
    Schema.withConstructorDefault(Effect.succeed(blockedPageByDefault))
  )
}) {}

/**
 * The most elements a page may hold open inside one another as Xrio parses
 * it: 4,096. A page whose elements nest deeper, as a page made of tags it
 * never closes can, fails with `InvalidRequest`, which names the bound.
 * Parsing an element takes time that grows with how many are open around
 * it, in browsers too, so a deeper page would hold the reader for minutes.
 *
 * Xrio parses every page it fetches to read its Verdict, in every Mode and
 * whatever Formats are asked for, so the bound applies to every Fetch. In
 * `http` Mode it applies to the HTML the server sent; in `headless` and
 * `headed`, to the document the browser built, which Chrome's parser builds
 * with no element deeper than 512, placing deeper ones beside their parent,
 * but which the page's scripts can make deeper. It applies too to what a
 * `<noscript>` holds, read as elements from where it sits, though a browser
 * running scripts keeps it as text, and to the page with its shadow roots
 * put where a browser shows them, which can nest far deeper than the markup
 * that holds them.
 *
 * Formats other than `rawHtml` are made from a parse too: in `http` Mode, a
 * page whose `<noscript>` reads otherwise with scripting off is parsed again
 * for them, which can pass the bound after its Verdict was read. A page
 * whose Verdict was a refusal ends `Blocked` all the same: its Formats are
 * made only for the error's page (`blockedPage`), and when they pass the bound, `Blocked`
 * carries no `page` (see `Blocked.page`).
 *
 * So a page of markup nested past the bound fails in `http` Mode and can be
 * read in a browser Mode. A request in `auto` that reads it in `http` Mode,
 * as on a Site whose pages it has read there, fails with it too, since the
 * attempt ends with no Verdict for the Retry Rules to act on. The failure is
 * not cached.
 */
export const maxPageDepth = 4096

/**
 * The most characters one page's Formats may take in a result: 33,554,432,
 * 32 Mi, of the values of its Formats each written as JSON, together, the
 * names and the punctuation of the object that holds them not counted. A
 * page whose Formats would be longer fails with `InvalidRequest`, which
 * names the Format that passed it; asking for fewer Formats may then fit. A
 * page's Formats are not a multiple of its body: a page that names a long
 * base URL once, and many short links or images, has every one of them
 * written in full in `html`, `markdown` and `links`, and a character JSON
 * escapes, such as a control character, takes up to six. The bound is set so
 * that the ten pages of a `FetchUrlsRequest` at the bound, with their `meta`,
 * are still one JavaScript string. A page's Screenshot is not counted.
 *
 * `markdown` is made from the page's main content, or the whole page,
 * written as HTML, which is held to the bound too: a page whose content,
 * written so, is longer fails naming `markdown`, however short its Markdown
 * would be. The page's URLs made absolute are held to it the same
 * way, for every Format but `rawHtml`.
 *
 * It is also the longest HTML page Xrio parses: no Format of an HTML page
 * longer than 33,554,432 characters can be had, whichever are asked for, and
 * such a page fails with `InvalidRequest` before it is parsed; so does a page
 * whose shadow roots, put where a browser shows them and written out, are
 * longer. A page the server sends as text, such as `text/plain` or JSON, is
 * held to it as the document a browser shows it in, in which `&` takes five
 * characters and `<` and `>` four: text of 7,000,000 `&`s is refused, though
 * in `http` Mode its `rawHtml` would take a fifth of the bound. A page whose
 * shown text, which its Verdict is read from as one string normalized as
 * Unicode's NFKC, would be longer than JavaScript holds fails the same way,
 * before its Verdict, and so does a page within the bound that takes more
 * memory to read than Xrio gives a page's reader, as long as the Engine
 * reads pages in its Content workers, as it does by default
 * (`contentWorkers`). None of these failures is tried again by the Retry
 * Rules, since another attempt reads the same page, and none is cached. A
 * page whose Verdict was a refusal ends `Blocked` all the same, not
 * `InvalidRequest`: its Formats are made only for the error's page (`blockedPage`), and when
 * they pass the bound, `Blocked` carries no `page` (see `Blocked.page`).
 *
 * Which bound a caller meets first: a body the Engine reads whole, as every
 * page in `http` Mode, is first held to the body's bound (`maxBodyMiB`, 100
 * MiB by default), counted in bytes, and a page past it is refused before
 * Content is given it, as `InvalidRequest` says, with nothing of it parsed.
 * An HTML page within that bound and longer than 33,554,432 characters is
 * then refused by this one, before it is parsed. So
 * an HTML page longer than 33,554,432 characters meets this bound when its
 * body is within the body's bound, and the body's bound when it is not. In a
 * browser Mode, the document the browser built is held to this bound before
 * it is parsed, and before it is read whole: the browser's answer that gives
 * it is kept no further than the longest that can hold this many
 * characters, as `InvalidRequest` says, so a page whose answer is longer is
 * refused once its answer has ended, none of it kept past that, and one
 * whose answer is within it, and whose HTML is still longer than this
 * bound, once it is read.
 */
export const maxFormatsLength = 33_554_432

/** A page's content and how it was obtained, as each result of one gives them. */
const pageResult = {
  data: described(FetchData, "The page's content in the requested Formats"),
  meta: described(Meta, "How the result was obtained")
}

/**
 * The most elements Xrio's parse of a page of `characters` characters makes
 * from the page's markup: one for each two of them, and 6. A page whose parse
 * passes it is not read, as one past `maxPageDepth` is not: the Fetch fails
 * with `InvalidRequest` naming the bound, not retried and not cached, so
 * `auto` gets the same failure whichever Mode it read the page in. In `http`
 * Mode it fails before its Verdict is read, whatever Formats are asked for.
 *
 * Markup makes at most one element for each three characters, as `<a>`, but
 * for the few the parser adds itself, such as a `<body>` for a page with
 * none, so that only the parser's own copies pass it. A formatting element
 * such as `<b>` that a page leaves open is opened again inside each later
 * block, as the HTML standard's algorithm says and browsers do, so a page of
 * distinct unclosed `<b>`s and small blocks makes elements with the square of
 * its size: 5 million from 64 KiB, a minute to read. Over about 8,900 saved
 * pages of 134 real hosts, no parse made more than 0.077 elements a
 * character, and an empty page makes 3, its `<html>`, `<head>` and `<body>`:
 * the bound is at least twice what each of them made.
 *
 * It counts every element the parse makes, those it drops later included.
 * The formatting elements it would open again are counted before they are
 * made, so a page past the bound never makes them. Otherwise the parse stops
 * in the token that passes the bound, which still finishes: its own element,
 * those the parser adds with it, as a `<tbody>` and a `<tr>` for a `<td>`,
 * and the copies the standard's adoption agency makes of misnested
 * formatting elements for the token, at most 32, for an end tag or for an
 * `<a>` or `<nobr>` that one still open makes it run.
 *
 * What a `<noscript>` holds, read as elements where `maxPageDepth` reads it
 * so, counts against the page's bound, and in `http` Mode a page with a
 * `<noscript>` is held to it as its Formats parse it too, with scripting off,
 * where formatting the `<noscript>` leaves open goes on past it. A page with
 * shadow roots is parsed again once they are in place, and that parse is
 * held to the bound of its own length.
 *
 * The bound applies in every Mode to the markup Xrio parses, which in
 * `headless` and `headed` is the document the browser built, written out, so
 * a page a browser shows can pass it when that markup, parsed again, opens
 * formatting again in each block, as when the page's script put blocks
 * inside formatting elements or a shadow root wraps formatting around a slot.
 */
export const maxPageElements = (characters: number): number => Math.floor(characters / 2) + 6

/**
 * The result of a Fetch of one URL: the page's content in the request's
 * Formats in `data`, and how it was obtained in `meta`.
 */
export const FetchResponse = Schema.Struct({
  ...pageResult
})
export type FetchResponse = typeof FetchResponse.Type

/**
 * Decodes a Fetch of one URL as an interface receives it. A request that
 * names a field a Fetch does not take, at its top or within one of its
 * fields, as a misspelled option or `visibel` in a wait condition, fails with
 * `InvalidRequest` rather than running without it, which would give a
 * result that looks right and is not what was asked for. The message names
 * the first such field, or the first other problem the request has.
 */
export const decodeFetchRequest = Effect.fn("FetchRequest.decode")(requestDecoder(FetchRequest))

// Destructured here, since destructuring straight into an export would export `_url` too.
const { url: _url, ...pageFields } = FetchRequest.fields

/**
 * Every field of a `FetchRequest` but its URL, with the same defaults: what
 * the pages of a `FetchUrlsRequest` share, and those of a Batch but for its
 * Screenshot, which a Batch does not take.
 */
export const fetchOptionFields = pageFields

/** The most URLs one Fetch takes, in a `FetchUrlsRequest`; a Batch takes more. */
export const maxFetchUrls = 10

/**
 * Retrieve up to 10 URLs side by side and return each one's content in the
 * requested Formats, or its error. Each URL is fetched as a Fetch of that URL
 * with this request's other fields would be, in a Fresh Session of its own,
 * and is a request of its Site under the politeness limits, so that the pages
 * of one Site wait for their turns while those of others go on. `timeoutMs`
 * is each page's own time, counted from the request's start, which its wait
 * for a turn counts against, so that the response comes within it, but for
 * the time the cache takes. One page's failure is its own, and leaves the
 * others' results. But what every page shares and none could be fetched
 * with refuses the request as a whole, with `InvalidRequest`, before any
 * page starts: an option the Fetcher cannot carry out, a country no Session
 * can leave from, an operating system no Session can present, headed Mode
 * where a headed Session cannot start, and a referer the browser cannot
 * send. More URLs, or pages that must outlast the Engine stopping, are a
 * Batch's.
 *
 * With `screenshot`, one Screenshot is at most `maxScreenshotLength`
 * characters of base64, and all of a request's together at most
 * `maxScreenshotsLength`, within a response of one JavaScript string: a page
 * past either, or whose Screenshot would take the response past one string,
 * loses it, as they say.
 *
 * Decoding this schema leaves out any other field a request names, so an
 * interface decodes a request with `decodeFetchUrlsRequest`, which refuses it.
 */
export class FetchUrlsRequest extends Schema.Class<FetchUrlsRequest>("FetchUrlsRequest")({
  /** The URLs, each a page of its own, in the order the response gives them; up to 10. */
  urls: described(
    Schema.NonEmptyArray(HttpUrl).check(
      Schema.isMaxLength(maxFetchUrls, { message: `Expected at most ${maxFetchUrls} URLs; a Batch takes more` })
    ),
    `The URLs to fetch, up to ${maxFetchUrls}, each a page of its own and ${httpUrlRule}`
  ),
  ...fetchOptionFields
}) {}

/**
 * Decodes a Fetch of several URLs as an interface receives it, refusing a
 * field it does not take, as `decodeFetchRequest` does; `url` beside `urls`
 * is one, since a request names its pages one way.
 */
export const decodeFetchUrlsRequest = Effect.fn("FetchUrlsRequest.decode")(requestDecoder(FetchUrlsRequest))

/** The URL of a page, as its request gave it. */
const pageUrl = { url: described(HttpUrl, "The page's URL, as its request gave it") }

/**
 * A page of a `FetchUrlsResponse` or a Batch that succeeded: the response a Fetch
 * of its URL alone gives. A `FetchUrlsResponse`'s page with a Screenshot
 * succeeds only when its Screenshot kept the request within the bounds
 * `maxScreenshotsLength` names.
 */
export const SucceededPage = Schema.Struct({
  ...pageUrl,
  status: described(Schema.Literal("succeeded"), "The page was fetched"),
  ...pageResult
})
export type SucceededPage = typeof SucceededPage.Type

/**
 * A page of a `FetchUrlsResponse` or a Batch that failed: the response a
 * Fetch of its URL alone ends with, its error and, once an attempt began, the
 * `meta` beside it (`ErrorBody`), or, for a Batch's page, `internal` with no
 * `meta` when the Engine gave up on it. Of a `FetchUrlsResponse`'s pages, one
 * whose own Fetch succeeded but whose Screenshot would pass the bounds
 * `maxScreenshotsLength` names fails with `InvalidRequest`, its `meta` that
 * Fetch's, none when its result came from the cache; and one the site
 * refused, whose `Blocked.page` would pass them, is that error without the
 * page's Screenshot.
 */
export const FailedPage = Schema.Struct({
  ...pageUrl,
  status: described(Schema.Literal("failed"), "The page ended with an error"),
  ...ErrorBody.fields
}).check(
  metaOnlyAfterAttempts()
)
export type FailedPage = typeof FailedPage.Type

/** A page of a `FetchUrlsResponse` or a Batch that has ended, with its result or its error. */
export const EndedPage = Schema.Union([SucceededPage, FailedPage])
export type EndedPage = typeof EndedPage.Type

/** What a `FetchUrlsRequest` obtained: one page for each of its URLs, in their order. */
export const FetchUrlsData = Schema.Struct({
  pages: described(
    Schema.NonEmptyArray(EndedPage).check(Schema.isMaxLength(maxFetchUrls)),
    "One page for each URL, in their order, each with its result or its error"
  )
})
export type FetchUrlsData = typeof FetchUrlsData.Type

/**
 * The response to a `FetchUrlsRequest`: its pages in `data`, each with its
 * own `meta` or error, and in `meta` the request's id alone, since the
 * request as a whole obtained nothing of its own. One page's failure leaves
 * the response a result.
 */
export const FetchUrlsResponse = Schema.Struct({
  data: described(FetchUrlsData, "The pages"),
  meta: requestMetaAlone
})
export type FetchUrlsResponse = typeof FetchUrlsResponse.Type

/**
 * Decodes a Fetch as the REST API receives one, of one URL or of several:
 * a request that names `urls` as a `FetchUrlsRequest` (`decodeFetchUrlsRequest`),
 * and any other as a `FetchRequest` (`decodeFetchRequest`), so that a refusal
 * names the request's own problem, as `xrio fetch` chooses by how many URLs
 * it was given.
 */
export const decodeFetchBody = (input: unknown): Effect.Effect<FetchRequest | FetchUrlsRequest, InvalidRequest> =>
  typeof input === "object" && input !== null && "urls" in input
    ? decodeFetchUrlsRequest(input)
    : decodeFetchRequest(input)
