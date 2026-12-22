// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Context, Effect, Layer, Logger } from "effect"
import { Blocked } from "xrio-contract"
import * as Fetcher from "../src/Fetcher.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { keepingCaptures, type KeptCaptures } from "./Browsers.ts"
import { engineLayer, executablePath, refusingEvery, request, site } from "./Fetchers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser that does not draw Screenshots, or makes
// Sessions slowly. What they share with the other Fetcher files is in
// Fetchers.ts.

/**
 * What this file's browser whose renderer a case crashes on purpose is
 * started with: the file, as the run's ASan results check names it. Under
 * ASan, the capture of that browser's standard error then names the file, and
 * the check accepts the fatal Chromium logs for `Page.crash` from that
 * browser alone, for this file's crash case. Other builds ignore it.
 */
const crashesOnPurpose = { XRIO_ASAN_CRASHES_ON_PURPOSE: "packages/engine/test/FetcherCaptures.integration.test.ts" }

/**
 * An Engine on a browser that keeps its Screenshots as `keeps` says
 * (`keepingCaptures`), with `environment` beside what the browser takes from
 * the Engine, and a Fetch through it of a page of the local site, in
 * Markdown, with its Screenshot, in one attempt.
 */
const keptCaptures = (keeps: KeptCaptures, environment: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function*() {
    const { origin, received } = yield* site
    const browser = yield* keepingCaptures(executablePath ?? "", keeps, environment)
    const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
    const fetcher = Context.get(engine, Fetcher.Fetcher)
    // A path of the local site, or a URL of another.
    const fetchOf = (path: string, fields: Readonly<Record<string, unknown>> = {}) =>
      Effect.flatMap(
        request({
          url: path.startsWith("http") ? path : `${origin}${path}`,
          formats: ["markdown"],
          screenshot: {},
          // One attempt, which the Retry Rules do not act on.
          retryRules: { blocked: [] },
          timeoutMs: 10_000 * timeScale,
          ...fields
        }),
        fetcher.fetch
      )
    /** How many requests the local site has received for `path`. */
    const requestsOf = (path: string) => received.filter(({ line }) => line.startsWith(`GET ${path} `)).length
    return { fetchOf, requestsOf, origin }
  })

