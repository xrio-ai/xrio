// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { Screenshot } from "./Screenshot.ts"

// A page's content has a module of its own because both a result and the
// error `Blocked` carry it, and the module of results imports the errors.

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

/**
 * The content of a fetched page, one field per requested Format: a result's
 * `data`, and the page a site refused, in `Blocked`, when the request asks
 * for it (`FetchRequest.blockedPage`). Its Formats' values, each written as
 * JSON, are at most `maxFormatsLength` characters together.
 */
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
   * Mode, what the server sent, and so whenever `meta.mode` is `http`, as for
   * a page a browser Mode could not be given (see `Meta.mode`). For a PDF, in
   * every Mode, the HTML document Xrio makes of its text, which the other
   * Formats come from.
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
   * The page's Screenshot, when the request asked for one and one was drawn:
   * a result's has one whenever its response showed a page, and a refused
   * page in `Blocked` can be without one (see `Blocked.page`); no Format
   * (see `FetchRequest.screenshot`).
   */
  screenshot: Schema.optionalKey(Screenshot)
})
export type FetchData = typeof FetchData.Type
