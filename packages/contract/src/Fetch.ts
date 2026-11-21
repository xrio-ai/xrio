// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { CountryCode, Format, HttpUrl, Mode, PersonaOs, ResolvedMode, Verdict } from "./Common.ts"
import { ErrorReport } from "./Errors.ts"
import { RetryRules } from "./RetryRules.ts"
import { Screenshot, ScreenshotRequest } from "./Screenshot.ts"

// Each default applies when a request is decoded from its wire form, where
// the field may be left out, and when one is constructed in code.
const defaultFormats = Effect.succeed<readonly [Format, ...Array<Format>]>(["markdown"])
const defaultMode = Effect.succeed<Mode>("auto")
const defaultFullPage = Effect.succeed(false)
const defaultTimeoutMs = Effect.succeed(60_000)
// The Retry Rules' defaults, as a request leaves them out and as code makes them.
const defaultRetryRulesEncoded = Effect.succeed({})
const defaultRetryRules = Effect.sync(() => new RetryRules({}))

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
   * The operating system. Without one, a Session presents Windows on Linux
   * in Xrio Browser, and otherwise the machine's own. One the Session cannot
   * present fails the request rather than presenting another.
   */
  os: Schema.optionalKey(PersonaOs)
})
export type PersonaRequest = typeof PersonaRequest.Type

const defaultVisible = Effect.succeed(false)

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
 * - `text`: `text`, as written, case included, within the page's text as the
 *   `text` Format of the whole page has it (`fullPage`). Frames' text is not
 *   read.
 * - `networkQuiet`: none of the requests the page's main document makes, its
 *   subresources and its scripts' requests, in flight for half a second,
 *   where the default wait allows two connections open. The requests of its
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
    type: Schema.Literal("selector"),
    selector: Schema.NonEmptyString,
    visible: Schema.Boolean.pipe(
      Schema.withDecodingDefault(defaultVisible),
      Schema.withConstructorDefault(defaultVisible)
    )
  }),
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.NonEmptyString }),
  Schema.Struct({ type: Schema.Literal("networkQuiet") }),
  Schema.Struct({
    type: Schema.Literal("time"),
    ms: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 }))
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
const FrameSelector = Schema.Union([
  Schema.NonEmptyString,
  Schema.NonEmptyArray(Schema.NonEmptyString).check(
    Schema.isMaxLength(maxFrameDepth, { message: `Expected at most ${maxFrameDepth} frames, one within another` })
  )
])

/**
 * Where an action's element is: the first one `selector`, a CSS selector,
 * matches in the page's document, or, with `frame`, in the document of the
 * first frame `frame` matches there, or of the innermost of the frames it
 * lists. Each frame must be of the page's own site and not sandboxed without
 * `allow-same-origin`. Elements in shadow roots are not searched.
 */
const elementFields = {
  selector: Schema.NonEmptyString,
  frame: Schema.optionalKey(FrameSelector)
}

/** The farthest one scroll goes in each direction, in CSS pixels. */
const scrollDistance = Schema.Int.check(Schema.isBetween({ minimum: -100_000, maximum: 100_000 }))
const defaultDistance = Effect.succeed(0)

