// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"

/** The path a `visibilityPage` asks for with its report. */
export const visibilityReportPath = "/visibility-report"

/**
 * A page that samples its own visibility every 50 milliseconds for 3 seconds,
 * and counts the animation frames it gets in its last second, for tests of
 * pages whose windows overlap. Where the browser follows windows' occlusion, as
 * on macOS, a covered window's page turns hidden about a second after it
 * loads. It samples rather than listening for `visibilitychange`, so that what
 * it runs is the same whether or not it turns hidden; a hidden spell that
 * falls wholly between two samples goes unseen.
 *
 * At 3 seconds it gives what it read twice, for a test that reads the page
 * through DevTools and one that reads only what its site was asked:
 * `window.reading` resolves to a `VisibilityReading`, and it asks its own
 * origin for `visibilityReportPath`, by `navigator.sendBeacon`, with a
 * `VisibilityReport` in the query, `page` the number its URL's fragment gives
 * it, which the site never sees.
 */
export const visibilityPage = `<!doctype html><script>
const start = performance.now()
let hidden = false
let frames = 0
setInterval(() => { if (document.visibilityState !== "visible") hidden = true }, 50)
const count = (time) => {
  if (time - start >= 2000) frames++
  requestAnimationFrame(count)
}
requestAnimationFrame(count)
window.reading = new Promise((resolve) => setTimeout(() => {
  const page = location.hash.slice(1)
  navigator.sendBeacon("${visibilityReportPath}?" + new URLSearchParams({ page, hidden: String(hidden), frames: String(frames) }))
  resolve({ hidden, frames })
}, 3000))
</script>`

/** What a `visibilityPage`'s `window.reading` resolves to: whether any sample read it hidden, and its last second's frames. */
export const VisibilityReading = Schema.Struct({ hidden: Schema.Boolean, frames: Schema.Number })

/**
 * The query of a `visibilityPage`'s report, as its site receives it: its
 * number, whether any sample read it hidden, and its last second's frames. A
 * report missing a field, with `hidden` other than `true` or `false`, or with
 * `frames` that is not a finite number, fails to decode rather than reading as
 * visible.
 */
export const VisibilityReport = Schema.Struct({
  page: Schema.String,
  hidden: Schema.Literals(["true", "false"]),
  frames: Schema.FiniteFromString
})
