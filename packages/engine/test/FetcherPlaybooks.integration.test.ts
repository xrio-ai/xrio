// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser } from "@xrio-ai/driver"
import { Clock, Context, Effect, Fiber, FileSystem, Layer, Result } from "effect"
import { TestClock } from "effect/testing"
import { createServer } from "node:http"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks, type PlaybookSettingsInput } from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { page } from "./BlockSite.ts"
import { headedOutOfSight, recordingLaunches } from "./Browsers.ts"
import {
  assertShows,
  berlinDatabase,
  engineLayer,
  executablePath,
  fetcherDiagnose,
  fetcherLayer,
  fetchPath,
  LocalSite,
  onePixel,
  paragraph,
  refusingFirst,
  request,
  site,
  waitsOf
} from "./Fetchers.ts"
import { listen, makeStalledSite, type Received, unusedPort } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"
import { steppingBack } from "./WallClock.ts"

// The Fetcher's tests with a browser of what the Playbooks learn and choose,
// the probes of http, and headed Sessions. What they share with the other
// Fetcher files is in Fetchers.ts.

/** The notes of a diagnosis on the attempts before its last, which the Retry Rules acted on. */
const retried = (notes: ReadonlyArray<string>) => notes.filter((note) => note.startsWith("attempt "))

/** The cookie header, in lower case, each request the site received for `path` carried, in order. */
const cookiesOf = (received: ReadonlyArray<Received>, path: string) =>
  received.filter(({ line }) => line.startsWith(`GET ${path} `)).map(({ headers }) =>
    headers.map((header) => header.toLowerCase()).find((header) => header.startsWith("cookie:"))
  )

/** How a Fetch ended: `ok` for a response, whatever its Verdict, or its error's tag. */
const ended = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "ok" }))

/**
 * What `sent` requests were, every header with its value, but for which of
 * the two paths they asked for. The browser's own request for the Exit IP
 * check page's favicon is left out: it is the browser's and not the Engine's,
 * and it comes once that page has loaded, so whether it falls among one
 * Fetch's requests, the next one's or neither is a matter of timing.
 */
const shape = (sent: ReadonlyArray<Received>) =>
  sent.filter(({ line }) => !line.startsWith("GET /favicon.ico ")).map(({ headers, line }) => ({
    line: line.replace(/^GET \/playbook-(empty|full) /, "GET /playbook "),
    headers
  }))

// Sites only these tests' Playbooks know, which no request may name.
const knownOnlyToPlaybooks = ["pinned-only.example", "learned-only.example"]

/**
 * The Fetcher and the Playbooks of an Engine on the local site, with
 * `playbooks`, whose browser records the arguments of each launch.
 */
const headedEngine = (playbooks: PlaybookSettingsInput = {}) =>
  Effect.gen(function*() {
    const { origin, received } = yield* site
    const recording = yield* recordingLaunches(executablePath ?? "")
    const engine = yield* Layer.build(
      engineLayer({ echoEndpoint: `${origin}/trace`, browser: recording.path, playbooks })
    )
    // Whether each launch was headless, and whether it was on its own X server.
    const launched = Effect.map(
      recording.launches,
      (launches) => launches.map((launch) => [launch.includes("--headless"), launch.includes("--ozone-platform=x11")])
    )
    return {
      fetcher: Context.get(engine, Fetcher.Fetcher),
      playbooks: Context.get(engine, Playbooks),
      origin,
      received,
      launched
    }
  })