/**
 * One step on the page: input, sent as a person's input, which the page reads
 * as trusted events, with no script in the page for it; a wait, which sends
 * nothing; or a script of the caller's, run apart from the page's own
 * scripts, whose own events, as an `element.click()` dispatches, the page
 * reads as untrusted:
 *
 * - `click`: a click with the left mouse button on the element, scrolled into
 *   view first if it is not: at its center when its whole box is on screen,
 *   and otherwise inside the part that is, of the first of its boxes with one,
 *   as for a link that wraps across lines. It lands on whatever the page shows
 *   at that point, as a person's does, an element laid over it included.
 * - `type`: a click on the element as `click` makes, then `text`, a key on the
 *   US keyboard layout, which every Session presents, for each character it
 *   has one for, Shift included; a line break presses Enter, which can submit
 *   the form a field is in, and a tab presses Tab. A run of characters with no
 *   key on that layout, such as `é`, is committed whole, as an input method
 *   commits text, with no key's events.
 * - `scroll`: the mouse wheel, turned in steps, 2,000 pixels a second, `y`
 *   pixels down and `x` right, negative for up and left, with the pointer over
 *   the element `selector` names, or over the viewport's center without one.
 *   It scrolls the first box under the pointer that can scroll, the page's
 *   included; a box at its end stops there.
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
 * element, so a `wait` for it goes before it.
 *
 * A script that throws, or whose promise rejects, fails the Fetch with
 * `ActionFailed`, whose `scriptError` has what it threw, with its stack when
 * it has one, whose line numbers are those of `code`; so does one whose value
 * JSON cannot hold, a cycle, a BigInt, or arrays and objects nested more than
 * 1,000 deep, and one whose value takes more than the bytes a page's scripts
 * may return (`maxScriptBytes`). Code that is no function body, as
 * one with a syntax error, fails the request with `InvalidRequest` before
 * the page is asked for, whose `scriptError` has the browser's
 * `SyntaxError`. `ActionFailed.scriptError` and `InvalidRequest.scriptError`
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
  Schema.Struct({ type: Schema.Literal("click"), ...elementFields }),
  Schema.Struct({ type: Schema.Literal("type"), ...elementFields, text: Schema.NonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    x: scrollDistance.pipe(Schema.withDecodingDefault(defaultDistance), Schema.withConstructorDefault(defaultDistance)),
    y: scrollDistance.pipe(Schema.withDecodingDefault(defaultDistance), Schema.withConstructorDefault(defaultDistance)),
    selector: Schema.optionalKey(Schema.NonEmptyString),
    frame: Schema.optionalKey(FrameSelector)
  }).check(
    Schema.makeFilter((scroll) => scroll.x !== 0 || scroll.y !== 0 ? undefined : "Expected x or y to scroll"),
    Schema.makeFilter((scroll) =>
      scroll.frame === undefined || scroll.selector !== undefined ? undefined : "Expected a selector with the frame"
    )
  ),
  Schema.Struct({ type: Schema.Literal("wait"), for: WaitCondition }),
  Schema.Struct({ type: Schema.Literal("script"), code: Schema.NonEmptyString })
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
 * answered at once: an `alert` with OK, and the question before leaving a
 * page with Leave, so that the page goes on; a `confirm` and a `prompt` with
 * Cancel, so that nothing the page asks is agreed to, and the page reads
 * `false` and `null`. No request answers them otherwise.
 */
