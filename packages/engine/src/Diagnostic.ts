// SPDX-License-Identifier: AGPL-3.0-only
import { Meta, Verdict } from "@xrio/contract"
import { Schema } from "effect"

const budget = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 }))

/**
 * Wait budgets for one diagnostic attempt. Zero skips an optional wait.
 * Selector assertions test attachment. Text assertions use the Content
 * module's whole-page text, which can differ from rendered `innerText`.
 */
export class DiagnosticOptions extends Schema.Class<DiagnosticOptions>("DiagnosticOptions")({
  loadTimeoutMs: budget,
  networkIdleTimeoutMs: budget,
  assertionTimeoutMs: budget,
  selector: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String)
}) {}

/**
 * Evidence from one Fresh Session, even when the site's Verdict is a block.
 * The page timing ends at HTML capture, before inspection and screenshot.
 * Session preparation includes the Route and Exit IP check. Owned Fetcher
 * preparation also includes Browser startup. Legacy Layer/Pool callers measure
 * startup separately. Result timings exclude subsequent native cleanup.
 */
export const DiagnosticResult = Schema.Struct({
  url: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  verdict: Verdict,
  html: Schema.String,
  screenshotBase64: Schema.optionalKey(Schema.String),
  session: Meta.fields.session,
  timingsMs: Schema.Struct({ session: Schema.Finite, page: Schema.Finite, total: Schema.Finite }),
  notes: Schema.Array(Schema.String),
  error: Schema.optionalKey(Schema.Struct({
    type: Schema.Literals(["InvalidRequest", "NavigationFailed", "Internal"]),
    message: Schema.String
  }))
})
export type DiagnosticResult = typeof DiagnosticResult.Type
