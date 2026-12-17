// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Clock, Context, Duration, Effect, Fiber, FileSystem, Layer, Logger, Result, Tracer } from "effect"
import { createServer } from "node:http"
import { basename, dirname } from "node:path"
import * as Fetcher from "../src/Fetcher.ts"
import { page } from "./BlockSite.ts"
import { browserWith } from "./Browsers.ts"
import {
  engineLayer,
  executablePath,
  fetcherLayer,
  fetchPath,
  html,
  LocalSite,
  paragraph,
  reportMarkdown,
  request,
  site,
  unlimited,
  waitsOf
} from "./Fetchers.ts"
import { macosOnLinux } from "./OsRefusals.ts"
import { closestOf, recordStarts } from "./PolitenessStarts.ts"
import { eventually, listen, makeCriticalHintLimitSite, makeStalledSite, makeTextSite, unusedPort } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"
import { hour, steppingBy } from "./WallClock.ts"

// The Fetcher's tests with a browser of the Site limits, a site's 429s and
// backoffs, an echo endpoint that never answers, and a slow cache. What they
// share with the other Fetcher files is in Fetchers.ts.

/** How long, in milliseconds, the cache's files take to read and to write, for the tests that slow them. */
interface CacheDelays {
  read: number
  write: number
}

/** Whether `path` is one of the cache's files, kept or being written, on any system. */
const isCacheFile = (path: string) =>
  basename(dirname(path)) === "cache" && (path.endsWith(".json") || path.endsWith(".partial"))

/**
 * This machine's file system, but slow to read and write the files of the
 * cache, by `delays` as they are when each read or write starts.
 */
const slowCacheFiles = (delays: CacheDelays) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      return FileSystem.FileSystem.of({
        ...fileSystem,
        readFileString: (path, encoding) =>
          isCacheFile(path)
            ? Effect.delay(fileSystem.readFileString(path, encoding), Duration.millis(delays.read))
            : fileSystem.readFileString(path, encoding),
        writeFileString: (path, data, options) =>
          isCacheFile(path)
            ? Effect.delay(fileSystem.writeFileString(path, data, options), Duration.millis(delays.write))
            : fileSystem.writeFileString(path, data, options)
      })
    })
  )

/**
 * The error of the first of up to 20 Fetches of `url` that the Site's hold
 * fails, a second apart: the hold begins once the browser has reported the
 * answer that brings it. A Fetch the Site is not yet held for loads.
 */