export class FetchRequest extends Schema.Class<FetchRequest>("FetchRequest")({
  url: HttpUrl,
  formats: Schema.NonEmptyArray(Format).check(
    Schema.makeFilter((formats) => new Set(formats).size === formats.length ? undefined : "Expected each Format once")
  ).pipe(Schema.withDecodingDefault(defaultFormats), Schema.withConstructorDefault(defaultFormats)),
  mode: Mode.pipe(Schema.withDecodingDefault(defaultMode), Schema.withConstructorDefault(defaultMode)),
  /** Where the Exit IP should be. Timezone and language follow it. */
  country: Schema.optionalKey(CountryCode),
  persona: Schema.optionalKey(PersonaRequest),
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
   * here fails the request.
   *
   * Without one, the Fetch arrives from Google's results as a click on one
   * of them does: under the results page's policy, its `Referer` is
   * `https://www.google.com/`, for an http `url` too. Each Fetch runs in a
   * Fresh Session, so its page is the Session's first visit to the Site. In
   * any browser other than Xrio Browser it sends no referer. With `null`, it
   * arrives from no page and sends no referer, in any browser.
   */
  referer: Schema.optionalKey(Schema.NullOr(HttpUrl)),
  /**
   * Markdown and text of the whole page instead of its main content. A
   * PDF's Markdown and text are of the whole PDF either way, and so are those
   * of a page whose main content is not found, or that is too large or too
   * deep to search: one whose cleaned HTML is more than 5,242,880
   * characters, or whose cleaned tree has an element more than 128 levels
   * deep, counting `<html>` as the first and the elements a `<noscript>`
   * holds. The search's time grows with a page's size, and far faster with
   * how deep it nests; 128 is twice the depth of the deepest of about 8,900
   * real pages measured.
   */
  fullPage: Schema.Boolean.pipe(
    Schema.withDecodingDefault(defaultFullPage),
    Schema.withConstructorDefault(defaultFullPage)
  ),
  /**
   * An image of the page as rendered, beside the Formats, in
   * `data.screenshot`: a PNG of the page's viewport, or of the whole page
   * with `area: "page"` (see `ScreenshotRequest`). It is taken once the page
   * is read, of the same document as the Formats, in time the request keeps
   * for it (`screenshotTimeMs`), and is asked for apart from them because it
   * costs more to make. A page the site refused has one only when the
   * request asks for it `whenBlocked`. In `http` Mode, where nothing
   * renders, a Screenshot fails the request with `InvalidRequest`, and
   * `auto` loads a page asked for one in a browser.
   *
   * A page that goes on to another document while its Screenshot is drawn
   * is waited for, read again and drawn again, in three captures at most.
   * One that goes on during all three fails the request with
   * `InvalidRequest`, which Xrio does not try again: the page did it. A page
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
   * showed no page.
   */
  screenshot: Schema.optionalKey(ScreenshotRequest),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 300_000 })).pipe(
    Schema.withDecodingDefault(defaultTimeoutMs),
    Schema.withConstructorDefault(defaultTimeoutMs)
  ),
  /**
   * When the page is ready to read (see `WaitCondition`). Without one, it is
   * read after the default wait: its `load` event and then its network going
   * quiet as Chrome measures it, at most two connections open for half a
   * second. With one, it is read once the condition holds, checked from the
   * end of the default wait on.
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
   * arrived, without the condition: its text is never in the page.
   */
  waitFor: Schema.optionalKey(WaitCondition),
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
   * whose renderer crashes while they run fails it at once, with
   * `NavigationFailed` and `PAGE_CRASHED`.
   *
   * An action can change something on the site, such as a form sent, so a
   * page whose actions have begun takes no other attempt, whatever it ends
   * with: the Retry Rules act only on how the page ended before them. A
   * caller whose action leads to a page that runs a check can end with a
   * `wait` for what the page after it holds. Each page of a request of
   * several URLs, and of a Batch, runs them all in its own Session; a Batch's
   * page that its Engine stopped while fetching, and that another fetches
   * again from the start, runs them again. Only a browser Mode renders the
   * page, so `auto` then uses one, and `http` fails the request with
   * `InvalidRequest`.
   *
   * A PDF's text is read from its body and is never in the page, so a
   * request whose page is a PDF, one Chrome shows or one it would save,
   * fails with `ActionFailed` for its first action, before any runs. An
   * action may take the page on to a PDF Chrome shows, which is then read as
   * the document the actions left, without `waitFor`; the actions after it
   * act on Chrome's viewer, which holds none of the PDF's text. A PDF Chrome
   * would save leaves the page where it was, as in Chrome.
   */
  actions: Schema.optionalKey(
    Schema.Array(Action).check(
      Schema.isMinLength(1, { message: "Expected an action; leave actions out for none" }),
      Schema.isMaxLength(maxActions, { message: `Expected at most ${maxActions} actions` })
    )
  ),
  /**
   * The oldest cached result the request takes, in milliseconds, instead of
   * fetching the page live. Without one, the Engine's own setting, which is 0
   * unless changed: every page is fetched live, and nothing is cached. A
   * stale page is a wrong answer, so caching is the caller's choice.
   *
   * A request with a maximum age above 0 takes the result cached for the
   * same request, one at most, if it is no older, and otherwise fetches the
   * page live and caches the result in its place, if its Verdict is `ok`:
   * never a block, an error or an empty page.
   *
   * Two requests are the same for the cache when they have the same `url`,
   * as the URL Standard parses it, so that `HTTP://Example.com` and
   * `http://example.com/` are one; the same `formats`, in any order; and the
   * same `fullPage`, `mode`, `waitFor`, `actions`, in their order, `country`,
   * `persona` and `referer`, where leaving `referer` out, which arrives from
   * the default page, and `null`, which arrives from none, differ, and a
   * named one counts as the URL Standard parses it; and the same Screenshot
   * `area`, or no Screenshot, whatever its `whenBlocked`. `timeoutMs`,
   * `maxAgeMs` and `retryRules` do not count. Results are also kept apart by
   * the Engine's own settings that change them: its browser and screen,
   * where Sessions learn their location, how they leave, and the private
   * destinations it lets through, so that a page it no longer lets through
   * is never returned.
   *
   * The Engine keeps a cached result for a time of its own, 7 days unless
   * its settings say otherwise (`defaultCacheRetentionMs`), and returns it
   * no longer than that, so a request that allows more takes none older.
   */
  maxAgeMs: Schema.optionalKey(MaxAgeMs),
  /**
   * What to do when an attempt's Verdict is not `ok` (see `RetryRules`):
   * each rule or limit given replaces its default, and the others keep
   * theirs. Every attempt runs within `timeoutMs`.
   */
  retryRules: RetryRules.pipe(
    Schema.withDecodingDefault(defaultRetryRulesEncoded),
    Schema.withConstructorDefault(defaultRetryRules)
  )
}) {}