/** That `refused` is `Blocked`, of one attempt at a thin 403 that says `text`, with its page and no Screenshot. */
const assertBlockedWithoutImage = (refused: { readonly _tag: string; readonly message: string }, text: string) => {
  const blocked = refused instanceof Blocked ? refused : undefined
  assert.deepStrictEqual(
    [refused._tag, blocked?.verdict, blocked?.status, blocked?.attempts],
    ["Blocked", "blocked", 403, 1],
    refused.message
  )
  assert.include(blocked?.page?.markdown ?? "", text)
  assert.notProperty(blocked?.page, "screenshot")
}

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(NodeServices.layer, { excludeTestServices: true })(
    "and a browser that does not draw Screenshots, or makes Sessions slowly",
    (it) => {
      // The relay is a POSIX script, which Windows does not run.
      const unlessWindows = it.effect.skipIf(process.platform === "win32")

      unlessWindows(
        "ends a refused page whose capture the browser fails Blocked, with its page and no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("fails")
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
            // A fetched page's capture that fails fails its Fetch, as before.
            const fetched = yield* Effect.flip(fetchOf("/screenshot-tall"))
            assert.strictEqual(fetched._tag, "Internal", fetched.message)
          })
      )

      unlessWindows(
        "ends a refused page whose capture is never answered Blocked in its time, with no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("dropsAnswers")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
            // Within the request's time, which the capture alone would have taken all of.
            assert.isBelow(yield* took, 10_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refusal that reloads at each capture Blocked once all three captures are given up",
        () =>
          Effect.gen(function*() {
            // The browser draws each whole page, whose resize event reloads the
            // refusal, and the whole page's answer is dropped: each capture is
            // given up as the reload commits, three in all, which ended the Fetch
            // as internal. Each refusal says which it is, so that the page the
            // Fetch ends with shows the third capture's replacement was judged.
            const { fetchOf } = yield* keptCaptures("dropsWholePageAnswers")
            const refusing = yield* refusingEvery(
              "<script>addEventListener('resize', () => location.reload())</script>"
            )
            const refused = yield* Effect.flip(fetchOf(`${refusing.origin}/`, {
              screenshot: { area: "page" },
              blockedPage: true,
              timeoutMs: 20_000 * timeScale
            }))
            assertBlockedWithoutImage(refused, "Refusal 4")
            assert.strictEqual(refusing.refusals(), 4)
          })
      )

      unlessWindows(
        "holds a refusal whose capture is never answered no longer than the time kept for drawing, however early it came",
        () =>
          Effect.gen(function*() {
            // One attempt with no wait on the block, so the refusal's capture begins long before the page's deadline.
            // Its drawing is bounded from that beginning, not from the deadline, which is most of a minute away.
            const { fetchOf } = yield* keptCaptures("dropsAnswers")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { timeoutMs: 60_000 * timeScale })),
              "Request refused"
            )
            assert.isBelow(yield* took, 10_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refusal that goes on to an ordinary page only after its last capture Blocked, with the last refusal",
        () =>
          Effect.gen(function*() {
            // The refusal loads itself again at the resize event of each of the first two whole-page captures, and at
            // the third's goes on to an ordinary page, which is judged once the captures are spent and was never
            // drawn: the Fetch ends with the refusal before it, as without the refused page, never as an invalid
            // request.
            const { fetchOf, origin, requestsOf } = yield* keptCaptures("dropsWholePageAnswers")
            const refusing = yield* refusingEvery(
              `<script>addEventListener('resize', () => document.querySelector('p').textContent === 'Refusal 3'
                ? location.replace('${origin}/screenshot-moved') : location.reload())</script>`
            )
            const refused = yield* Effect.flip(fetchOf(`${refusing.origin}/`, {
              screenshot: { area: "page" },
              timeoutMs: 20_000 * timeScale
            }))
            assertBlockedWithoutImage(refused, "Refusal 3")
            assert.strictEqual(refusing.refusals(), 3)
            assert.strictEqual(requestsOf("/screenshot-moved"), 1)
          })
      )

      unlessWindows(
        "bounds the capture of a refusal an ordinary page goes on to as the refusal's, and ends Blocked",
        () =>
          Effect.gen(function*() {
            // The ordinary page's whole-page capture fires its resize event, at
            // which it goes on to the refusal, whose capture is never answered:
            // that ended the Fetch as a timeout while only the first document's
            // Verdict set the bound.
            const { fetchOf, requestsOf } = yield* keptCaptures("dropsWholePageAnswers")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-goes-to-refusal", {
                screenshot: { area: "page" },
                blockedPage: true,
                timeoutMs: 20_000 * timeScale
              })),
              "Request refused"
            )
            assert.strictEqual(requestsOf("/screenshot-refusal"), 1)
            assert.isBelow(yield* took, 20_000 * timeScale)
          })
      )

      unlessWindows(
        "returns the page a refusal goes on to during a whole-page capture by default, where without the refused page it ends Blocked",
        () =>
          Effect.gen(function*() {
            // The refusal goes on to an ordinary page at the resize event its whole-page capture fires. With the
            // refused page asked for, as by default, the capture waits for and judges the document that replaced
            // it, and the Fetch ends with that page; without it, the block ends the attempt before any capture. The
            // relay withholds the answer to the refusal's own whole-page capture, which the browser could otherwise
            // give before the next page commits, so that the capture always waits for that page, as it does whenever
            // the page commits first; the next page's capture is answered.
            const { fetchOf, origin, requestsOf } = yield* keptCaptures("dropsFirstWholePageAnswer")
            const { data, meta } = yield* fetchOf("/screenshot-refusal-moves", { screenshot: { area: "page" } })
            assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/screenshot-moved`, "ok", 1])
            assert.strictEqual(data.screenshot?.mediaType, "image/png")
            const left = yield* Effect.flip(
              fetchOf("/screenshot-refusal-moves", { screenshot: { area: "page" }, blockedPage: false })
            )
            assert.deepStrictEqual([left._tag, left._tag === "Blocked" ? left.page : "not blocked"], [
              "Blocked",
              undefined
            ])
            // The page it went on to was asked for once: by the first Fetch alone.
            assert.strictEqual(requestsOf("/screenshot-moved"), 1)
          })
      )

      unlessWindows(
        "ends with the page a refusal goes on to during its capture, not with the refusal",
        () =>
          Effect.gen(function*() {
            // The refusal goes on to an ordinary page at its capture's resize
            // event, whose own capture is never answered: the Fetch ends as that
            // page does, never as the block it replaced.
            const { fetchOf, requestsOf } = yield* keptCaptures("dropsWholePageAnswers")
            const failed = yield* Effect.flip(fetchOf("/screenshot-refusal-moves", {
              screenshot: { area: "page" },
              blockedPage: true
            }))
            assert.strictEqual(failed._tag, "Timeout", failed.message)
            assert.strictEqual(requestsOf("/screenshot-moved"), 1)
          })
      )

      unlessWindows(
        "ends a refused page whose renderer crashes while it is drawn Blocked, with no Screenshot",
        () =>
          Effect.gen(function*() {
            // The relay holds the whole page's answer and crashes the renderer, so
            // that only the crash ends the capture before the end of the time kept
            // for drawing, 18 seconds in.
            const { fetchOf } = yield* keptCaptures("crashes", crashesOnPurpose)
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", {
                screenshot: { area: "page" },
                blockedPage: true,
                timeoutMs: 20_000 * timeScale
              })),
              "Request refused"
            )
            assert.isBelow(yield* took, 12_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refused page whose document check fails while it is drawn Blocked, with no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("failsChecks")
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
          })
      )

      unlessWindows(
        "ends a refused page whose document check is never answered Blocked in its time, with no Screenshot",
        () =>
          Effect.gen(function*() {
            const { fetchOf } = yield* keptCaptures("withholdsChecks")
            const took = yield* Stopwatch.start
            assertBlockedWithoutImage(
              yield* Effect.flip(fetchOf("/screenshot-refusal", { blockedPage: true })),
              "Request refused"
            )
            assert.isBelow(yield* took, 10_000 * timeScale)
          })
      )

      unlessWindows(
        "ends a refusal in http Mode Blocked when the Session for its retry cannot be made in the request's time",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const browser = yield* keepingCaptures(executablePath ?? "", "slowsOpening")
            const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace`, browser }))
            const refusing = yield* refusingEvery()
            // The Retry Rules take a new Session for the refusal, which the
            // relay holds the making of for more than all of the request's
            // time, before the retry's turn starts. A time limit reached while
            // the Fetch is settled on the refusal is `withinTimeLimit`'s, which
            // its own tests drive; every wait before a retry's turn here ends by
            // the page's deadline.
            const messages: Array<string> = []
            const logger = Logger.make((options) => {
              messages.push(String(options.message))
            })
            const timeoutMs = 3_000 * timeScale
            const refused = yield* Effect.flip(
              Context.get(engine, Fetcher.Fetcher).fetch(
                yield* request({ url: `${refusing.origin}/`, mode: "http", timeoutMs })
              )
            ).pipe(Effect.provide(Logger.layer([logger])))
            const blocked = refused instanceof Blocked ? refused : undefined
            assert.deepStrictEqual(
              [refused._tag, blocked?.verdict, blocked?.status, blocked?.attempts, refusing.refusals()],
              ["Blocked", "blocked", 403, 1, 1]
            )
            // The Rules chose a retry, whose Session could not be made in time,
            // so the Fetch ended with the refusal before it.
            assert.include(messages, "The attempt's page was not ok, so the Retry Rules try again")
            assert.include(
              messages,
              "The next attempt's Session could not be prepared, so the Fetch ends without it"
            )
          })
      )
    }
  )
})