const firstHold = (url: string) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = yield* Effect.result(fetcher.fetch(yield* request({ url })))
      if (Result.isFailure(result) && result.failure._tag === "Timeout") return result.failure
      yield* Effect.sleep("1 second")
    }
    return assert.fail(`no Fetch of ${url} was held`)
  })

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: { ...unlimited, maxInFlight: 1 } }), {
    excludeTestServices: true
  })("and one request of a Site in flight at a time", (it) => {
    it.effect(
      "fails a Fetch with Timeout when the Site's request in flight holds it until its time runs out, and holds no other Site",
      () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          // A page of the Site 127.0.0.1 that loads until its own time runs out.
          const stalled = yield* makeStalledSite("x")
          const loading = yield* Effect.forkChild(
            fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 60_000 }))
          )
          yield* eventually(() => stalled.requests() === 1)
          const timeoutMs = 5_000 * timeScale
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article`, timeoutMs })))
          assert.deepStrictEqual([error._tag, error._tag === "Timeout" ? error.timeoutMs : 0], ["Timeout", timeoutMs])
          assert.include(error.message, "had no turn among 127.0.0.1's requests in time")
          // No attempt began, so the error says nothing of how the Fetch ran.
          assert.isUndefined(error._tag === "Timeout" ? error.meta : "not a Timeout")
          // A Fetch stopped while it waits for its turn, before its page: its attempt is logged as not begun.
          const waiting = yield* request({ url: `${origin}/article`, timeoutMs: 30_000 * timeScale })
          const stopped = yield* waitsOf(() =>
            Effect.gen(function*() {
              const held = yield* Effect.forkChild(fetcher.fetch(waiting))
              yield* Effect.sleep(Duration.seconds(1))
              yield* Fiber.interrupt(held)
            })
          )
          assert.deepStrictEqual(stopped.notBegun, [{ attempt: 1, mode: "headless", reason: "stopped" }])
          assert.deepStrictEqual(stopped.started, [])
          // The Site localhost is another, which goes on.
          const other = yield* fetcher.fetch(
            yield* request({ url: `${origin.replace("127.0.0.1", "localhost")}/article` })
          )
          assert.strictEqual(other.meta.status, 200)
          yield* Fiber.interrupt(loading)
        })
    )
  })

  // The per-Site limits as they are by default: none.
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: {} }), {
    excludeTestServices: true
  })("and the default per-Site limits", (it) => {
    it.effect("loads a Fetch of a Site at once while three of its requests are in flight", () => {
      const { starts, tracer } = recordStarts()
      return Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        // Three pages of the Site 127.0.0.1 that load until their own time runs out.
        const stalled = yield* Effect.forEach(["x", "y", "z"], (start) => makeStalledSite(start))
        const loading = yield* Effect.forEach(
          stalled,
          (each) => Effect.forkChild(Effect.flatMap(request({ url: each.origin, timeoutMs: 60_000 }), fetcher.fetch))
        )
        yield* eventually(() => stalled.every((each) => each.requests() === 1))
        // With no limit in flight and no interval, a fourth loads beside them.
        const fourth = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, timeoutMs: 5_000 * timeScale }))
        assert.strictEqual(fourth.meta.status, 200)
        // And with no second between their starts: under the former interval, none came closer than 990 ms.
        assert.strictEqual(starts.length, 4)
        assert.isBelow(closestOf(starts), 900, JSON.stringify(starts))
        yield* Effect.forEach(loading, Fiber.interrupt)
      }).pipe(Effect.provideService(Tracer.Tracer, tracer))
    })
  })

  // Retry-After honored in full, as the settings may ask; each case in an
  // Engine of its own, since each holds the Site 127.0.0.1.
  const honoringRetryAfter = { maxInFlight: 1_000, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, honorRetryAfter: true }

  // The first bytes of a text 429 whose body never ends: past the 1,024
  // bytes the browser sniffs before the page, or a hold, gets the response,
  // and short of them.
  const stalledTexts = [
    { kind: "past the bytes the browser sniffs", start: "x".repeat(4_096) },
    { kind: "short of the bytes the browser sniffs", start: "Too many requests" }
  ]

  for (const { kind, start } of stalledTexts) {
    layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
      excludeTestServices: true
    })(`and a Site that answers 429 with a page that never ends, its text ${kind}`, (it) => {
      it.effect("holds the Site from the moment a 429's Retry-After arrives, while its page still loads", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const stalled = yield* makeStalledSite(start, { status: 429, headers: { "retry-after": "600" } })
          const loading = yield* Effect.forkChild(
            fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 60_000 }))
          )
          const error = yield* firstHold(`${origin}/article`)
          assert.include(
            error.message,
            "had no turn among 127.0.0.1's requests in time: its errors or its Retry-After hold it"
          )
          assert.isUndefined(loading.pollUnsafe())
          yield* Fiber.interrupt(loading)
        }))
    })
  }

  // The first answer of a Site that asks for a critical client hint, before
  // its 429 to the request sent again: a 403, and a 429 with no Retry-After,
  // which with no backoff holds nothing; and that 429 as text, or as a PDF
  // file, which the page never gets, and which only the reader of its body
  // reports.
  const critical = [
    { firstStatus: 403, asFile: false, kind: "text" },
    { firstStatus: 429, asFile: false, kind: "text" },
    { firstStatus: 429, asFile: true, kind: "a file held" }
  ]
  for (const { asFile, firstStatus, kind } of critical) {
    layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
      `and a Site whose ${firstStatus} asks for a critical client hint, and whose answer to the request sent again is a 429, ${kind}`,
      (it) => {
        it.effect.skipIf(process.platform === "win32")(
          `holds the Site for the 429's Retry-After, though the ${firstStatus} the browser threw away came first`,
          () =>
            Effect.gen(function*() {
              const { origin } = yield* LocalSite
              const hinting = yield* makeCriticalHintLimitSite(firstStatus, { asFile })
              // An Engine of its own, whose browser trusts the site's certificate,
              // and whose hold of the Site 127.0.0.1 no other case meets.
              const engine = yield* Layer.build(engineLayer({
                browser: yield* browserWith(executablePath ?? "", [
                  `--ignore-certificate-errors-spki-list=${hinting.pin}`
                ]),
                echoEndpoint: `${origin}/trace`,
                siteLimits: honoringRetryAfter
              }))
              const fetcher = Context.get(engine, Fetcher.Fetcher)
              // No action after the refusal, whose wait would outlast nothing here.
              yield* Effect.result(
                fetcher.fetch(yield* request({ url: `${hinting.origin}/page`, retryRules: { blocked: [] } }))
              )
              // The first answer was thrown away for the hint, and the request sent again with it got the 429; the
              // page's own requests, not its icon's.
              assert.deepStrictEqual(hinting.received.filter(({ path }) => path === "/page"), [
                { path: "/page", hinted: false },
                { path: "/page", hinted: true }
              ])
              // The first answer was told as the network received it; the 429 is still told, as the page got it, or
              // as its body was read.
              const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
              assert.include(held.message, "its errors or its Retry-After hold it")
            })
        )
      }
    )
  }

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site whose page sends itself on to a 429 that never ends", (it) => {
    it.effect("holds the Site for the 429's Retry-After as it arrives, though the first document answered 200", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x".repeat(4_096), { status: 429, headers: { "retry-after": "600" } })
        const start = yield* makeTextSite({
          "/start": html(200, page(`<p>One moment.</p><script>location.replace('${stalled.origin}')</script>`))
        })
        const loading = yield* Effect.forkChild(
          fetcher.fetch(yield* request({ url: `${start.origin}/start`, timeoutMs: 60_000 }))
        )
        const error = yield* firstHold(`${origin}/article`)
        assert.include(error.message, "its errors or its Retry-After hold it")
        assert.strictEqual(stalled.requests(), 1)
        yield* Fiber.interrupt(loading)
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site whose refusal replaces itself with a 429 after its navigation", (it) => {
    it.effect("holds the Site for a 429 the page reaches while the Fetch waits for it to replace itself", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const refusing = yield* makeTextSite({
          // A thin refusal that replaces itself once its network has long been quiet.
          "/start": html(
            403,
            page("<p>Checking.</p><script>setTimeout(() => location.replace('/limited'), 2000)</script>")
          ),
          "/limited": { ...html(429, page("<h1>Too many requests</h1>")), headers: { "retry-after": "600" } }
        })
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${refusing.origin}/start`, timeoutMs: 6_000 * timeScale }))
        )
        assert.strictEqual(error._tag, "Blocked")
        const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.include(held.message, "its errors or its Retry-After hold it")
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers a held navigation with a 429", (it) => {
    it.effect("holds the Site for the Retry-After of a response held in http Mode", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const limiting = yield* makeTextSite({
          "/limited": { ...html(429, page("<h1>Too many requests</h1>")), headers: { "retry-after": "600" } }
        })
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${limiting.origin}/limited`, mode: "http" }))
        )
        assert.strictEqual(error._tag, "Blocked")
        const article = yield* request({ url: `${origin}/article`, mode: "http" })
        const { notBegun, started, value: held } = yield* waitsOf(() => Effect.flip(fetcher.fetch(article)))
        assert.include(held.message, "its errors or its Retry-After hold it")
        // Its first attempt, refused its turn, is logged as one that did not begin.
        assert.deepStrictEqual(notBegun, [{ attempt: 1, mode: "http", reason: "NoTurnInTime" }])
        assert.deepStrictEqual(started, [])
        // A logger that fails on that record leaves the Fetch's error as it was.
        const throwing = Logger.make(({ message }) => {
          if (String(message) === "The request's attempt did not begin") throw new Error("the sink broke")
        })
        const again = yield* Effect.flip(fetcher.fetch(article)).pipe(
          Effect.provide(Logger.layer([throwing], { mergeWithExisting: true }))
        )
        assert.strictEqual(again._tag, held._tag)
      }))
  })

  for (const { kind, start } of stalledTexts) {
    layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
      excludeTestServices: true
    })(`and a Site that answers a held navigation with a 429 that never ends, its text ${kind}`, (it) => {
      it.effect("holds the Site from the moment a held 429's Retry-After arrives, while its body still comes", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          const stalled = yield* makeStalledSite(start, { status: 429, headers: { "retry-after": "600" } })
          const loading = yield* Effect.forkChild(
            fetcher.fetch(yield* request({ url: stalled.origin, mode: "http", timeoutMs: 60_000 }))
          )
          const error = yield* firstHold(`${origin}/article`)
          assert.include(error.message, "its errors or its Retry-After hold it")
          assert.isUndefined(loading.pollUnsafe())
          yield* Fiber.interrupt(loading)
        }))
    })

    layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
      excludeTestServices: true
    })(
      `and a Site that answers a held navigation with a 429 whose body never comes in time, its text ${kind}`,
      (it) => {
        it.effect("holds the Site for a held 429's Retry-After after its Fetch has run out of time", () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* LocalSite
            const stalled = yield* makeStalledSite(start, { status: 429, headers: { "retry-after": "600" } })
            const error = yield* Effect.flip(
              fetcher.fetch(yield* request({ url: stalled.origin, mode: "http", timeoutMs: 3_000 * timeScale }))
            )
            // The site answered, so the error does not say it did not.
            assert.deepStrictEqual([error._tag, error.message], [
              "Timeout",
              `${stalled.origin} answered, but its page did not come in time`
            ])
            const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
            assert.include(held.message, "its errors or its Retry-After hold it")
          }))
      }
    )
  }

  // Each of a Fetch's Modes that reads the site's answer from its headers as the network received them.
  for (const mode of ["http", "headless"] as const) {
    layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
      `and a Site whose short text error is slow to end, in ${mode} Mode`,
      (it) => {
        it.effect("counts a short text error's headers as the site's answer, however slow its body", () =>
          Effect.gen(function*() {
            const timeoutMs = 10_000 * timeScale
            // The requests for the page, not for anything a loaded page asks for after it, such as its icon.
            let requests = 0
            // The headers and a few bytes at once, short of what the browser sniffs, the rest past half the page's time.
            const server = createServer((incoming, response) => {
              if (incoming.url === "/gone") requests++
              response.writeHead(404, { "content-type": "text/plain" })
              response.write("This page")
              setTimeout(() => response.end(" is not here any more."), timeoutMs * 0.55)
            })
            const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
            const fetcher = yield* Fetcher.Fetcher
            // A rule that can act on a `timeout`, so that the page must answer within half its time.
            const fetched = yield* fetcher.fetch(
              yield* request({ url: `${origin}/gone`, mode, timeoutMs, retryRules: { timeout: ["new-session"] } })
            )
            assert.deepStrictEqual([fetched.meta.status, fetched.meta.attempts, requests], [404, 1, 1])
          }))
      }
    )

    layer(
      fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
        siteLimits: { ...unlimited, backoffMs: 2_000 * timeScale, maxBackoffMs: 600_000 }
      }),
      { excludeTestServices: true }
    )(`and a backoff that doubles, and a short text 503 that ends after its headers, in ${mode} Mode`, (it) => {
      it.effect("counts a short text error that both its readers see as one error of its Site", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          // Read from its headers as they arrive, and by the page, or the hold, once its body ends, a second later.
          const server = createServer((_incoming, response) => {
            response.writeHead(503, { "content-type": "text/plain" })
            response.write("Down for a moment")
            setTimeout(() => response.end(), 1_000 * timeScale)
          })
          const down = `http://127.0.0.1:${yield* listen(server, new Set())}/`
          yield* Effect.result(fetcher.fetch(yield* request({ url: down, mode, retryRules: { maxAttempts: 1 } })))
          // One error holds the Site for one backoff, which this page's time outlasts; counted twice, it would hold
          // the Site for two from the second telling, past the page's time, and the page would get no turn.
          const next = yield* fetcher.fetch(yield* request({ url: `${origin}/article`, timeoutMs: 3_000 * timeScale }))
          assert.strictEqual(next.meta.status, 200)
        }))
    })
  }

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: honoringRetryAfter }), {
    excludeTestServices: true
  })("and a Site that answers 429 with a short Retry-After", (it) => {
    it.effect("fails with SiteHeld, which says when the hold ends, for a caller that may wait so long", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const retryAfterMs = 8_000 * timeScale
        const limiting = yield* makeTextSite({
          "/limited": {
            ...html(429, page("<h1>Too many requests</h1>")),
            headers: { "retry-after": String(retryAfterMs / 1_000) }
          }
        })
        // The hold ends no sooner than the Retry-After after this.
        const askedAt = Date.now()
        const limited = yield* Effect.flip(
          fetcher.fetch(
            yield* request({
              url: `${limiting.origin}/limited`,
              // More time than a page needs, for its Session and page on a loaded machine.
              timeoutMs: 10_000 * timeScale,
              // No action after the refusal: the rule's wait, up to 15 seconds
              // within the page's time, would use up the hold the steps below need.
              retryRules: { blocked: [] }
            })
          )
        )
        assert.strictEqual(limited._tag, "Blocked")
        // Less time for the page than the hold has left.
        const article = yield* request({ url: `${origin}/article`, timeoutMs: 3_000 * timeScale })

        // A hold that ends after the caller would wait is a timeout, as for a Fetch.
        const tooLong = yield* Effect.flip(fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 1_000 }))
        assert.strictEqual(tooLong._tag, "Timeout")
        assert.include(tooLong.message, "its errors or its Retry-After hold it")

        const held = yield* Effect.flip(fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 60_000 }))
        assert.strictEqual(held._tag, "SiteHeld")
        // macOS on Linux is refused before the page waits for its Site's turn, so the hold makes it no timeout.
        if (process.platform === "linux") {
          const macos = yield* Effect.flip(
            fetcher.fetch(
              yield* request({ url: `${origin}/article`, timeoutMs: 3_000 * timeScale, persona: { os: "macos" } })
            )
          )
          assert.deepStrictEqual([macos._tag, macos.message], [
            "InvalidRequest",
            `Cannot present macos: ${macosOnLinux}`
          ])
        }
        const heldUntil = held._tag === "SiteHeld" ? held.heldUntil : 0
        assert.isAtLeast(heldUntil, askedAt + retryAfterMs)
        assert.isAtMost(heldUntil, Date.now() + retryAfterMs)
        // The same, though the wall clock has stepped an hour back since the hold came: the hold's own time left
        // decides, not the wall clock's distance to when it ends, which the step lengthened by the hour.
        const live = yield* Clock.Clock
        const heldAfterStep = yield* Effect.flip(
          fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 60_000 }).pipe(
            Effect.provideService(Clock.Clock, steppingBy(live, -hour, () => true))
          )
        )
        assert.strictEqual(heldAfterStep._tag, "SiteHeld")

        // Once the hold has ended, the page loads.
        yield* Effect.sleep(Duration.millis(Math.max(0, heldUntil - Date.now())))
        const loaded = yield* fetcher.fetchUnlessHeld(article, { maxSiteWaitMs: 60_000 })
        assert.strictEqual(loaded.meta.status, 200)
        assert.include(loaded.data.markdown ?? "", "Rivers of Europe")
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: {
        ...unlimited,
        backoffMs: 600_000,
        maxBackoffMs: 600_000
      }
    }),
    { excludeTestServices: true }
  )("and a backoff, and a held navigation the network refuses", (it) => {
    it.effect("counts a held navigation that got no answer as the Site's error", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const refused = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `http://127.0.0.1:${unusedPort}/`, mode: "http" }))
        )
        assert.strictEqual(refused._tag, "NavigationFailed")
        const held = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}/article` })))
        assert.include(held.message, "its errors or its Retry-After hold it")
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: {
        ...unlimited,
        backoffMs: 2_000 * timeScale,
        maxBackoffMs: 600_000
      }
    }),
    { excludeTestServices: true }
  )("and a backoff that doubles", (it) => {
    it.effect("counts a response whose body headless Mode reads once, as one error of its Site", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        // Sent without a type, so that its body is read in case it is a PDF.
        const flaky = yield* makeTextSite({
          "/down": { status: 503, type: null, body: "Down for a moment" },
          "/article": html(200, page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
        })
        const down = yield* fetcher.fetch(
          yield* request({ url: `${flaky.origin}/down`, mode: "headless", retryRules: { maxAttempts: 1 } })
        )
        assert.strictEqual(down.meta.status, 503)
        // One error holds the Site for one backoff, which this page's time outlasts; counted twice, it would hold
        // the Site for two, past the page's time, and the page would get no turn.
        const next = yield* fetcher.fetch(
          yield* request({ url: `${flaky.origin}/article`, timeoutMs: 3_500 * timeScale })
        )
        assert.strictEqual(next.meta.status, 200)
      }))
  })

  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: {
        ...unlimited,
        backoffMs: 600_000,
        maxBackoffMs: 600_000
      }
    }),
    { excludeTestServices: true }
  )("and a backoff", (it) => {
    it.effect("counts a PDF held as an attachment in headless Mode as the site's answer, holding the Site for nothing", () =>
      Effect.gen(function*() {
        const fetched = yield* fetchPath("/report-attached", { mode: "headless", formats: ["markdown"] })
        assert.strictEqual(fetched.data.markdown, reportMarkdown)
        // Under this backoff, an answer counted as the Site's error would hold its next request for ten minutes.
        const next = yield* fetchPath("/article", { formats: ["markdown"] })
        assert.strictEqual(next.meta.status, 200)
      }))

    it.effect("does not count a page that got nothing in time as the Site's error", () =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const { origin } = yield* LocalSite
        const stalled = yield* makeStalledSite("x")
        const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 3_000 })))
        assert.strictEqual(error._tag, "Timeout")
        // The same Site, which an error would hold for ten minutes.
        const { meta } = yield* fetcher.fetch(yield* request({ url: `${origin}/article` }))
        assert.strictEqual(meta.status, 200)
      }))
  })

  layer(
    fetcherLayer(() => Effect.map(makeStalledSite("x"), (stalled) => stalled.origin)),
    { excludeTestServices: true }
  )("and an echo endpoint that never answers", (it) => {
    it.effect("fetches the page in the time asked for, without the Exit IP", () =>
      Effect.gen(function*() {
        // Below the Exit IP check's own 20-second default, so that a check that
        // ignored the fetch's time would overrun it.
        const timeoutMs = 5_000 * timeScale
        const { meta } = yield* fetchPath("/article", { timeoutMs })
        assert.deepStrictEqual([meta.status, meta.session.exitCountry], [200, undefined])
        assert.isBelow(meta.timingsMs.total, timeoutMs)
      }))
  })

  const delays: CacheDelays = { read: 0, write: 0 }

  layer(
    Layer.unwrap(Effect.gen(function*() {
      const { origin, received } = yield* site
      return Layer.mergeAll(
        engineLayer({ echoEndpoint: `${origin}/trace` }),
        Layer.succeed(LocalSite)(LocalSite.of({ origin, received }))
      )
    })).pipe(Layer.provide(slowCacheFiles(delays)), Layer.provideMerge(NodeServices.layer)),
    { excludeTestServices: true }
  )("and a cache slow to read and write", (it) => {
    it.effect("returns a page loaded in time, though keeping it in the cache takes longer than the time left", () =>
      Effect.gen(function*() {
        const timeoutMs = 8_000 * timeScale
        delays.write = 10_000 * timeScale
        const startedAt = yield* Clock.currentTimeMillis
        const live = yield* fetchPath("/cached-slowly", { maxAgeMs: 60_000 * timeScale, timeoutMs })
        assert.isFalse(live.meta.cached)
        // It waited for the write, past the request's time.
        assert.isAbove((yield* Clock.currentTimeMillis) - startedAt, timeoutMs)
        delays.write = 0
        const cached = yield* fetchPath("/cached-slowly", { maxAgeMs: 60_000 * timeScale })
        assert.isTrue(cached.meta.cached)
      }).pipe(Effect.ensuring(Effect.sync(() => (delays.write = 0)))))

    // In each Mode, since `heldPage` and `loadedPage` are each given the live load's start and deadline.
    for (const [mode, path] of [["headless", "/read-slowly"], ["http", "/read-slowly-held"]] as const) {
      it.effect(`gives the page its whole time after a cached result that took long to read is found too old, in ${mode} Mode`, () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          yield* fetchPath(path, { mode, maxAgeMs: 60_000 * timeScale })
          // The result is fresh when the Fetch looks into the index, and too
          // old once its file has been read, past the share of the request's
          // time that counted from its start would have been the page's.
          delays.read = 4_600 * timeScale
          const response = yield* fetchPath(path, {
            mode,
            maxAgeMs: 2_000 * timeScale,
            timeoutMs: 5_000 * timeScale
          })
          assert.isFalse(response.meta.cached)
          // It read the cached file, which only a result kept by the first Fetch can be.
          assert.isAtLeast(response.meta.timingsMs.total, 4_600 * timeScale)
          assert.deepStrictEqual([response.meta.mode, response.meta.status], [mode, 200])
          assert.lengthOf(received.filter(({ line }) => line.startsWith(`GET ${path} `)), 2)
        }).pipe(Effect.ensuring(Effect.sync(() => (delays.read = 0)))))
    }
  })
})