/**
 * Facts about a page taken from its markup, or for a PDF, from what the PDF
 * says of itself.
 */
export const PageMetadata = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  language: Schema.optionalKey(Schema.String),
  canonicalUrl: Schema.optionalKey(Schema.String)
})
export type PageMetadata = typeof PageMetadata.Type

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
 * for them, which can pass the bound after its Verdict was read.
 *
 * So a page of markup nested past the bound fails in `http` Mode and can be
 * read in a browser Mode. A request in `auto` that reads it in `http` Mode,
 * as on a Site whose pages it has read there, fails with it too, since the
 * attempt ends with no Verdict for the Retry Rules to act on. The failure is
 * not cached.
 */
export const maxPageDepth = 4096

/** What one `script` action returned. */
export const ScriptResult = Schema.Struct({
  /** The action's place in the request's `actions`, from 0, as `ActionFailed`'s `index` counts it. */
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * Its value, as `JSON.stringify` writes it: `toJSON` is called, a `Date`
   * becomes its text, a `Map` or a `Set` an empty object, `NaN` and the
   * infinities `null`, and `undefined`, a symbol or a function without
   * `toJSON` in an object is left out. None when `JSON.stringify` writes
   * nothing for the script's value, as for none, `undefined`, a symbol, or a
   * function without `toJSON`, and when its document went before its promise
   * settled. Numbers are read as JavaScript's: one the script writes with
   * `JSON.rawJSON` past their precision, such as an integer above 2^53, comes
   * back rounded, and one past their range, such as `1e400`, fails as JSON
   * cannot hold.
   */
  value: Schema.optionalKey(Schema.Json)
})
export type ScriptResult = typeof ScriptResult.Type

/** The content of a fetched page, one field per requested Format. */
export const FetchData = Schema.Struct({
  /** The URL of the page that was finally loaded, after redirects. */
  url: Schema.String,
  /** The page's main content as Markdown, or the whole page, as `fullPage` says. */
  markdown: Schema.optionalKey(Schema.String),
  /**
   * The whole page, without what it never shows (scripts, styles, comments),
   * its URLs absolute. In `http` Mode, where no script runs, it keeps what
   * `<noscript>` holds, as a browser with scripting off shows it, and so do
   * `markdown`, `text` and `links`; in a browser Mode, none of them does.
   */
  html: Schema.optionalKey(Schema.String),
  /**
   * The page's HTML before any cleaning: in a browser Mode, the document as
   * the browser built it, the content of shadow roots included; in `http`
   * Mode, what the server sent. For a PDF, in every Mode, the HTML document
   * Xrio makes of its text, which the other Formats come from.
   */
  rawHtml: Schema.optionalKey(Schema.String),
  /** The same content as `markdown`, as plain text. */
  text: Schema.optionalKey(Schema.String),
  /**
   * The pages the page links to: absolute http and https URLs, without
   * fragments, each once. A PDF's links are not read, so it has none.
   */
  links: Schema.optionalKey(Schema.Array(Schema.String)),
  metadata: Schema.optionalKey(PageMetadata),
  /**
   * What the request's scripts returned (see `Action`), one entry for each
   * `script` action, in the order they ran, when it has any. A result from
   * the cache has those of the load it came from.
   */
  scripts: Schema.optionalKey(Schema.NonEmptyArray(ScriptResult)),
  /**
   * The page's Screenshot, when the request asked for one and the response
   * showed a page; no Format (see `FetchRequest.screenshot`).
   */
  screenshot: Schema.optionalKey(Screenshot)
})
export type FetchData = typeof FetchData.Type

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * What a result cost to obtain. A result from the cache cost nothing, so its
 * counts are 0, as is its price when the Engine has rates.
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
   * then. Once one has finished closing, it still counts up to about 64 KiB
   * of what it held on Linux, and on macOS all of it. A request counts this
   * excess for each of its connections, in one Session or across its
   * attempts.
   */
  bytes: NonNegativeInt,
  /**
   * Browser time, in milliseconds: how long the request's Sessions held a
   * place in the browser, each from when it began preparing, its Exit IP's
   * check included, until it closed, or until the result was made. Summed
   * over every Session the request used, the ones its Retry Rules closed
   * included, in every Mode, since `http` Mode also loads its page in a
   * Session. A wait for the browser itself to start is not counted.
   */
  browserMs: NonNegativeInt,
  /** Tokens of language models the request used. */
  llmTokens: NonNegativeInt,
  /**
   * An estimate of what the request cost, from the rates the Engine was
   * given: one for a gigabyte (1,000,000,000 bytes) of its Proxy Source's
   * traffic, applied to `bytes`, and one for an hour of browser time,
   * applied to `browserMs`, in whatever currency the rates are in. A rate the
   * Engine was not given counts nothing. When Sessions go Direct, through no
   * Proxy Source, the rate for traffic prices none of their bytes, though it
   * still gives a price. Without either rate, there is no price.
   */
  price: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type Cost = typeof Cost.Type