/** The Mode, Verdict and attempts of a Fetch of the local site's article, with these `fields`. */
const articleModeOf = (fields: Readonly<Record<string, unknown>>) =>
  Effect.map(fetchPath("/article", fields), ({ meta }) => [meta.mode, meta.verdict, meta.attempts])

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  const playbookEngine = fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
    playbooks: { pinnedModes: { "pinned-only.example": "http" } }
  })
  layer(playbookEngine, { excludeTestServices: true })("and its Playbooks", (it) => {
    it.effect("teaches the Site's Playbook how each attempt in http Mode ended, under http", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const fetcher = yield* Fetcher.Fetcher
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const outcomes = [
          yield* ended(fetchPath("/article", { mode: "http" })),
          yield* ended(fetchPath("/diagnostic-refusal", { mode: "http" })),
          yield* ended(fetcher.fetch(yield* request({ url: `http://127.0.0.1:${unusedPort}/`, mode: "http" }))),
          // A response that is no page tells nothing of the Site.
          yield* ended(fetchPath("/held-image", { mode: "http" }))
        ]
        assert.deepStrictEqual(outcomes, ["ok", "Blocked", "NavigationFailed", "InvalidRequest"])
        const playbook = yield* playbooks.show(local)
        // Each of the refusal's six attempts, the default limit, in a new
        // Session each, is one of its own; a page that could not be loaded
        // takes no new exit, as Sessions go Direct.
        assert.deepStrictEqual(playbook.modes, { http: { attempts: 8, succeeded: 1, successRate: 1 / 8 } })
      }))

    it.effect("counts a page in http that shows almost nothing as no success there, though its Verdict is ok, and in headless by its Verdict", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const shell = yield* fetchPath("/shell", { mode: "http", formats: ["text"] })
        assert.strictEqual(shell.meta.verdict, "ok")
        assert.strictEqual(shell.data.text, "Loading")
        // The article shows more than 500 characters, and JSON, which every Mode shows as its text, counts by its Verdict.
        assert.strictEqual((yield* fetchPath("/article", { mode: "http" })).meta.verdict, "ok")
        assert.strictEqual((yield* fetchPath("/held-json", { mode: "http" })).meta.verdict, "ok")
        // In a browser its script builds its content, and a page as short as the shell would count there too.
        assert.strictEqual((yield* fetchPath("/shell", { mode: "headless" })).meta.verdict, "ok")
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 3, succeeded: 2, successRate: 2 / 3 },
          headless: { attempts: 1, succeeded: 1, successRate: 1 }
        })
      }))

    it.effect("teaches the Site's Playbook how each attempt ended, and how long a check took to clear", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        const stalled = yield* makeStalledSite("x")
        const stallTimeout = Effect.gen(function*() {
          yield* TestClock.setTime(yield* TestClock.withLive(Clock.currentTimeMillis))
          const timeoutMs = 3_000
          const options = yield* request({ url: stalled.origin, timeoutMs })
          const fetch = yield* Effect.forkChild(ended(fetcher.fetch(options)))
          // A timeout during Session preparation would never reach the page.
          while (stalled.requests() === 0) {
            assert.isUndefined(fetch.pollUnsafe(), "Fetch ended before asking for the stalled page")
            yield* TestClock.withLive(Effect.sleep("10 millis"))
          }
          yield* TestClock.adjust(timeoutMs)
          return yield* Fiber.join(fetch)
        }).pipe(Effect.provide(TestClock.layer()))
        const outcomes = [
          // ok, empty and ok after a check that passed, in a frame of another site. The empty page is waited on
          // and taken again in a new Session, so it counts twice.
          yield* ended(fetchPath("/article")),
          yield* ended(fetchPath("/blank", { retryRules: { waitMs: 1_000 } })),
          yield* ended(fetchPath("/diagnostic-challenge")),
          // The refusal gets 10 s for the time reading the page keeps after it. Its
          // wait, 15 s by default, outlasts that time, so the refusal takes one
          // attempt; scaled with it, so that the longer time under ASan leaves
          // no room for a second.
          yield* ended(fetchPath("/diagnostic-refusal", {
            timeoutMs: 10_000 * timeScale,
            retryRules: { waitMs: 15_000 * timeScale }
          })),
          yield* ended(fetcher.fetch(yield* request({ url: `http://127.0.0.1:${unusedPort}/` }))),
          // Neither a file to download nor a TLS handshake that failed before any
          // request was sent tells anything of the Site.
          yield* ended(fetchPath("/data.csv")),
          yield* ended(fetcher.fetch(yield* request({ url: `${origin.replace("http:", "https:")}/article` }))),
          // Run the stalled Fetch last because its test clock can advance the Site's next turn.
          yield* stallTimeout
        ]
        assert.deepStrictEqual(outcomes, [
          "ok",
          "ok",
          "ok",
          "Blocked",
          "NavigationFailed",
          "InvalidRequest",
          "NavigationFailed",
          "Timeout"
        ])
        const playbook = yield* playbooks.show(local)
        assert.deepStrictEqual(playbook.modes, { headless: { attempts: 7, succeeded: 2, successRate: 2 / 7 } })
        // The check's frame passes 1.5 seconds after it loads, part of which
        // went before the Verdict first read the refusal.
        assert.strictEqual(playbook.checks?.cleared, 1)
        assert.isAbove(playbook.checks?.longestMs ?? 0, 0)
        assert.isBelow(playbook.checks?.longestMs ?? Infinity, 30_000 * timeScale)
      }).pipe(
        // Keep the test clock's Site state out of the Engine shared by the other cases.
        Effect.provide(playbookEngine, { local: true })
      ))

    it.effect("teaches the Site's Playbook how long a check took to clear, though the wall clock steps back meanwhile", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const live = yield* Clock.Clock
        const took = yield* Stopwatch.start
        // The check's frame passes 1.5 seconds after it loads, and the page then asks for the one it
        // replaces itself with. The step comes then: after the Verdict read the check as a block, and
        // before the page it brings is judged.
        const before = received.length
        const replaced = () => received.slice(before).some(({ line }) => line.startsWith("GET /diagnostic-final "))
        const { meta } = yield* fetchPath("/diagnostic-challenge").pipe(
          Effect.provideService(Clock.Clock, steppingBack(live, replaced))
        )
        assert.isTrue(replaced())
        const tookMs = yield* took
        assert.strictEqual(meta.verdict, "ok")
        const { checks } = yield* playbooks.show(local)
        assert.strictEqual(checks?.cleared, 1)
        assert.isAbove(checks?.longestMs ?? 0, 0)
        assert.isAtMost(checks?.longestMs ?? Infinity, tookMs)
      }))

    it.effect("teaches the Site's Playbook how long a check took to clear, without the caller's wait after it", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        // The check's frame passes 1.5 seconds after it loads; the caller then waits longer.
        const callerWaitMs = 5_000 * timeScale
        const { meta } = yield* fetchPath("/diagnostic-challenge", {
          waitFor: { type: "time", ms: callerWaitMs },
          timeoutMs: 60_000 * timeScale
        })
        assert.strictEqual(meta.verdict, "ok")
        const { checks } = yield* playbooks.show(local)
        assert.strictEqual(checks?.cleared, 1)
        assert.isBelow(checks?.longestMs ?? Infinity, callerWaitMs)
      }))

    it.effect("teaches the Site's Playbook how long a check took to clear, without the wait on the page it led to", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        // The check passes 3 s after it loads and leads to a page its script fills 3 s after that one loads.
        const { value: { meta }, waits } = yield* waitsOf(() =>
          fetchPath("/check-then-filled-late", { retryRules: { maxAttempts: 1 } })
        )
        assert.strictEqual(meta.verdict, "ok")
        const [check, content] = waits.map(({ waitedMs }) => Number(waitedMs))
        assert.isAbove(content ?? 0, 1_000)
        const { checks } = yield* playbooks.show(local)
        assert.strictEqual(checks?.cleared, 1)
        // Timed to the page that replaced the check, as first judged: the check's wait and a little more, never the
        // wait on that page's content.
        assert.isBelow(checks?.longestMs ?? Infinity, (check ?? 0) + 1_000)
        yield* playbooks.reset(local)
      }))

    it.effect("teaches the Playbook a block's clearance without the wait on the page it led to during its capture", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        // No rule's wait after the block, so that it clears only by moving on during its capture, to a page its script
        // fills 3 s after it loads.
        const { value: { data, meta }, waits } = yield* waitsOf(() =>
          fetchPath("/screenshot-refusal-moves-to-filled-late", {
            screenshot: { area: "page" },
            blockedPage: true,
            retryRules: { blocked: [], maxAttempts: 1 }
          })
        )
        assert.strictEqual(meta.verdict, "ok")
        assert.include(data.markdown ?? "", "Rivers of Europe")
        const content = waits.find(({ verdict }) => verdict === "empty")
        assert.isAbove(Number(content?.["waitedMs"]), 1_000)
        const { checks } = yield* playbooks.show(local)
        assert.strictEqual(checks?.cleared, 1)
        // Timed to the page that replaced the block, as first judged, never the wait on that page's content.
        assert.isBelow(checks?.longestMs ?? Infinity, Number(content?.["waitedMs"]))
        yield* playbooks.reset(local)
      }))

    it.effect("teaches the Playbook a block's clearance without the caller's wait, when it cleared during its capture", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const callerWaitMs = 5_000 * timeScale
        // No rule's wait after the block, so that it clears only by moving on during its capture.
        const result = yield* Effect.result(fetchPath("/screenshot-refusal-moves", {
          screenshot: { area: "page" },
          blockedPage: true,
          waitFor: { type: "time", ms: callerWaitMs },
          retryRules: { blocked: [] },
          timeoutMs: 60_000 * timeScale
        }))
        // Whether the next page commits before the capture ends is a race; a
        // Fetch that ended on the block has no clearance to learn.
        if (Result.isSuccess(result)) {
          const { checks } = yield* playbooks.show(local)
          assert.strictEqual(checks?.cleared, 1)
          assert.isBelow(checks?.longestMs ?? Infinity, callerWaitMs)
        } else {
          assert.strictEqual(result.failure._tag, "Blocked")
        }
      }))

    it.effect("teaches the Playbook a block's clearance without the caller's wait, when the page went on twice during its captures", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const callerWaitMs = 5_000 * timeScale
        // The first page after the block clears it; the second, which comes
        // after the caller's wait on the first, must not time it again.
        const result = yield* Effect.result(fetchPath("/screenshot-refusal-moves-twice", {
          screenshot: { area: "page" },
          blockedPage: true,
          waitFor: { type: "time", ms: callerWaitMs },
          retryRules: { blocked: [] },
          timeoutMs: 60_000 * timeScale
        }))
        // Whether the next page commits before the capture ends is a race; a
        // Fetch that ended on the block has no clearance to learn.
        if (Result.isSuccess(result)) {
          const { checks } = yield* playbooks.show(local)
          assert.strictEqual(checks?.cleared, 1)
          assert.isBelow(checks?.longestMs ?? Infinity, callerWaitMs)
        } else {
          assert.strictEqual(result.failure._tag, "Blocked")
        }
      }))

    it.effect("starts a request in auto with httpInAuto in headless until 18 of its Site's latest 20 http attempts succeeded, then in http, and one without it in headless", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const optedIn = { httpInAuto: true }
        assert.deepStrictEqual(yield* articleModeOf(optedIn), ["headless", "ok", 1])
        for (let attempt = 0; attempt < 17; attempt++) {
          yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
        }
        assert.deepStrictEqual(yield* articleModeOf(optedIn), ["headless", "ok", 1])
        yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
        assert.deepStrictEqual(yield* articleModeOf(optedIn), ["http", "ok", 1])
        // Without it, whatever the Site's Playbook learned of http.
        assert.deepStrictEqual(yield* articleModeOf({}), ["headless", "ok", 1])
        assert.deepStrictEqual(yield* articleModeOf({ httpInAuto: false }), ["headless", "ok", 1])
        yield* playbooks.reset(local)
      }))

    it.effect("loads a request in auto that asks for a Screenshot in headless, where its Site's Playbook starts in http", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        for (let attempt = 0; attempt < 20; attempt++) {
          yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
        }
        assert.strictEqual((yield* fetchPath("/screenshot-tall", { httpInAuto: true })).meta.mode, "http")
        const fetched = yield* fetchPath("/screenshot-tall", { httpInAuto: true, screenshot: {} })
        assert.deepStrictEqual([fetched.meta.mode, fetched.meta.verdict, fetched.meta.attempts], ["headless", "ok", 1])
        assert.strictEqual(fetched.data.screenshot?.mediaType, "image/png")
        yield* playbooks.reset(local)
      }))

    it.effect("never escalates a request that names its Mode", () =>
      Effect.gen(function*() {
        const { meta } = yield* fetchPath("/written-by-script", { mode: "http" })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["http", "empty", 1])
      }))

    it.effect("teaches the Site's Playbook nothing of a PDF with no text, which every Mode reads alike, and a PDF with text as a page", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        for (const mode of ["http", "headless"] as const) {
          // Its own Verdict on its attempt's line, though the Retry Rules leave it out of theirs.
          const scan = yield* waitsOf(() => fetchPath("/scan.pdf", { mode }))
          assert.strictEqual(scan.value.meta.verdict, "empty", mode)
          assert.deepInclude(scan.attempts.at(-1), { attempt: 1, verdict: "empty" }, mode)
          // Nor is it waited on, as a page its scripts may fill is: its text is in its body.
          assert.deepStrictEqual(scan.waits, [], mode)
        }
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {})
        assert.strictEqual((yield* fetchPath("/report.pdf", { mode: "http" })).meta.verdict, "ok")
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 1, succeeded: 1, successRate: 1 }
        })
        yield* playbooks.reset(local)
      }))

    it.effect("sends the same requests, naming no Site of a Playbook, whatever the Playbooks hold", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { origin, received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        // The requests of one Fetch, the Exit IP check's among them.
        const sentFor = (path: string) =>
          Effect.gen(function*() {
            const before = received.length
            // Letting auto read the page in http, so that the Playbook is read to choose where it starts.
            yield* fetchPath(path, { httpInAuto: true })
            return received.slice(before)
          })
        yield* playbooks.reset(local)
        const empty = yield* sentFor("/playbook-empty")
        for (const known of [local, ...knownOnlyToPlaybooks.map((name) => Site.Site.make(name))]) {
          for (const verdict of ["ok", "blocked", "challenge"] as const) {
            yield* playbooks.record({ site: known, mode: "http", verdict })
            yield* playbooks.record({ site: known, mode: "headless", verdict, clearedAfterMs: 4_321 })
          }
        }
        assert.strictEqual((yield* playbooks.show(Site.Site.make("pinned-only.example"))).pinnedMode, "http")
        const full = yield* sentFor("/playbook-full")
        // The same requests, with the same headers and values in the same order: only the path differs.
        assert.deepStrictEqual(shape(full), shape(empty))
        // Without the site's own address, whose port the system chose and may hold the Playbooks' digits.
        const written = JSON.stringify(full).replaceAll(new URL(origin).host, "")
        for (const name of knownOnlyToPlaybooks) assert.notInclude(written, name)
        assert.notInclude(written, "4321")
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { playbooks: { probeShare: 1 } }), {
    excludeTestServices: true
  })("and a probe of http in every request in auto that lets it", (it) => {
    it.effect("probes no http in a request in auto without httpInAuto, on a new Site and on one whose Playbook learned http", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        const sent = () => received.filter(({ line }) => line.startsWith("GET /written-by-script-unprobed ")).length
        yield* playbooks.reset(local)
        for (const learned of [false, true]) {
          if (learned) {
            for (let attempt = 0; attempt < 20; attempt++) {
              yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
            }
          }
          const before = sent()
          // A page http reads as empty: a probe of http would escalate it, in two attempts.
          const { meta } = yield* fetchPath("/written-by-script-unprobed")
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, sent() - before], ["headless", "ok", 1, 1])
        }
        // It taught the Playbook nothing of http.
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 20, succeeded: 20, successRate: 1 },
          headless: { attempts: 2, succeeded: 2, successRate: 1 }
        })
        yield* playbooks.reset(local)
      }))

    it.effect("escalates a page http reads as empty to headless in the same Session, and says it came from headless", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        yield* playbooks.reset(local)
        const { data, meta } = yield* fetchPath("/written-by-script", { httpInAuto: true })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["headless", "ok", 2])
        assert.include(data.markdown ?? "", "old stone bridges")
        // The headless attempt carried the cookie the http attempt's response set.
        assert.deepStrictEqual(cookiesOf(received, "/written-by-script"), [undefined, "cookie: visited=1"])
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 1, succeeded: 0, successRate: 0 },
          headless: { attempts: 1, succeeded: 1, successRate: 1 }
        })
      }))

    it.effect("escalates a page http reads as a failure to headless under the default rules, where Sessions go Direct", () =>
      Effect.gen(function*() {
        const playbooks = yield* Playbooks
        const { received } = yield* LocalSite
        const local = Site.Site.make("127.0.0.1")
        const sent = () => received.filter(({ line }) => line.startsWith("GET /question-written-by-script ")).length
        yield* playbooks.reset(local)
        const before = sent()
        // Sessions go Direct here, so the rule's new exit cannot run, and the page escalates at once.
        const { data, meta } = yield* fetchPath("/question-written-by-script", { httpInAuto: true })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, sent() - before], ["headless", "ok", 2, 2])
        assert.include(data.markdown ?? "", "flow into the Black Sea")
        assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
          http: { attempts: 1, succeeded: 0, successRate: 0 },
          headless: { attempts: 1, succeeded: 1, successRate: 1 }
        })
        yield* playbooks.reset(local)
      }))

    it.effect("escalates a refused page to headless in a new Session, after a new Session in http by default", () =>
      Effect.gen(function*() {
        // A rule that escalates at once: a new Session, which never had the refusal's cookie.
        const escalating = yield* refusingFirst()
        const fetcher = yield* Fetcher.Fetcher
        const { meta } = yield* fetcher.fetch(
          yield* request({ url: `${escalating.origin}/`, httpInAuto: true, retryRules: { blocked: ["escalate"] } })
        )
        assert.deepStrictEqual(
          [meta.mode, meta.verdict, meta.attempts, escalating.statuses, escalating.cookies],
          ["headless", "ok", 2, [403, 200], [undefined, undefined]]
        )
        // The default rule takes a new Session first, in which http loads the page.
        const byDefault = yield* refusingFirst()
        const loaded = yield* fetcher.fetch(yield* request({ url: `${byDefault.origin}/`, httpInAuto: true }))
        assert.deepStrictEqual(
          [loaded.meta.mode, loaded.meta.attempts, byDefault.statuses, byDefault.cookies],
          ["http", 2, [403, 200], [undefined, undefined]]
        )
      }))

    it.effect(
      "starts a request with a wait condition or actions in headless, even where the Site's Playbook starts in http",
      () =>
        Effect.gen(function*() {
          const playbooks = yield* Playbooks
          const { received } = yield* LocalSite
          const local = Site.Site.make("127.0.0.1")
          const sent = () => received.filter(({ line }) => line.startsWith("GET /article ")).length
          const cases = [
            { waitFor: { type: "time", ms: 100 } },
            { actions: [{ type: "click", selector: "h1" }] }
          ] as const
          for (const fields of cases) {
            yield* playbooks.reset(local)
            // A request without them would start in http: first as a probe, then
            // as the Playbook expects, after 18 successes there.
            for (const why of ["probed", "learned"] as const) {
              const name = `${why} ${JSON.stringify(fields)}`
              assert.strictEqual(yield* playbooks.startingMode(local), "http", name)
              const before = sent()
              const { meta } = yield* fetchPath("/article", { httpInAuto: true, ...fields })
              assert.deepStrictEqual(
                [meta.mode, meta.verdict, meta.attempts, sent() - before],
                ["headless", "ok", 1, 1],
                name
              )
              for (let attempt = 0; attempt < 18; attempt++) {
                yield* playbooks.record({ site: local, mode: "http", verdict: "ok" })
              }
            }
          }
          yield* playbooks.reset(local)
        })
    )

    it.effect("escalates a check http reads as a refusal to headless under the default rules, after one new Session", () =>
      Effect.gen(function*() {
        const { received } = yield* LocalSite
        const sent = () => received.filter(({ line }) => line.startsWith("GET /checked-twice ")).length
        const before = sent()
        // A 403 whose script lets the page through in a browser, which http,
        // running no script, reads as a refusal every time.
        const { data, meta } = yield* fetchPath("/checked-twice", { httpInAuto: true, timeoutMs: 30_000 * timeScale })
        assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, sent() - before], ["headless", "ok", 3, 3])
        assert.include(data.markdown ?? "", "Visible destination content")
      }))

    it.effect("escalates a response http cannot read as a page to headless, as a request in headless loads it", () =>
      Effect.gen(function*() {
        const { received } = yield* LocalSite
        const before = received.filter(({ line }) => line.startsWith("GET /held-image ")).length
        const headless = yield* ended(fetchPath("/held-image", { mode: "headless" }))
        const auto = yield* ended(fetchPath("/held-image", { httpInAuto: true }))
        // In http Mode alone, it is an error that names its type.
        const named = yield* Effect.flip(fetchPath("/held-image", { mode: "http" }))
        assert.deepStrictEqual([auto, named._tag], [headless, "InvalidRequest"])
        assert.include(named.message, "is image/png, not a page")
        // headless once, auto in http and then headless, which escalates it no further, http once.
        assert.strictEqual(received.filter(({ line }) => line.startsWith("GET /held-image ")).length - before, 4)
      }))

    it.effect("meets a refusal served as an image as a block, escalating it in a new Session", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const refusing = yield* refusingFirst(onePixel, "image/png")
        const { meta } = yield* fetcher.fetch(
          yield* request({ url: `${refusing.origin}/`, httpInAuto: true, retryRules: { blocked: ["escalate"] } })
        )
        assert.deepStrictEqual(
          [meta.mode, meta.verdict, meta.attempts, refusing.statuses, refusing.cookies],
          ["headless", "ok", 2, [403, 200], [undefined, undefined]]
        )
        // In http Mode alone, the refusal is Blocked, not a response that is no page.
        const named = yield* refusingFirst(onePixel, "image/png")
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${named.origin}/`, mode: "http", retryRules: { blocked: [] } }))
        )
        assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.verdict : ""], ["Blocked", "blocked"])
      }))

    it.effect("takes no action of the rules after a PDF with no text, which every Mode reads alike", () =>
      Effect.gen(function*() {
        const { received } = yield* LocalSite
        const sent = () => received.filter(({ line }) => line.startsWith("GET /scan-probed.pdf ")).length
        // In auto, probed in http, where the default rule would escalate an empty page.
        const probed = yield* fetchPath("/scan-probed.pdf", { httpInAuto: true })
        assert.deepInclude(probed.meta, { verdict: "empty", mode: "http", attempts: 1 })
        // And where a request's own rule would load it again in a new Session.
        const own = yield* fetchPath("/scan-probed.pdf", { mode: "headless", retryRules: { empty: ["new-session"] } })
        assert.deepInclude(own.meta, { verdict: "empty", mode: "headless", attempts: 1 })
        assert.strictEqual(sent(), 2)
      }))

    it.effect("loads a diagnostic attempt in headless, neither probing http nor escalating", () =>
      Effect.gen(function*() {
        const { origin, received } = yield* LocalSite
        const { data, meta } = yield* fetchPath("/article", { httpInAuto: true })
        // A Fetch in this Engine that lets auto read the page in http starts there.
        assert.deepStrictEqual([meta.mode, data.markdown?.includes("old stone bridges")], ["http", true])
        // The page's script wrote its content, so the browser loaded it, once.
        const written = yield* fetcherDiagnose(`${origin}/written-by-script-diagnosed`)
        assert.deepStrictEqual([written.verdict, retried(written.notes)], ["ok", []])
        assert.include(written.html, "old stone bridges")
        assert.lengthOf(cookiesOf(received, "/written-by-script-diagnosed"), 1)
        // An empty page, which a Fetch would escalate from http, takes one new Session in headless, as a Fetch's does.
        const empty = yield* fetcherDiagnose(`${origin}/blank`)
        assert.strictEqual(empty.verdict, "empty")
        assert.lengthOf(retried(empty.notes), 1)
        assert.include(retried(empty.notes)[0], "the Retry Rules took new-session")
        // An image is no page any script fills, so it takes no new Session.
        const sentImage = () => received.filter(({ line }) => line.startsWith("GET /held-image ")).length
        const before = sentImage()
        const image = yield* fetcherDiagnose(`${origin}/held-image`)
        assert.deepStrictEqual([image.verdict, retried(image.notes), sentImage() - before], ["empty", [], 1])
      }))
  })

  layer(NodeServices.layer, { excludeTestServices: true })("and a headed browser", (it) => {
    const local = Site.Site.make("127.0.0.1")
    // The Engine's headless browser, which starts with it, and then the headed one, on its own X server.
    const bothBrowsers = [[true, false], [false, true]]

    it.effect.skipIf(!headedOutOfSight)(
      "returns a page in headed Mode from a headed browser, and says so",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin, playbooks } = yield* headedEngine()
          assert.deepStrictEqual(yield* launched, [[true, false]])
          const { data, meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, mode: "headed" }))
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["headed", "ok", 1])
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(yield* launched, bothBrowsers)
          assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
            headed: { attempts: 1, succeeded: 1, successRate: 1 }
          })
          // A request that names headless or http launches no other browser, its empty page taking a new Session in
          // headless alone.
          for (const [mode, attempts] of [["headless", 2], ["http", 1]] as const) {
            const named = yield* fetcher.fetch(
              yield* request({ url: `${origin}/blank`, mode, retryRules: { waitMs: 1_000 } })
            )
            assert.deepStrictEqual([named.meta.mode, named.meta.verdict, named.meta.attempts], [
              mode,
              "empty",
              attempts
            ])
          }
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates a page headless reads as empty no further, starting no headed browser, with a wait condition too",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin, playbooks, received } = yield* headedEngine()
          // A page blank in one browser is blank in the other, so it is waited on and taken in a new Session, both
          // in headless, never escalated.
          const retryRules = { waitMs: 1_000 }
          const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/blank`, retryRules }))
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts], ["headless", "empty", 2])
          assert.lengthOf(received.filter(({ line }) => line.startsWith("GET /blank ")), 2)
          const waited = yield* fetcher.fetch(
            yield* request({ url: `${origin}/blank`, waitFor: { type: "time", ms: 100 }, retryRules })
          )
          assert.deepStrictEqual([waited.meta.mode, waited.meta.verdict, waited.meta.attempts], [
            "headless",
            "empty",
            2
          ])
          assert.deepStrictEqual(yield* launched, [[true, false]])
          assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
            headless: { attempts: 4, succeeded: 0, successRate: 0 }
          })
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "refuses a request in headed, or for a Site pinned to it, on Linux without Xvfb, even where the cache keeps a result",
      () =>
        Effect.gen(function*() {
          const { origin, received } = yield* site
          // The two Engines share a state directory, which keeps the cache; a location database, which the cache's key
          // holds; and the pin, so that the second refuses what the first kept.
          const stateDirectory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const locationDatabase = yield* berlinDatabase
          const playbooks: PlaybookSettingsInput = { pinnedModes: { "127.0.0.1": "headed" } }
          const url = `${origin}/article`
          const sent = () => received.filter(({ line }) => line.startsWith("GET /article ")).length
          // An Engine with Xvfb keeps a headed result for each request in the state directory, and closes.
          yield* Effect.scoped(Effect.gen(function*() {
            const engine = yield* Layer.build(
              engineLayer({ echoEndpoint: `${origin}/trace`, stateDirectory, locationDatabase, playbooks })
            )
            for (const mode of ["headed", "auto"] as const) {
              const { meta } = yield* Context.get(engine, Fetcher.Fetcher).fetch(
                yield* request({ url, mode, maxAgeMs: 60_000 })
              )
              assert.deepStrictEqual([meta.mode, meta.cached], ["headed", false], mode)
            }
          }))
          // One whose browser's PATH has none, on the same state directory, whose cache key the PATH leaves out.
          const empty = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
          const engine = yield* Layer.build(engineLayer({
            echoEndpoint: `${origin}/trace`,
            stateDirectory,
            locationDatabase,
            playbooks,
            environment: { ...Browser.environmentFrom(process.env), PATH: empty }
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          const before = sent()
          for (const mode of ["headed", "auto"] as const) {
            for (const maxAgeMs of [60_000, 0]) {
              const error = yield* Effect.flip(fetcher.fetch(yield* request({ url, mode, maxAgeMs })))
              assert.deepStrictEqual(
                [error._tag, error.message.includes("Xvfb")],
                ["InvalidRequest", true],
                `${mode} ${maxAgeMs}`
              )
            }
          }
          assert.strictEqual(sent(), before)
          // A request in headless loads.
          const { meta } = yield* fetcher.fetch(yield* request({ url, mode: "headless" }))
          assert.deepStrictEqual([meta.mode, meta.verdict], ["headless", "ok"])
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "starts a Site pinned to headed there, with a wait condition, actions or a Screenshot too",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin } = yield* headedEngine({ pinnedModes: { "127.0.0.1": "headed" } })
          for (
            const fields of [{}, { waitFor: { type: "time", ms: 100 } }, {
              actions: [{ type: "click", selector: "h1" }]
            }, { screenshot: {} }]
          ) {
            const { data, meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, ...fields }))
            assert.deepStrictEqual(
              [meta.mode, meta.verdict, meta.attempts, data.screenshot?.mediaType],
              ["headed", "ok", 1, "screenshot" in fields ? "image/png" : undefined],
              JSON.stringify(fields)
            )
          }
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "returns a PNG of the viewport, or of the whole page, from a headed Fetch, each the size its page reads",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched, origin } = yield* headedEngine()
          const fetchTall = (screenshot: Readonly<Record<string, unknown>>) =>
            Effect.flatMap(
              request({
                url: `${origin}/screenshot-tall`,
                mode: "headed",
                formats: ["text"],
                fullPage: true,
                screenshot
              }),
              fetcher.fetch
            )
          const viewport = yield* fetchTall({})
          assert.strictEqual(viewport.meta.mode, "headed")
          // The window's viewport, which the page reads as headless does.
          assertShows(viewport, (read) => [read.width, read.height])
          const whole = yield* fetchTall({ area: "page" })
          assert.strictEqual(whole.meta.mode, "headed")
          // Drawn with its scroll bar hidden, at the viewport's whole width, as headless.
          assertShows(whole, (read) => [read.width, 3_000], true)
          // Both drawn by the headed browser, on its own X server, the headless one launched with the Engine.
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates to headed in a new Session even after a Verdict that is no block, which keeps one from http",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched } = yield* headedEngine()
          // First a redirect that sets a cookie and leads to a port nothing listens on, an `error`; then the article.
          const cookies: Array<string | undefined> = []
          const server = createServer((incoming, response) => {
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            cookies.push(incoming.headers.cookie)
            if (cookies.length === 1) {
              response.writeHead(302, { location: `http://127.0.0.1:${unusedPort}/`, "set-cookie": "visited=1" }).end()
            } else {
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              response.end(page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
            }
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${origin}/`, retryRules: { error: ["escalate"] } })
          )
          // The headed attempt's Session never had the cookie the headless one's redirect set.
          assert.deepStrictEqual([meta.mode, meta.verdict, meta.attempts, cookies], ["headed", "ok", 2, [
            undefined,
            undefined
          ]])
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates a refused page to headed under the default rules, after a new Session in headless, with a wait condition or a Screenshot too",
      () =>
        Effect.gen(function*() {
          const { fetcher, launched } = yield* headedEngine()
          const refusing = yield* refusingFirst(undefined, undefined, 2)
          // The default rules, but for a short wait on each refusal, which replaces itself with nothing.
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${refusing.origin}/`, retryRules: { waitMs: 500 } })
          )
          assert.deepStrictEqual(
            [meta.mode, meta.verdict, meta.attempts, refusing.statuses, refusing.cookies],
            ["headed", "ok", 3, [403, 403, 200], [undefined, undefined, undefined]]
          )
          assert.deepStrictEqual(yield* launched, bothBrowsers)
          // A wait condition, which only a browser Mode renders, starts in headless and escalates alike.
          const waited = yield* refusingFirst(undefined, undefined, 2)
          const withWait = yield* fetcher.fetch(
            yield* request({
              url: `${waited.origin}/`,
              retryRules: { waitMs: 500 },
              waitFor: { type: "time", ms: 100 }
            })
          )
          assert.deepStrictEqual(
            [withWait.meta.mode, withWait.meta.attempts, waited.statuses],
            ["headed", 3, [403, 403, 200]]
          )
          // A Screenshot, which only a browser Mode draws, alike, drawn in the headed browser.
          const drawn = yield* refusingFirst(undefined, undefined, 2)
          const withScreenshot = yield* fetcher.fetch(
            yield* request({ url: `${drawn.origin}/`, retryRules: { waitMs: 500 }, screenshot: {} })
          )
          assert.deepStrictEqual(
            [
              withScreenshot.meta.mode,
              withScreenshot.meta.attempts,
              drawn.statuses,
              withScreenshot.data.screenshot?.mediaType
            ],
            ["headed", 3, [403, 403, 200], "image/png"]
          )
        })
    )

    it.effect.skipIf(!headedOutOfSight)(
      "escalates a page refused from http to headed at its fifth attempt, within the default rules' six",
      () =>
        Effect.gen(function*() {
          // A Site pinned to http starts there, and escalates through headless to headed.
          const { fetcher, launched } = yield* headedEngine({ pinnedModes: { "127.0.0.1": "http" } })
          const refusing = yield* refusingFirst(undefined, undefined, 4)
          // The default rules, but for a short wait on each refusal in a browser, which replaces itself with nothing.
          const { meta } = yield* fetcher.fetch(
            yield* request({ url: `${refusing.origin}/`, timeoutMs: 30_000 * timeScale, retryRules: { waitMs: 500 } })
          )
          // Two Sessions in http, two in headless, then one in headed, which four attempts never reached.
          assert.deepStrictEqual(
            [meta.mode, meta.verdict, meta.attempts, refusing.statuses],
            ["headed", "ok", 5, [403, 403, 403, 403, 200]]
          )
          assert.deepStrictEqual(yield* launched, bothBrowsers)
        })
    )
  })
})
