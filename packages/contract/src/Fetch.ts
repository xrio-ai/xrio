// SPDX-License-Identifier: MIT
import { Effect, Schema } from "effect"
import { CountryCode, Format, HttpUrl, Mode, PersonaOs, ResolvedMode, Verdict } from "./Common.ts"

/** Retrieve one URL and return its content in the requested Formats. */
export class FetchRequest extends Schema.Class<FetchRequest>("FetchRequest")({
  url: HttpUrl,
  formats: Schema.NonEmptyArray(Format).check(
    Schema.makeFilter((formats) => new Set(formats).size === formats.length ? undefined : "Expected each Format once")
  ).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed(["markdown"] as const))
  ),
  mode: Mode.pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed<Mode>("auto"))),
  /** Where the Exit IP should be. Timezone and language follow it. */
  country: Schema.optionalKey(CountryCode),
  /** Markdown and text of the whole page instead of its main content. */
  fullPage: Schema.Boolean.pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed(false))),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 300_000 })).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed(60_000))
  )
}) {}

/** Facts about a page taken from its markup. */
export const PageMetadata = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  language: Schema.optionalKey(Schema.String),
  canonicalUrl: Schema.optionalKey(Schema.String)
})
export type PageMetadata = typeof PageMetadata.Type

/** The content of a fetched page, one field per requested Format. */
export const FetchData = Schema.Struct({
  /** The URL of the page that was finally loaded, after redirects. */
  url: Schema.String,
  markdown: Schema.optionalKey(Schema.String),
  html: Schema.optionalKey(Schema.String),
  rawHtml: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  links: Schema.optionalKey(Schema.Array(Schema.String)),
  metadata: Schema.optionalKey(PageMetadata)
})
export type FetchData = typeof FetchData.Type

/** How a result was obtained. */
export const Meta = Schema.Struct({
  requestId: Schema.String,
  /** The HTTP status of the site's final response. */
  status: Schema.Int,
  verdict: Verdict,
  mode: ResolvedMode,
  session: Schema.Struct({
    id: Schema.String,
    os: PersonaOs,
    exitCountry: Schema.optionalKey(CountryCode)
  }),
  cached: Schema.Boolean,
  timingsMs: Schema.Struct({ total: Schema.Finite }),
  cost: Schema.Struct({
    /** Bytes received through the proxy for this request. */
    bytes: Schema.Int,
    llmTokens: Schema.Int
  })
})
export type Meta = typeof Meta.Type

export const FetchResponse = Schema.Struct({ data: FetchData, meta: Meta })
export type FetchResponse = typeof FetchResponse.Type