/** How a result was obtained. */
export const Meta = Schema.Struct({
  requestId: Schema.String,
  /** The HTTP status of the site's final response. */
  status: Schema.Int,
  verdict: Verdict,
  /**
   * The Mode of the attempt that gave the result, which in `auto` may be a
   * later one than the first, after the Retry Rules' `escalate`.
   */
  mode: ResolvedMode,
  /** The Session of the attempt that gave the result. */
  session: Schema.Struct({
    id: Schema.String,
    os: PersonaOs,
    exitCountry: Schema.optionalKey(CountryCode)
  }),
  /** Whether the result came from the cache, rather than from loading the page now. */
  cached: Schema.Boolean,
  /**
   * With `cached`, how long ago the page was loaded, in milliseconds. A
   * cached result's `status`, `verdict`, `mode` and `session` are those of
   * that load, as are its `attempts`, and its `cost` is 0, since nothing was
   * loaded for it.
   */
  ageMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /**
   * How many attempts the result took, the first included (see `RetryRules`).
   * A cached result keeps those of the load it came from.
   */
  attempts: Schema.Int,
  timingsMs: Schema.Struct({ total: Schema.Finite }),
  cost: Cost
})
export type Meta = typeof Meta.Type

export const FetchResponse = Schema.Struct({ data: FetchData, meta: Meta })
export type FetchResponse = typeof FetchResponse.Type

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
 * others' results. More URLs, or pages that must outlast the Engine
 * stopping, are a Batch's.
 *
 * With `screenshot: { area: "page" }`, one response can be very large:
 * each of up to ten images can be as large as `ScreenshotRequest.area`
 * says, about 269 MB of base64 at most, so up to about 2.7 GB in all, more
 * than one JavaScript string holds. An interface that serves this
 * combination, which none does yet, must bound the response or refuse it.
 */
export class FetchUrlsRequest extends Schema.Class<FetchUrlsRequest>("FetchUrlsRequest")({
  /** The URLs, each a page of its own, in the order the response gives them; up to 10. */
  urls: Schema.NonEmptyArray(HttpUrl).check(
    Schema.isMaxLength(maxFetchUrls, { message: `Expected at most ${maxFetchUrls} URLs; a Batch takes more` })
  ),
  ...fetchOptionFields
}) {}

/** The URL of a page, as its request gave it. */
const pageUrl = { url: HttpUrl }

/**
 * A page of a `FetchUrlsResponse` or a Batch that succeeded: the response a Fetch
 * of its URL alone gives.
 */
export const SucceededPage = Schema.Struct({
  ...pageUrl,
  status: Schema.Literal("succeeded"),
  data: FetchData,
  meta: Meta
})
export type SucceededPage = typeof SucceededPage.Type

/**
 * A page of a `FetchUrlsResponse` or a Batch that failed: the error a Fetch of its
 * URL alone ends with, as every interface reports it, or, for a Batch's
 * page, `internal` when the Engine gave up on it.
 */
export const FailedPage = Schema.Struct({ ...pageUrl, status: Schema.Literal("failed"), error: ErrorReport })
export type FailedPage = typeof FailedPage.Type

/** A page of a `FetchUrlsResponse` or a Batch that has ended, with its result or its error. */
export const EndedPage = Schema.Union([SucceededPage, FailedPage])
export type EndedPage = typeof EndedPage.Type

/** The response to a `FetchUrlsRequest`: one page for each of its URLs, in their order. */
export const FetchUrlsResponse = Schema.Struct({
  pages: Schema.NonEmptyArray(EndedPage).check(Schema.isMaxLength(maxFetchUrls))
})
export type FetchUrlsResponse = typeof FetchUrlsResponse.Type
