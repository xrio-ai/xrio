// SPDX-License-Identifier: AGPL-3.0-only
import { Meta, PersonaId, Verdict } from "@xrio/contract"
import { Schema } from "effect"

const budget = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300_000 }))

/**
 * Wait budgets for one diagnostic attempt. Zero skips an optional wait.
 *
 * After a first document the Verdict reads as a block, the attempt waits, as
 * the request's Retry Rules' `wait` lasts, for the page to navigate itself, as
 * a page running a check does once the check passes; the network-idle budget,
 * and the end of the rules' `wait`, then bound the wait for the network of the
 * document it brings, which the attempt reads. A page still a block when an
 * action of the rules could follow waits for its network and its assertion no
 * longer than the rules' `wait`.
 *
 * Selector assertions test attachment. Text assertions use the Content module's
 * whole-page text, which can differ from rendered `innerText`.
 */
export class DiagnosticOptions extends Schema.Class<DiagnosticOptions>("DiagnosticOptions")({
  loadTimeoutMs: budget,
  networkIdleTimeoutMs: budget,
  assertionTimeoutMs: budget,
  selector: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String)
}) {}

/**
 * Evidence from the last attempt's Fresh Session, even when the site's Verdict
 * is a block; the notes say how each attempt before it ended and what the Retry
 * Rules did then, and the last too when the attempt its action began got no
 * turn or no time for its page. The page timing ends at HTML capture, before
 * inspection and screenshot. Session preparation includes every attempt before
 * the last, the Route and Exit IP check, and the wait for the page's turn among
 * its Site's requests under the politeness limits. Browser startup belongs to
 * the Engine Layer's caller and is not included here.
 */
export const DiagnosticResult = Schema.Struct({
  url: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  verdict: Verdict,
  html: Schema.String,
  screenshotBase64: Schema.optionalKey(Schema.String),
  session: Meta.fields.session.mapFields((fields) => ({
    ...fields,
    /**
     * The library ID of the device the Session's Persona was drawn from,
     * among those the host can back; absent when the Session presents the
     * machine. Results that differ by device can be told apart by it.
     */
    personaId: Schema.optionalKey(PersonaId)
  })),
  timingsMs: Schema.Struct({ session: Schema.Finite, page: Schema.Finite, total: Schema.Finite }),
  notes: Schema.Array(Schema.String),
  error: Schema.optionalKey(Schema.Struct({
    type: Schema.Literals(["InvalidRequest", "NavigationFailed", "Internal"]),
    message: Schema.String
  }))
})
export type DiagnosticResult = typeof DiagnosticResult.Type
