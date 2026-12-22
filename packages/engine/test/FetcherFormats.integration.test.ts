// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Context, Effect, Layer, Option, Result, Schema } from "effect"
import { createServer } from "node:http"
import {
  FetchData,
  FetchUrlsRequest,
  maxScreenshotLength,
  maxScreenshotSize,
  maxScreenshotsLength
} from "xrio-contract"
import * as Cost from "../src/Cost.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks } from "../src/Playbook.ts"
import * as EngineScreenshot from "../src/Screenshot.ts"
import * as Site from "../src/Site.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { makeBlockSite } from "./BlockSite.ts"
import { holdingWholePageCaptures } from "./Browsers.ts"
import {
  assertShows,
  engineLayer,
  executablePath,
  fetcherDiagnose,
  fetcherLayer,
  fetchPath,
  LocalSite,
  onePixel,
  refusingEvery,
  refusingFirst,
  request,
  shapeOf,
  site,
  tallestDrawn,
  tallPage,
  viewportIn
} from "./Fetchers.ts"
import { listen } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of the Formats and the Screenshot a Fetch
// returns, its cache, and the refused page it carries. What they share with
// the other Fetcher files is in Fetchers.ts.

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect("warns of a page that shows little but its frame, in its Verdict's place nothing, and of a page with its content nothing", () =>
        Effect.gen(function*() {
          const shell = yield* fetchPath("/app-shell")
          assert.strictEqual(shell.meta.verdict, "ok")
          assert.deepStrictEqual(shell.meta.warnings, ["frameOnly"])
          const article = yield* fetchPath("/article")
          assert.strictEqual(article.meta.verdict, "ok")
          assert.notProperty(article.meta, "warnings")
        }))

      it.effect("warns of a main content that leaves out most of what stands under the page's heading, and not of the whole page", () =>
        Effect.gen(function*() {
          for (const mode of ["http", "headless"] as const) {
            const { data, meta } = yield* fetchPath("/storm-lantern", { mode })
            assert.strictEqual(meta.verdict, "ok", mode)
            assert.notInclude(data.markdown ?? "", "henhouse", mode)
            assert.deepStrictEqual(meta.warnings, ["headingContentLeftOut"], mode)
          }
          const whole = yield* fetchPath("/storm-lantern", { mode: "headless", fullPage: true })
          assert.include(whole.data.markdown ?? "", "henhouse")
          assert.notProperty(whole.meta, "warnings")
        }))

      it.effect("warns of no frame on a short document that is no HTML page, read in http Mode or in a browser", () =>
        Effect.gen(function*() {
          for (const path of ["/note.xml", "/label.svg"]) {
            for (const mode of ["http", "headless"] as const) {
              const { meta } = yield* fetchPath(path, { mode })
              assert.notProperty(meta, "warnings", `${path} in ${mode}`)
            }
          }
          // A page a frame fills is read from the frame's document, here plain text, which has no frame either.
          const framed = yield* fetchPath("/framed-notice")
          assert.include(framed.data.markdown ?? "", "Closed for maintenance")
          assert.notProperty(framed.meta, "warnings")
        }))

      it.effect("fetches a page's main content, and says how it was obtained", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const { data, meta } = yield* fetchPath("/article")
          assert.strictEqual(data.url, `${origin}/article`)
          assert.match(data.markdown ?? "", /^# Rivers of Europe/)
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(Object.keys(data).toSorted(), ["markdown", "url"])
          assert.match(meta.requestId, /^[\da-f-]{36}$/)
          assert.match(meta.session.id, /^[\da-f]{16}$/)
          assert.deepStrictEqual(
            [
              meta.status,
              meta.verdict,
              meta.mode,
              meta.cached,
              meta.attempts,
              meta.session.exitCountry
            ],
            [200, "ok", "headless", false, 1, "DE"]
          )
          // Its traffic and browser time, and no other count, nor a price, with no rates to give one.
          assert.deepStrictEqual(Object.keys(meta.cost).toSorted(), ["browserMs", "bytes"])
          assert.isAbove(meta.cost.bytes, data.markdown?.length ?? 0)
          assert.isAbove(meta.timingsMs.total, 0)
          // One Session, opened and read within the Fetch.
          assert.isAbove(meta.cost.browserMs, 0)
          assert.isAtMost(meta.cost.browserMs, meta.timingsMs.total)
        }))

      it.effect("prices a Direct result's browser time alone under the Engine's rates, and a cached one at 0", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const rates = { perGigabyte: 8, perBrowserHour: 0.09 }
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, rates }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const cacheable = yield* request({ url: `${origin}/article`, maxAgeMs: 60_000 })
          const live = yield* fetcher.fetch(cacheable)
          const { price, ...counts } = live.meta.cost
          // Its bytes went through no Proxy Source, so the rate for a gigabyte prices none of them.
          assert.isAbove(counts.bytes, 0)
          assert.isAbove(price ?? 0, 0)
          assert.strictEqual(
            price,
            Cost.priced(counts, rates, { direct: true }).price
          )
          const cached = yield* fetcher.fetch(cacheable)
          assert.isTrue(cached.meta.cached)
          assert.strictEqual(cached.meta.cost.price, 0)
          // With the rate for a gigabyte alone, a Direct result's price is 0, which shows the rate was read.
          const trafficOnly = yield* Layer.build(
            engineLayer({ echoEndpoint: `${origin}/trace`, rates: { perGigabyte: 8 } })
          )
          const { meta } = yield* Context.get(trafficOnly, Fetcher.Fetcher).fetch(cacheable)
          assert.isAbove(meta.cost.bytes, 0)
          assert.strictEqual(meta.cost.price, 0)
        }))

      it.effect("returns a page cached within the request's maximum age without loading it, and only an ok one", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const requestsFor = (path: string) => received.filter(({ line }) => line.startsWith(`GET ${path} `)).length
          const live = yield* fetchPath("/cached", { maxAgeMs: 60_000 })
          // A cached result is no attempt at its Site, so its Playbook learns nothing from it.
          const playbooks = yield* Playbooks
          const local = Site.Site.make("127.0.0.1")
          const learned = yield* playbooks.show(local)
          const cached = yield* fetchPath("/cached", { maxAgeMs: 60_000 })
          assert.deepStrictEqual(yield* playbooks.show(local), learned)
          assert.strictEqual(requestsFor("/cached"), 1)
          assert.isFalse(live.meta.cached)
          assert.isTrue(cached.meta.cached)
          assert.isAtLeast(cached.meta.ageMs ?? -1, 0)
          assert.isBelow(cached.meta.ageMs ?? Infinity, 30_000)
          assert.deepStrictEqual(cached.data, live.data)
          assert.deepStrictEqual(cached.meta.session, live.meta.session)
          assert.deepStrictEqual([cached.meta.cost.bytes, cached.meta.cost.browserMs], [0, 0])
          assert.notStrictEqual(cached.meta.requestId, live.meta.requestId)
          // Without a maximum age, the Engine's is 0: the page loads live.
          assert.isFalse((yield* fetchPath("/cached")).meta.cached)
          assert.strictEqual(requestsFor("/cached"), 2)

          // One attempt each, with no rule after a refusal, so that each Fetch is one request.
          for (let attempt = 0; attempt < 2; attempt++) {
            const error = yield* Effect.flip(
              fetchPath("/cached-refusal", { maxAgeMs: 60_000, retryRules: { blocked: [] } })
            )
            assert.strictEqual(error._tag, "Blocked", error.message)
          }
          assert.strictEqual(requestsFor("/cached-refusal"), 2)
        }))

      it.effect("takes the request id it is given", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article` }), { requestId: "req-1" })
          assert.strictEqual(meta.requestId, "req-1")
        }))

      it.effect("returns the Formats asked for, and only those", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const { data } = yield* fetchPath("/article", { formats: ["links", "metadata"] })
          assert.deepStrictEqual(data.links, [`${origin}/sources`])
          assert.deepStrictEqual(data.metadata, { title: "Rivers", description: "About rivers" })
          assert.deepStrictEqual(Object.keys(data).toSorted(), ["links", "metadata", "url"])
        }))

      it.effect(
        "fails a page whose HTML, as the browser built it, is longer than Xrio parses, and reads the next",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* LocalSite
            const refusal = (path: string) =>
              `The HTML of ${origin}${path}, as the browser built it, is longer than Xrio parses (33,554,432 characters), so no Format of it can be made`
            // Past the bound when first read, for its Verdict and Formats.
            const built = yield* Effect.flip(fetchPath("/builds", { mode: "headless", timeoutMs: 60_000 * timeScale }))
            assert.deepStrictEqual([built._tag, built.message], ["InvalidRequest", refusal("/builds")])
            // Within it when first read, and past it at a later check of a wait for text it never shows: read whole,
            // the check would be refused by Content instead, with Content's own message.
            const waited = yield* Effect.flip(fetchPath("/grows", {
              mode: "headless",
              timeoutMs: 60_000 * timeScale,
              waitFor: { type: "text", text: "never shown" }
            }))
            assert.deepStrictEqual([waited._tag, waited.message], ["InvalidRequest", refusal("/grows")])
            const next = yield* fetchPath("/screenshot-tall", { mode: "headless", formats: ["text"] })
            assert.strictEqual(next.meta.verdict, "ok")
          }),
        { timeout: 300_000 }
      )

      it.effect(
        "records a diagnosis's assertion of text on a page longer than Xrio parses as an invalid request, at the check",
        () =>
          Effect.gen(function*() {
            // The page grows after its first capture, during the wait for its assertion's text, which it never
            // shows: read whole, the check would be refused by Content, with Content's own message. The browser takes
            // seconds to write so long an answer, so the assertion has 30 s.
            const { origin } = yield* LocalSite
            const result = yield* fetcherDiagnose(
              `${origin}/grows`,
              { text: "never shown", assertionTimeoutMs: 30_000 * timeScale },
              { timeoutMs: 90_000 * timeScale }
            )
            assert.deepStrictEqual(result.error, {
              type: "InvalidRequest",
              message:
                "The page's HTML, as the browser built it, is longer than Xrio parses (33,554,432 characters), so no Format of it can be made"
            })
            assert.notInclude(result.notes, "assertion did not appear within the wait")
          }),
        { timeout: 300_000 }
      )

      it.effect(
        "leaves a refusal asked for Blocked, without its Screenshot, when it goes on as drawn to a page longer than Xrio parses",
        () =>
          Effect.gen(function*() {
            const refused = yield* Effect.flip(fetchPath("/refusal-grows", {
              mode: "headless",
              blockedPage: true,
              screenshot: { area: "page" },
              retryRules: { blocked: [] },
              timeoutMs: 60_000 * timeScale
            }))
            assert.strictEqual(refused._tag, "Blocked", refused.message)
            const refusedPage = refused._tag === "Blocked" ? refused.page : undefined
            assert.include(refusedPage?.markdown ?? "", "Access denied")
            assert.notProperty(refusedPage, "screenshot")
          }),
        { timeout: 300_000 }
      )

      it.effect("fails a Fetch whose Screenshot is longer than one may be, and keeps one within it", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const tooLong = yield* Effect.flip(fetchPath("/screenshot-noise-tall", {
            screenshot: { area: "page" },
            timeoutMs: 60_000 * timeScale
          }))
          assert.deepStrictEqual([tooLong._tag, tooLong.message], [
            "InvalidRequest",
            `The Screenshot of ${origin}/screenshot-noise-tall is longer than 67,108,864 characters of base64, the most one Screenshot may take`
          ])
          const kept = yield* fetchPath("/screenshot-noise", {
            screenshot: { area: "page" },
            timeoutMs: 60_000 * timeScale
          })
          const length = kept.data.screenshot?.data.length ?? 0
          assert.isAbove(length, 32 * 1024 * 1024)
          assert.isAtMost(length, maxScreenshotLength)
        }))

      it.effect(
        "leaves a refusal asked for Blocked, without its Screenshot, when its Screenshot is longer than one may be",
        () =>
          Effect.gen(function*() {
            const refused = yield* Effect.flip(fetchPath("/screenshot-noise-refusal", {
              screenshot: { area: "page" },
              blockedPage: true,
              retryRules: { blocked: [] },
              timeoutMs: 60_000 * timeScale
            }))
            assert.strictEqual(refused._tag, "Blocked", refused.message)
            const refusedPage = refused._tag === "Blocked" ? refused.page : undefined
            assert.isDefined(refusedPage)
            assert.notProperty(refusedPage, "screenshot")
          }),
        { timeout: 300_000 }
      )

      it.effect("fails the pages of a request of several URLs whose Screenshots would take it past their bound together", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          // Two of about 58 million characters each, past 100,663,296 with the second: the same page twice, each
          // its own Fetch.
          const urls = [1, 2].map(() => `${origin}/screenshot-noise`)
          const { data: { pages } } = yield* fetcher.fetchUrls(
            Schema.decodeUnknownSync(FetchUrlsRequest)({
              urls,
              screenshot: { area: "page" },
              timeoutMs: 60_000 * timeScale
            })
          )
          const lengths = pages.map((one) => one.status === "succeeded" ? one.data.screenshot?.data.length ?? 0 : 0)
          assert.deepStrictEqual(pages.map((one) => one.status), ["succeeded", "failed"])
          assert.isAtMost(lengths.reduce((total, length) => total + length, 0), maxScreenshotsLength)
          const refused = pages[1]
          assert.deepStrictEqual(refused?.status === "failed" ? [refused.error.type, refused.error.message] : [], [
            "invalid_request",
            `The Screenshot of ${origin}/screenshot-noise would take this request's Screenshots past 100,663,296 characters of base64 together, the most one request's may take`
          ])
          // Its own Fetch ran, and its meta says how.
          assert.strictEqual(refused?.status === "failed" ? refused.meta?.mode : undefined, "headless")
        }))

      it.effect("returns a PNG of the viewport, the Session's window's size, or of the whole page, its height, as asked", () =>
        Effect.gen(function*() {
          const fields = { formats: ["text"], fullPage: true }
          // Each Fetch is a Fresh Session, which may present another Persona,
          // so each image is checked against what its own page read.
          assertShows(yield* fetchPath("/screenshot-tall", { ...fields, screenshot: {} }), (read) => [
            read.width,
            read.height
          ])
          assertShows(
            yield* fetchPath("/screenshot-tall", { ...fields, screenshot: { area: "page" } }),
            // Drawn with its scroll bar hidden, at the viewport's whole width.
            (read) => [read.width, 3_000],
            true
          )
          // A Screenshot is no Format: asked for none, a result has none.
          assert.notProperty((yield* fetchPath("/screenshot-tall", fields)).data, "screenshot")
        }))

      it.effect("cuts a whole page at the contract's height in the image's own pixels, at any device pixel ratio", () =>
        Effect.gen(function*() {
          // 40,000 CSS pixels tall. At a fractional ratio, the driver's first
          // image can come out a few pixels past or short of the cut, and is
          // captured again, at most a pixel short.
          const fetched = yield* fetchPath("/screenshot-very-tall", {
            formats: ["text"],
            fullPage: true,
            screenshot: { area: "page" }
          })
          const read = viewportIn(fetched.data.text)
          const shown = shapeOf(fetched.data.screenshot)
          assert.deepStrictEqual(shown?.header, { width: shown?.width, height: shown?.height })
          // Within one CSS pixel, as `assertShows` says why.
          assert.closeTo((shown?.width ?? 0) / read.ratio, read.width, 1)
          assert.isAtMost(shown?.height ?? Infinity, maxScreenshotSize.height)
          assert.isAtLeast(shown?.height ?? 0, maxScreenshotSize.height - 1)
        }))

      it.effect("returns the Formats and the Screenshot of one document when the page moves on during the capture", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-moves", {
            formats: ["metadata", "text"],
            fullPage: true,
            screenshot: { area: "page" }
          })
          // Whether the new document commits before the capture ends is a
          // race; either way the result is one document's.
          const title = fetched.data.metadata?.title
          const read = viewportIn(fetched.data.text)
          const height = (fetched.data.screenshot?.height ?? 0) / read.ratio
          const pageHeight = title === "Moved" ? 2_000 : 3_000
          assert.include(["Moved", "First"], title)
          // As tall as the page, or taller by as much as it was drawn wider, as `assertShows` says.
          assert.isAtLeast(height, pageHeight - 1)
          assert.isAtMost(height, tallestDrawn(pageHeight, read))
          assert.strictEqual(fetched.data.url.endsWith("/screenshot-moved"), title === "Moved")
        }))

      it.effect("waits for the request's condition on a document that replaced the page during the capture", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-moves-ready", {
            formats: ["metadata", "text"],
            fullPage: true,
            waitFor: { type: "selector", selector: "#ready" },
            screenshot: { area: "page" }
          })
          // Whether the second document commits before the capture ends is a
          // race; either way the result is one document's, read once its
          // condition held.
          const title = fetched.data.metadata?.title
          assert.include(["First", "Moved"], title)
          assert.include(fetched.data.text, title === "Moved" ? "Ready late" : "Ready at once")
        }))

      it.effect("takes the Screenshot once the request's wait condition holds, of the page as it then stands", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-grows", {
            formats: ["text"],
            fullPage: true,
            waitFor: { type: "selector", selector: "#grown" },
            screenshot: { area: "page" }
          })
          // 5,000 CSS pixels tall once grown, as `assertShows` allows for a whole page.
          assertShows(fetched, (read) => [read.width, 5_000], true)
        }))

      it.effect("takes the Screenshot of the page the request's actions left", () =>
        Effect.gen(function*() {
          const fetched = yield* fetchPath("/screenshot-acts", {
            formats: ["text"],
            actions: [{ type: "click", selector: "#grow" }],
            screenshot: { area: "page" }
          })
          // 5,000 CSS pixels tall once the click has grown it, as `assertShows` allows for a whole page.
          assertShows(fetched, (read) => [read.width, 5_000], true)
        }))

      it.effect("runs the request's actions on a page that replaced a block during its capture, then takes it", () =>
        Effect.gen(function*() {
          const result = yield* Effect.result(fetchPath("/screenshot-refusal-acts", {
            formats: ["text"],
            actions: [{ type: "click", selector: "#grow" }],
            screenshot: { area: "page" },
            blockedPage: true,
            retryRules: { blocked: [] }
          }))
          // Whether the next page commits before the capture ends is a race; a
          // Fetch that ended on the block ran no actions.
          if (Result.isSuccess(result)) {
            assert.isTrue(result.success.data.url.endsWith("/screenshot-acts"), result.success.data.url)
            // Grown to 5,000 CSS pixels by the click, as `assertShows` allows for a whole page.
            assertShows(result.success, (read) => [read.width, 5_000], true)
          } else {
            assert.strictEqual(result.failure._tag, "Blocked")
          }
        }))

      it.effect("refuses a Screenshot in http Mode before it requests anything", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const error = yield* Effect.flip(fetchPath("/screenshot-tall-held", { mode: "http", screenshot: {} }))
          assert.strictEqual(error._tag, "InvalidRequest")
          assert.include(error.message, "http Mode")
          assert.isFalse(received.some(({ line }) => line.startsWith("GET /screenshot-tall-held ")))
        }))

      it.effect("carries a refused page's Screenshot in Blocked's page by default, and none with blockedPage false", () =>
        Effect.gen(function*() {
          // One attempt, so that each Fetch is one request of the page.
          const fields = { retryRules: { blocked: [] }, timeoutMs: 10_000 * timeScale, screenshot: {} }
          const unasked = yield* Effect.flip(fetchPath("/screenshot-refusal", { ...fields, blockedPage: false }))
          assert.strictEqual(unasked._tag, "Blocked")
          assert.notProperty(unasked, "page")
          const asked = yield* Effect.flip(fetchPath("/screenshot-refusal", fields))
          assert.strictEqual(asked._tag, "Blocked")
          const blocked = asked._tag === "Blocked" ? asked : undefined
          const captured = shapeOf(blocked?.page?.screenshot)
          assert.strictEqual(captured?.mediaType, "image/png")
          assert.deepStrictEqual(captured?.header, { width: captured?.width, height: captured?.height })
          assert.deepStrictEqual([blocked?.status, blocked?.attempts], [403, 1])
        }))

      it.effect("carries a refused page in Blocked, in the request's Formats, by default, and none with blockedPage false, in both Modes", () =>
        Effect.gen(function*() {
          for (const mode of ["http", "headless"] as const) {
            // One attempt, so that each Fetch is one request of the page.
            const fields = { mode, formats: ["markdown", "rawHtml", "links"], retryRules: { blocked: [] } }
            const unasked = yield* Effect.flip(fetchPath("/screenshot-refusal", { ...fields, blockedPage: false }))
            assert.strictEqual(unasked._tag, "Blocked", mode)
            assert.notProperty(unasked, "page", mode)
            const asked = yield* Effect.flip(fetchPath("/screenshot-refusal", fields))
            const blocked = asked._tag === "Blocked" ? asked : undefined
            assert.deepStrictEqual([blocked?.verdict, blocked?.status, blocked?.attempts], ["blocked", 403, 1], mode)
            const refusedPage = blocked?.page
            assert.isTrue(refusedPage?.url.endsWith("/screenshot-refusal"), mode)
            assert.include(refusedPage?.markdown ?? "", "Request refused", mode)
            assert.include(refusedPage?.rawHtml ?? "", "<h1>Request refused</h1>", mode)
            assert.deepStrictEqual(refusedPage?.links, [], mode)
            // Only the Formats asked for, and no Screenshot unless asked.
            assert.sameMembers(Object.keys(refusedPage ?? {}), ["url", "markdown", "rawHtml", "links"], mode)
          }
        }))

      it.effect("carries the last attempt's refused page, not an earlier one's", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const refusing = yield* refusingEvery()
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${refusing.origin}/`,
              mode: "headless",
              blockedPage: true,
              retryRules: { blocked: ["new-session"] }
            })
          ))
          const blocked = refused._tag === "Blocked" ? refused : undefined
          assert.isAtLeast(blocked?.attempts ?? 0, 2, refused.message)
          assert.strictEqual(blocked?.attempts, refusing.refusals())
          assert.include(blocked?.page?.markdown ?? "", `Refusal ${refusing.refusals()}`)
          assert.notInclude(blocked?.page?.markdown ?? "", "Refusal 1")
        }))

      it.effect("carries the site's own content from under a CAPTCHA drawn over it, which is captcha", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeBlockSite
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/captcha-over-the-page`,
              mode: "headless",
              blockedPage: true,
              // A block is waited for until its time is up, so the page has less than the default.
              timeoutMs: 10_000 * timeScale,
              retryRules: { maxAttempts: 1 }
            })
          ))
          const blocked = refused._tag === "Blocked" ? refused : undefined
          assert.deepStrictEqual([blocked?.verdict, blocked?.status], ["captcha", 200], refused.message)
          assert.include(blocked?.page?.markdown ?? "", "old stone bridges")
        }))

      it.effect("carries no page of a refusal in http Mode whose response is no page, such as an image", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const refusing = yield* refusingFirst(onePixel, "image/png")
          const refused = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${refusing.origin}/`,
              mode: "http",
              formats: ["html", "rawHtml"],
              blockedPage: true,
              retryRules: { blocked: [] }
            })
          ))
          const blocked = refused._tag === "Blocked" ? refused : undefined
          assert.deepStrictEqual([blocked?.status, refusing.statuses], [403, [403]], refused.message)
          assert.notProperty(blocked, "page")
        }))

      it.effect("never keeps a refused page in the cache, whose next request fetches the page again", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const refusing = yield* refusingEvery()
          const asked = yield* request({
            url: `${refusing.origin}/`,
            mode: "headless",
            maxAgeMs: 60_000,
            blockedPage: true,
            retryRules: { blocked: [] }
          })
          for (const refusal of [1, 2]) {
            const refused = yield* Effect.flip(fetcher.fetch(asked))
            const markdown = refused._tag === "Blocked" ? refused.page?.markdown ?? "" : ""
            assert.include(markdown, `Refusal ${refusal}`, refused.message)
          }
          assert.strictEqual(refusing.refusals(), 2)
        }))

      it.effect("draws a refused page's whole page in the time kept for it, after a wait on the block to the page's deadline", () =>
        Effect.gen(function*() {
          const timeoutMs = 10_000 * timeScale
          // Half of `timeoutMs`, which is less than a whole page's time kept.
          const keptMs = EngineScreenshot.timeKept({ timeoutMs, screenshot: { area: "page" } })
          const deadlineMs = timeoutMs * 0.9 - keptMs
          const took = yield* Stopwatch.start
          // A rule that waits on a block, with no action after it, waits until
          // the page's deadline, as the default rules end.
          const refused = yield* Effect.flip(fetchPath("/screenshot-refusal", {
            screenshot: { area: "page" },
            blockedPage: true,
            retryRules: { blocked: ["wait"] },
            timeoutMs
          }))
          const tookMs = yield* took
          assert.strictEqual(refused._tag, "Blocked", refused.message)
          const captured = shapeOf(refused._tag === "Blocked" ? refused.page?.screenshot : undefined)
          assert.strictEqual(captured?.mediaType, "image/png")
          // The wait ended at the deadline, which leaves the time kept to draw
          // the page in; without it, the wait would end at nine tenths.
          assert.isAtLeast(tookMs, deadlineMs - 500)
          assert.isBelow(tookMs, deadlineMs + keptMs / 2)
        }))

      it.effect("takes each page's Screenshot in a Fetch of several URLs, a refused one's in its error's page when asked", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const asked = (fields: Readonly<Record<string, unknown>>) =>
            Schema.decodeUnknownEffect(FetchUrlsRequest)({
              urls: [`${origin}/screenshot-tall`, `${origin}/screenshot-refusal`],
              screenshot: {},
              blockedPage: true,
              // One attempt, so that the refusal is one request.
              retryRules: { blocked: [] },
              timeoutMs: 10_000 * timeScale,
              ...fields
            })
          const [shown, refused] = (yield* fetcher.fetchUrls(yield* asked({}))).data.pages
          assert.strictEqual(shown?.status === "succeeded" ? shown.data.screenshot?.mediaType : undefined, "image/png")
          const details = refused?.status === "failed" ? refused.error.details : undefined
          assert.strictEqual(refused?.status === "failed" ? refused.error.type : undefined, "blocked")
          // An error's details are the wire's; the page among them decodes as a result's content.
          const refusedPage = Option.getOrUndefined(Schema.decodeUnknownOption(FetchData)(details?.["page"]))
          assert.include(refusedPage?.markdown ?? "", "Request refused")
          assert.strictEqual(refusedPage?.screenshot?.mediaType, "image/png")
          // How the refused page's Fetch ran, beside its error.
          assert.strictEqual(refused?.status === "failed" ? refused.meta?.attempts : undefined, 1)
          // In http Mode each page fails as the request does, before anything is requested, so with no meta.
          const held = (yield* fetcher.fetchUrls(yield* asked({ mode: "http" }))).data.pages
          assert.deepStrictEqual(
            held.map((each) => each.status === "failed" ? [each.error.type, each.meta] : [each.status]),
            [["invalid_request", undefined], ["invalid_request", undefined]]
          )
        }))
    }
  )

  layer(NodeServices.layer, { excludeTestServices: true })(
    "and a browser that answers a whole-page capture after its page goes on",
    (it) => {
      // The relay is a POSIX script, which Windows does not run.
      it.effect.skipIf(process.platform === "win32")(
        "refuses a whole page of a page that loads another document at each capture's resize, but not its viewport",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            // A capture is kept when the page is still on the document it drew
            // once the capture is done, which a capture the browser answers
            // before the page's reload commits can be. The browser here answers
            // each only once the reload has come, so that each Fetch gives up
            // its three captures, as it would were each reload quicker.
            const browser = yield* holdingWholePageCaptures(executablePath ?? "")
            const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
            const fetcher = Context.get(engine, Fetcher.Fetcher)
            const fetchReloads = (screenshot: Readonly<Record<string, unknown>>) =>
              Effect.flatMap(
                request({ url: `${origin}/screenshot-reloads`, formats: ["metadata"], screenshot }),
                fetcher.fetch
              )
            const whole = yield* Effect.flip(fetchReloads({ area: "page" }))
            assert.strictEqual(whole._tag, "InvalidRequest")
            assert.include(whole.message, "drawing the whole page fires a resize event at it")
            // The viewport fires no event, so the same page has one.
            const { data } = yield* fetchReloads({})
            assert.deepStrictEqual([data.metadata?.title, data.screenshot?.mediaType], ["Reloads", "image/png"])
          })
      )

      it.effect.skipIf(process.platform === "win32")(
        "ends an ordinary page whose three captures are given up InvalidRequest at once with blockedPage too",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const browser = yield* holdingWholePageCaptures(executablePath ?? "")
            const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
            // A page that reloads at each capture's resize, and whose fourth
            // document, the one that replaced the third capture's, keeps four
            // requests open that are never answered, more than the two that
            // Chrome's network quiet allows, so that its network never goes
            // quiet. Only a refused page waits for that document; an
            // ordinary one waiting would end at the page's deadline, 24
            // seconds in, rather than once its three captures are given up.
            const reloading = createServer((incoming, response) => {
              if (incoming.url?.startsWith("/never") === true) return
              if (incoming.url !== "/") {
                response.writeHead(404).end()
                return
              }
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              response.end(
                tallPage(3_000).replace(
                  "<title>Tall</title>",
                  "<title>Reloads</title><script>"
                    + "const loads = Number(sessionStorage.getItem('loads') ?? 0) + 1;"
                    + "sessionStorage.setItem('loads', String(loads));"
                    + "if (loads > 3) addEventListener('load', () => { for (let i = 0; i < 4; i++) fetch('/never?' + i) });"
                    + "addEventListener('resize', () => location.reload())</script>"
                )
              )
            })
            const url = `http://127.0.0.1:${yield* listen(reloading, new Set())}/`
            const took = yield* Stopwatch.start
            const refused = yield* Effect.flip(
              Context.get(engine, Fetcher.Fetcher).fetch(
                yield* request({
                  url,
                  formats: ["metadata"],
                  screenshot: { area: "page" },
                  blockedPage: true,
                  timeoutMs: 40_000 * timeScale
                })
              )
            )
            assert.strictEqual(refused._tag, "InvalidRequest", refused.message)
            assert.include(refused.message, "drawing the whole page fires a resize event at it")
            assert.isBelow(yield* took, 15_000 * timeScale)
          })
      )
    }
  )
})
