// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { described } from "./Field.ts"
import { Screenshot } from "./Screenshot.ts"

// A page's content has a module of its own because both a result and the
// error `Blocked` carry it, and the module of results imports the errors.

/**
 * Facts about a page taken from its markup, or for a PDF, from what the PDF
 * says of itself.
 */
export const PageMetadata = Schema.Struct({
  title: Schema.optionalKey(described(Schema.String, "The page's title")),
  description: Schema.optionalKey(described(Schema.String, "The page's own description of itself")),
  language: Schema.optionalKey(described(Schema.String, "The language the page says it is in")),
  canonicalUrl: Schema.optionalKey(described(Schema.String, "The URL the page names as its canonical one"))
})
export type PageMetadata = typeof PageMetadata.Type

/** What one `script` action returned. */
export const ScriptResult = Schema.Struct({
  /** The action's place in the request's `actions`, from 0, as `ActionFailed`'s `index` counts it. */
  index: described(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    "The script's place among the request's actions, from 0"
  ),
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
  value: Schema.optionalKey(
    described(Schema.Json, "The script's value, as JSON.stringify writes it; none when it writes nothing")
  )
})
export type ScriptResult = typeof ScriptResult.Type

/**
 * The content of a fetched page, one field per requested Format: a result's
 * `data`, and the page a site refused, in `Blocked`, unless the request
 * sets `FetchRequest.blockedPage` to `false`. Its Formats' values, each written as
 * JSON, are at most `maxFormatsLength` characters together.
 */
export const FetchData = Schema.Struct({
  /** The URL of the page that was finally loaded, after redirects. */
  url: described(Schema.String, "The URL of the page that was read, after any redirects"),
  /** The page's main content as Markdown, or the whole page, as `fullPage` says. */
  markdown: Schema.optionalKey(described(Schema.String, "The page's content as Markdown")),
  /**
   * The whole page, without what it never shows (scripts, styles, comments),
   * its URLs absolute. In `http` Mode, where no script runs, it keeps what
   * `<noscript>` holds, as a browser with scripting off shows it, and so do
   * `markdown`, `text` and `links`; in a browser Mode, none of them does,
   * but for a page returned before the browser's read of it ended, from its
   * DOM (see `Meta.mode`): that DOM is read as `http` Mode reads a page, so
   * that it is the read the decision to return it was made on, and keeps
   * what `<noscript>` holds.
   */
  html: Schema.optionalKey(described(Schema.String, "The page's content as cleaned HTML")),
  /**
   * The page's HTML before any cleaning: in a browser Mode, the document as
   * the browser had built it when it was read, the content of shadow roots
   * included, which for a page returned before its load ended is the DOM at
   * that read (see `Meta.mode`); in `http` Mode, what the server sent, and so
   * whenever `meta.mode` is `http`, as for a page a browser Mode could not be
   * given (see `Meta.mode`). For a PDF, in every Mode, the HTML document Xrio
   * makes of its text, which the other Formats come from.
   */
  rawHtml: Schema.optionalKey(described(Schema.String, "The page's HTML as it was read")),
  /** The same content as `markdown`, as plain text. */
  text: Schema.optionalKey(described(Schema.String, "The page's content as plain text")),
  /**
   * The pages the page links to: absolute http and https URLs, without
   * fragments, each once. A PDF's links are not read, so it has none.
   */
  links: Schema.optionalKey(described(Schema.Array(Schema.String), "The absolute URLs the page links to")),
  metadata: Schema.optionalKey(described(PageMetadata, "What the page says of itself")),
  /**
   * What the request's scripts returned (see `Action`), one entry for each
   * `script` action, in the order they ran, when it has any. A result from
   * the cache has those of the load it came from.
   */
  scripts: Schema.optionalKey(
    described(Schema.NonEmptyArray(ScriptResult), "The values of the request's script actions, in their order")
  ),
  /**
   * The page's Screenshot, when the request asked for one and one was drawn:
   * a result's has one whenever its response showed a page, and a refused
   * page in `Blocked` can be without one (see `Blocked.page`); no Format
   * (see `FetchRequest.screenshot`).
   */
  screenshot: Schema.optionalKey(described(Screenshot, "The Screenshot the request asked for"))
})
export type FetchData = typeof FetchData.Type
