// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Schema,
  Stream
} from "effect"
import { TestClock } from "effect/testing"
import { writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { FetchRequest, FetchUrlsRequest } from "xrio-contract"
import * as Fetcher from "../src/Fetcher.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { blockPages, makeBlockSite, page } from "./BlockSite.ts"
import {
  browserReadingThrough,
  engineLayer,
  executablePath,
  fetcherDiagnose,
  fetcherLayer,
  fetchPath,
  lateMs,
  LocalSite,
  paragraph,
  request,
  retryMessage,
  runAfterLoad,
  waitsOf
} from "./Fetchers.ts"
import { listen } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"
import { hour, steppingBy } from "./WallClock.ts"

// The Fetcher's tests with a browser of how a Fetch ends a refused page, and
// the request's wait conditions. What they share with the other Fetcher files
// is in Fetchers.ts.

/**
 * A site whose pages change after their default wait has ended, each in its
 * own way, so that a wait condition can wait for the change; with the URL of
 * each request it received, its query included. Their scripts write their
 * text in parts, so that their HTML holds it only once it is written.
 */
const makeWaitingSite = Effect.gen(function*() {
  const received: Array<string> = []
  const pages: Readonly<Record<string, readonly [number, string]>> = {
    "/late": [
      200,
      page(
        `<h1>Waiting</h1><p>${paragraph}</p>${
          runAfterLoad(
            lateMs,
            "document.body.append(Object.assign(document.createElement('p'), { id: 'late', textContent: 'Late ' + 'paragraph' }))"
          )
        }`
      )
    ],
    "/shown-late": [
      200,
      page(
        `<h1>Price</h1><p>${paragraph}</p><div id="price" style="display: none">Loading</div>${
          runAfterLoad(
            lateMs,
            "const price = document.getElementById('price'); price.textContent = 'Price: ' + '10 euros'; price.style.display = 'block'"
          )
        }`
      )
    ],
    "/hidden": [
      200,
      page(`<h1>Price</h1><p>${paragraph}</p><div id="price" style="visibility: hidden">10 euros</div>`)
    ],
    // Its data comes in a request that takes `lateMs`, while the default wait's quiet allows two open.
    "/data-late": [
      200,
      page(
        `<h1>Data</h1><p>${paragraph}</p><p id="data">Loading</p><script>fetch("/slow-data").then((response) => response.text()).then((text) => { document.getElementById("data").textContent = text })</script>`
      )
    ],
    "/never-quiet": [200, page(`<h1>Streaming</h1><p>${paragraph}</p><script>fetch("/hang")</script>`)],
    // A frame whose own request never ends, while the page's own requests are done.
    "/framed": [200, page(`<h1>Framed</h1><p>${paragraph}</p><iframe src="/frame-never-quiet"></iframe>`)],
    "/frame-never-quiet": [200, page(`<p>Frame</p><script>fetch("/hang")</script>`)],
    "/replaced-late": [
      200,
      page(`<h1>First document</h1><p>${paragraph}</p>${runAfterLoad(lateMs, "location.replace('/replacement')")}`)
    ],
    "/replacement": [203, page(`<h1>Replacement document</h1><p>${paragraph}</p>`)],
    // Its script stops its renderer's main thread for good, so that the browser answers no read of its document.
    "/hangs-late": [200, page(`<h1>Hanging</h1><p>${paragraph}</p>${runAfterLoad(lateMs, "for (;;) {}")}`)],
    "/refused": [403, page("<h1>Access denied</h1>")]
  }
  const server = createServer((incoming, response) => {
    const url = incoming.url ?? "/"
    received.push(url)
    const path = new URL(url, "http://127.0.0.1").pathname
    if (path === "/slow-data") {
      setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).end("Data from the server"), lateMs)
      return
    }
    // Never answered, so that the page keeps a request open.
    if (path === "/hang") return
    const [status, body] = pages[path] ?? [404, page("<h1>Not found</h1>")]
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, received }
})

/**
 * A site that answers its first requests for pages, one each, as `answers`
 * says, in the order they come, and leaves every request after them
 * unanswered, its connection open; with how many it was asked. The favicon
 * Chrome asks for once it shows a page is not found, and not counted.
 */
const answeringInTurn = (answers: ReadonlyArray<(response: ServerResponse) => void>) =>
  Effect.gen(function*() {
    let asked = 0
    const server = createServer((incoming, response) => {
      if (incoming.url === "/favicon.ico") response.writeHead(404).end()
      else answers[asked++]?.(response)
    })
    return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, asked: () => asked }
  })

/**
 * A refusal without a body, which Chrome shows as its own error page, so
 * that the Retry Rules try again at once, rather than waiting on the
 * refusal's own document.
 */
const refusedWithoutBody = (response: ServerResponse) => response.writeHead(403).end()

/** A refusal whose page says so, thin, as a site's refusal is. */
const refusedWithPage = (response: ServerResponse) =>
  response.writeHead(403, { "content-type": "text/html; charset=utf-8" }).end(page("<h1>Access denied</h1>"))

/**
 * Asserts that a Fetch failed with `Blocked` for a 403 read as `blocked`,
 * its attempts and its `meta`'s both `attempts`, the last attempt that
 * began.
 */
const assertRefused = (error: Fetcher.FetchError, attempts: number) => {
  assert.deepStrictEqual(
    error._tag === "Blocked"
      ? [error._tag, error.verdict, error.status, error.attempts, error.meta?.attempts]
      : [error._tag, error.message],
    ["Blocked", "blocked", 403, attempts, attempts]
  )
}

/**
 * A site whose page is, on its first visits, `firsts`, one each, in order, and on every visit after them, the
 * site's own; with the number of visits it had.
 */
const blockedFirst = (...firsts: ReadonlyArray<{ readonly status: number; readonly body: string }>) =>
  Effect.gen(function*() {
    let visits = 0
    const server = createServer((incoming, response) => {
      // Only the page counts as a visit, not what the browser asks for beside it, such as an icon.
      if (incoming.url !== "/") {
        response.writeHead(404).end()
        return
      }
      visits++
      const { body, status } = firsts[visits - 1] ??
        { status: 200, body: page(`<h1>Rivers</h1><p>${paragraph}</p>`, "<title>Rivers</title>") }
      response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body)
    })
    const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
    return { origin, visits: () => visits }
  })

/** The site's own page with a CAPTCHA drawn over the whole viewport, which never goes. */
const drawnCaptchaPage = {
  status: 200,
  body: page(
    `<h1>Rivers</h1><p>${paragraph}</p>` +
      "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>"
  )
}

/**
 * A CAPTCHA drawn over the whole viewport that goes by itself after `goesAfterMs`, in place, and leaves a page
 * with no words, which reads as `empty`.
 */
const passingCaptchaOverNothing = (goesAfterMs: number) => ({
  status: 200,
  body: page(
    "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
      `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${goesAfterMs})</script>`
  )
})

/**
 * The time a diagnosis's note says its attempt `attempt` took, which ended `captcha` and was followed by a new
 * Session.
 */
const captchaAttemptTookMs = (note: string | undefined, attempt: number) => {
  const noted = new RegExp(`^attempt ${attempt} ended captcha after (\\d+) ms; the Retry Rules took new-session$`)
    .exec(note ?? "")
  assert.isNotNull(noted, note)
  return Number(noted?.[1])
}

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect(
        "ends each page of the block site as it should: blocked, of its kind, or a result",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, served } = yield* makeBlockSite
            // Every page is fetched, four at a time, before any is compared, so
            // that a failure shows every page that differs. A block is waited
            // for until its time is up, so each page has less than the default,
            // and one attempt, so that the Retry Rules start no other.
            const timeoutMs = 10_000 * timeScale
            const outcomes = yield* Effect.forEach(
              blockPages,
              ({ path }) =>
                Effect.flatMap(
                  request({ url: `${origin}${path}`, timeoutMs, retryRules: { maxAttempts: 1 } }),
                  (fetchRequest) =>
                    fetcher.fetch(fetchRequest).pipe(
                      Effect.map((response): Readonly<Record<string, unknown>> => ({
                        path,
                        _tag: "Result",
                        status: response.meta.status,
                        verdict: response.meta.verdict
                      })),
                      Effect.catch((error) =>
                        Effect.succeed<Readonly<Record<string, unknown>>>(
                          error._tag === "Blocked"
                            ? { path, _tag: "Blocked", verdict: error.verdict, attempts: error.attempts }
                            : { path, _tag: error._tag, message: error.message }
                        )
                      )
                    )
                ),
              { concurrency: 4 }
            )
            assert.deepStrictEqual(
              outcomes,
              blockPages.map(({ expected, path }): Readonly<Record<string, unknown>> =>
                expected._tag === "Blocked"
                  ? { path, _tag: "Blocked", verdict: expected.verdict, attempts: 1 }
                  : { path, _tag: "Result", status: expected.status, verdict: expected.verdict }
              )
            )
            // Each check a browser passes was served, and then the article.
            for (
              const [path, status] of [
                ["/passed-in-a-browser", 403],
                ["/passed-in-a-frame", 403],
                ["/accepted-while-checking", 202],
                ["/served-check-passed", 200]
              ] as const
            ) {
              assert.deepStrictEqual(
                served.filter((entry) => entry.path === path).map((entry) => entry.status),
                [status, 200],
                path
              )
            }
          }),
        // Its blocked pages each wait out their time, four at a time, so the case takes `timeScale` times as long.
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "carries what the site answered in the error's page by default, never in a result: a block by words, by status, a challenge and a captcha",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeBlockSite
            const local = yield* LocalSite
            const refusals = [
              ["/served-bot-suspicion", "blocked", "Our systems think you are a bot."],
              ["/refused-with-content", "blocked", "This part of the site is for members."],
              ["/checking", "challenge", "Checking your browser."],
              ["/captcha", "captcha", "Please show that you are a person."]
            ] as const
            // A block is waited for until its time is up, so each page has less than the default, and one attempt.
            const timeoutMs = 10_000 * timeScale
            const fetched = (path: string, blockedPage?: boolean) =>
              Effect.flatMap(
                request({
                  url: `${origin}${path}`,
                  timeoutMs,
                  retryRules: { maxAttempts: 1 },
                  ...(blockedPage === undefined ? {} : { blockedPage })
                }),
                (fetchRequest) => Effect.flip(fetcher.fetch(fetchRequest))
              )
            for (const [path, verdict, said] of refusals) {
              const error = yield* fetched(path)
              assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.verdict : undefined], [
                "Blocked",
                verdict
              ], path)
              assert.include(error._tag === "Blocked" ? error.page?.markdown : undefined, said, path)
              // With false, none.
              const left = yield* fetched(path, false)
              assert.isUndefined(left._tag === "Blocked" ? left.page : "not blocked", path)
            }
            // Among a Fetch of several URLs, a result holds its own page alone, and each refusal's text is in its
            // error's page, with no data beside it.
            const { data: { pages } } = yield* fetcher.fetchUrls(
              Schema.decodeUnknownSync(FetchUrlsRequest)({
                urls: [`${local.origin}/article`, ...refusals.map(([path]) => `${origin}${path}`)],
                timeoutMs,
                retryRules: { maxAttempts: 1 }
              })
            )
            const [article, ...refused] = pages
            assert.strictEqual(article?.status, "succeeded")
            for (const [, , said] of refusals) {
              assert.notInclude(article?.status === "succeeded" ? article.data.markdown : undefined, said)
            }
            for (const [index, each] of refused.entries()) {
              const [path, , said] = refusals[index] ?? ["", "", ""]
              assert.strictEqual(each.status, "failed", path)
              assert.notProperty(each, "data", path)
              assert.nestedInclude(each.status === "failed" ? each.error.details : undefined, {
                "page.url": `${origin}${path}`
              }, path)
              assert.include(
                JSON.stringify(each.status === "failed" ? each.error.details?.["page"] : undefined),
                said,
                path
              )
            }
          }),
        // Each refusal is fetched three times, one after another, each waiting out its time.
        { timeout: 180_000 * timeScale }
      )

      it.effect(
        "carries the refused page when the browser holds the last read of the Retry Rules' wait to its bound, with a Screenshot or without",
        () =>
          Effect.gen(function*() {
            // The refusal's renderer stops for good during the rules' wait on it, so that the browser answers no
            // read of it: the wait's last read, with no action of the rules to follow, is held to its bound. The
            // page as it was last read is still carried, and the Fetch ends in its time.
            const server = createServer((incoming, response) => {
              if (incoming.url !== "/") {
                response.writeHead(404).end()
                return
              }
              response.writeHead(403, { "content-type": "text/html; charset=utf-8" }).end(
                page(
                  `<h1>Members only</h1>${
                    "<p>This part of the site is for members. Sign in to read it.</p>".repeat(15)
                  }${runAfterLoad(lateMs, "for (;;) {}")}`
                )
              )
            })
            const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
            const fetcher = yield* Fetcher.Fetcher
            const timeoutMs = 10_000 * timeScale
            for (const screenshot of [undefined, { area: "viewport" }] as const) {
              const startedAt = performance.now()
              const error = yield* Effect.flip(
                fetcher.fetch(
                  yield* request({
                    url: `${origin}/`,
                    timeoutMs,
                    retryRules: { maxAttempts: 1 },
                    ...(screenshot === undefined ? {} : { screenshot })
                  })
                )
              )
              const tookMs = performance.now() - startedAt
              const variant = screenshot === undefined ? "without a Screenshot" : "with a Screenshot"
              assertRefused(error, 1)
              assert.include(
                error._tag === "Blocked" ? error.page?.markdown : undefined,
                "This part of the site is for members.",
                variant
              )
              // Answered by its time limit, which the closing of a page whose renderer has stopped does not hold.
              assert.isBelow(tookMs, timeoutMs + 250, variant)
            }
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect("renders the document of a frame that fills the page in its place, its links read against the frame's base URL", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeBlockSite
          const fetched = (path: string, blockedPage: boolean) =>
            request({
              url: `${origin}${path}`,
              timeoutMs: 6_000 * timeScale,
              blockedPage,
              retryRules: { maxAttempts: 1 }
            }).pipe(Effect.flatMap((fetchRequest) => fetcher.fetch(fetchRequest)))
          // The site's own page in a frame written with srcdoc, whose link the frame reads against the page's base.
          const { data, meta } = yield* fetched("/help-viewer", false)
          assert.strictEqual(meta.verdict, "ok")
          assert.include(data.markdown ?? "", "Setting up the printer")
          assert.include(data.markdown ?? "", `(${origin}/help/guide.html)`)
          // And with a relative base of its own, which the browser reads against the page's once.
          const based = yield* fetched("/help-viewer-with-a-base", false)
          assert.include(based.data.markdown ?? "", `(${origin}/help/assets/guide.html)`)
          // A refusal in a frame, whose page holds only the frame's fallback.
          const refused = yield* Effect.flip(fetched("/refused-in-a-frame", true))
          const markdown = refused._tag === "Blocked" ? refused.page?.markdown ?? "" : refused.message
          assert.include(markdown, "You may not see this page.")
          assert.notInclude(markdown, "The request failed.")
        }))

      it.effect("reads a redirect to a sign-in page a site sends its visitor to as blocked in http too, as a bot or not", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeBlockSite
          const fetched = (path: string) =>
            request({
              url: `${origin}${path}`,
              mode: "http",
              timeoutMs: 6_000 * timeScale,
              retryRules: { maxAttempts: 1 }
            })
              .pipe(Effect.flatMap((fetchRequest) => fetcher.fetch(fetchRequest)))
          for (const path of ["/sent-to-sign-in", "/members"]) {
            const refused = yield* Effect.flip(fetched(path))
            assert.deepStrictEqual(
              refused._tag === "Blocked" ? [refused._tag, refused.verdict] : [refused._tag, refused.message],
              ["Blocked", "blocked"],
              path
            )
          }
        }))

      it.effect("runs a request's actions on a sign-in page a site redirects its page to, as they may sign in there, rather than reading it as a block", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeBlockSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/members`,
              timeoutMs: 20_000 * timeScale,
              retryRules: { maxAttempts: 1 },
              actions: [{ type: "type", selector: "input[name=email]", text: "reader@example.com" }]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [
            `${origin}/accounts/sign-in?next=%2Fmembers`,
            200,
            "ok"
          ])
        }))

      it.effect("fetches the page a refused page replaces itself with once its check in a frame of another site passes", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (
            const [path, final, status, text] of [
              ["/diagnostic-challenge", "/diagnostic-final", 201, "Visible destination content"],
              ["/diagnostic-challenge-429", "/diagnostic-final", 201, "Visible destination content"],
              // Its text comes after its load event: the Fetch waits for its network to go quiet too.
              ["/settling-challenge", "/settling-final", 200, "Text added after load"]
            ] as const
          ) {
            const { data, meta } = yield* fetchPath(path)
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}${final}`, status, "ok"], path)
            assert.include(data.markdown ?? "", text, path)
            // Through the Retry Rules' wait, in the attempt's own Session.
            assert.strictEqual(meta.attempts, 1, path)
          }
        }))

      it.effect("fails a Fetch with NavigationFailed when a refused page replaces itself with one the browser cannot load", () =>
        Effect.gen(function*() {
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(fetchPath("/refusal-failed-replacement", { timeoutMs }))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_UNSAFE_PORT"]
          )
          // Once the browser has failed the navigation, nothing is left to wait for.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
        }))

      it.effect("fetches a page that replaces itself as itself unless the Verdict reads it as a block", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (
            const [path, status] of [["/diagnostic-self-replace", 200], ["/diagnostic-self-replace-403", 403]] as const
          ) {
            // It navigates within its time, so only a wait after it would read the page it brings.
            const { data, meta } = yield* fetchPath(path)
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}${path}`, status, "ok"], path)
          }
          // A page that turns its visitor away is a block, so the Fetch waits for the page it brings, in its own
          // Session.
          const { data, meta } = yield* fetchPath("/diagnostic-long-refusal")
          assert.deepStrictEqual([data.url, meta.status, meta.verdict, meta.attempts], [
            `${origin}/diagnostic-final`,
            201,
            "ok",
            1
          ])
          assert.include(data.markdown ?? "", "Visible destination content")
        }))

      it.effect("returns Blocked when a refusal's wait expires or Chrome shows its own error page", () =>
        Effect.gen(function*() {
          const timeoutMs = 5_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const refusalWithBody = yield* waitsOf(() => Effect.flip(fetchPath("/diagnostic-refusal", { timeoutMs })))
          const refused = refusalWithBody.value
          assert.deepStrictEqual(
            [refused._tag, refused._tag === "Blocked" ? refused.verdict : undefined],
            ["Blocked", "blocked"]
          )
          // This measures the whole Fetch, including Session setup. The page's
          // deadline leaves a tenth of the request budget for reading and rendering.
          assert.isAtLeast((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
          const { began, waits, attempts, started } = refusalWithBody
          assert.deepStrictEqual(
            began.map(({ attempt, verdict }) => ({ attempt, verdict })),
            waits.map(({ attempt, verdict }) => ({ attempt, verdict })),
            "wait starts and ends match by attempt and Verdict"
          )
          const lastAttempt = started.at(-1)?.["attempt"]
          assert.isNumber(lastAttempt)
          assert.deepInclude(waits.at(-1), { attempt: lastAttempt, verdict: "blocked", outcome: "expired" })
          // A browser failure can end an earlier wait before the Fetch starts a fresh Session.
          const failedAttempts = new Set(
            attempts
              .filter(({ action, attempt, reason }) =>
                action === "new-session" && attempt !== lastAttempt && reason !== undefined
              )
              .map(({ attempt }) => attempt)
          )
          for (const { attempt, outcome } of waits.slice(0, -1)) {
            assert.include(["failed", "interrupted"], outcome)
            assert.isTrue(failedAttempts.delete(attempt), "each earlier wait belongs to a distinct failed attempt")
          }
          // Chrome's own error page runs no site code that could replace it.
          const fetcher = yield* Fetcher.Fetcher
          const blockSite = yield* makeBlockSite
          const bodilessRequest = yield* request({
            url: `${blockSite.origin}/refused-without-body`,
            timeoutMs: 30_000 * timeScale
          })
          const bodiless = yield* waitsOf(() => Effect.flip(fetcher.fetch(bodilessRequest)))
          assert.strictEqual(bodiless.value._tag, "Blocked")
          assert.isEmpty(bodiless.began, "Chrome's error page should not start a Retry Rules wait")
          assert.isEmpty(bodiless.waits)
        }))

      it.effect("fails with Blocked, not Timeout, when the time is up during a retry of a refused page that has not answered", () =>
        Effect.gen(function*() {
          // No answer at all to the retry, so that its request is still open when
          // the page's time ends. With Direct Sessions the default `timeout` rule's
          // `new-exit` is skipped, so the retry is the last attempt.
          const site = yield* answeringInTurn([refusedWithoutBody])
          const fetcher = yield* Fetcher.Fetcher
          const refused = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${site.origin}/refused-once`, timeoutMs: 5_000 * timeScale }))
          )
          assert.strictEqual(site.asked(), 2)
          assertRefused(refused, 2)
        }))

      it.effect("keeps the refusal and its page past an attempt the site never saw, when the time is up during a later one", () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* LocalSite
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          // The refusal marks, as it is served, that the browser's next navigation goes to a port it refuses, so that
          // the second attempt fails in the browser and sends the site nothing, which a server cannot stage: Chrome
          // sends a request again after a connection that gave no response. The third is never answered.
          const site = yield* answeringInTurn([(response) => {
            writeFileSync(refused, "")
            refusedWithPage(response)
          }])
          const wrapper = yield* browserReadingThrough(directory, [
            "my $moved = 0;",
            "while (my $message = <STDIN>) {",
            // The page's own navigation alone, not a fresh Session's Exit IP check, which navigates too.
            String.raw`  if (!$moved && -e $ARGV[0] && $message =~ /"method":"Page\.navigate"/) {`,
            String
              .raw`    $moved = $message =~ s{"url":"http://127\.0\.0\.1:\d+/refused-then-not-seen"}{"url":"http://127.0.0.1:1/refused-then-not-seen"};`,
            "  }",
            "  print $message;",
            "}"
          ], refused)
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${site.origin}/refused-then-not-seen`,
                timeoutMs: 5_000 * timeScale,
                blockedPage: true,
                retryRules: { blocked: ["new-session"], error: ["new-session"], timeout: [] }
              })
            )
          )
          assert.strictEqual(site.asked(), 2)
          assertRefused(error, 3)
          assert.include(error._tag === "Blocked" ? error.page?.markdown : undefined, "Access denied")
        }))

      // A 300 is no redirect Chrome follows, even with a Location: its headers are the site's answer, as a 200's.
      for (const status of [200, 300]) {
        it.effect(`fails with Timeout when a retry of a refused page in http got a ${status}'s headers and not the bytes its hold waits for`, () =>
          Effect.gen(function*() {
            // The hold gets a text response only once 1,024 bytes of its body, or its end, have come; the network
            // receives its headers before that.
            const site = yield* answeringInTurn([
              refusedWithPage,
              (response) =>
                response.writeHead(status, { "content-type": "text/plain", location: "/elsewhere" }).write("Not yet")
            ])
            const fetcher = yield* Fetcher.Fetcher
            const failed = yield* Effect.flip(fetcher.fetch(
              yield* request({
                url: `${site.origin}/refused-then-stalled-held`,
                mode: "http",
                timeoutMs: 5_000 * timeScale,
                retryRules: { blocked: ["new-session"] }
              })
            ))
            assert.strictEqual(site.asked(), 2)
            assert.deepStrictEqual(
              [failed._tag, failed.message],
              ["Timeout", `${site.origin}/refused-then-stalled-held answered, but its page did not come in time`]
            )
          }))
      }

      it.effect("fails with Timeout when an attempt after the refusal got a redirect that failed, and a later one no answer", () =>
        Effect.gen(function*() {
          // The second attempt's redirect leads to a port the browser refuses, which it fails with ERR_UNSAFE_PORT
          // after the site answered; the third is never answered.
          const site = yield* answeringInTurn([
            refusedWithPage,
            (response) => response.writeHead(302, { location: "http://127.0.0.1:1/moved" }).end()
          ])
          const fetcher = yield* Fetcher.Fetcher
          const failed = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${site.origin}/refused-then-redirected`,
              timeoutMs: 5_000 * timeScale,
              retryRules: { blocked: ["new-session"], error: ["new-session"], timeout: [] }
            })
          ))
          assert.strictEqual(site.asked(), 3)
          // The last attempt's own end, whatever the one before it got.
          assert.deepStrictEqual(
            [failed._tag, failed.message],
            ["Timeout", `${site.origin}/refused-then-redirected did not answer in time`]
          )
        }))

      // In a browser Mode, from the responses the browser reports, and in http, from those the network receives; the
      // page the redirects led to either never answers or sends a 200's headers and stalls.
      const redirectModes = [
        ["in a browser Mode", {}],
        ["in http", { mode: "http", retryRules: { blocked: ["new-session"] } }]
      ] as const
      const redirectEnds = [
        ["never answers", () => {}],
        [
          "sends headers and stalls",
          (response: ServerResponse) => response.writeHead(200, { "content-type": "text/plain" }).write("Not yet")
        ]
      ] as const
      for (const [mode, fields] of redirectModes) {
        for (const [end, ending] of redirectEnds) {
          it.effect(`says a retry of a refused page ${mode} that was redirected to a page that ${end} was answered`, () =>
            Effect.gen(function*() {
              // The retry's redirects are the site's answer for the Retry Rules, so its Timeout stands, and its message
              // says the site answered, by the same fact, without a word of where the redirects led.
              const site = yield* answeringInTurn([
                refusedWithoutBody,
                (response) => response.writeHead(302, { location: "/moved-once" }).end(),
                (response) => response.writeHead(302, { location: "/moved-twice" }).end(),
                ending
              ])
              const fetcher = yield* Fetcher.Fetcher
              const failed = yield* Effect.flip(
                fetcher.fetch(
                  yield* request({ url: `${site.origin}/refused-then-moved`, timeoutMs: 5_000 * timeScale, ...fields })
                )
              )
              assert.strictEqual(site.asked(), 4)
              assert.deepStrictEqual(
                [failed._tag, failed.message],
                ["Timeout", `${site.origin}/refused-then-moved answered, but its page did not come in time`]
              )
            }))
        }
      }

      it.effect("says a retry was answered without naming where it was redirected, when the Fetch's URL holds its caller's text", () =>
        Effect.gen(function*() {
          // Such a Fetch names every URL as the origin it was asked for, so the message names that origin alone.
          const elsewhere = yield* answeringInTurn([])
          const site = yield* answeringInTurn([
            refusedWithoutBody,
            (response) => response.writeHead(302, { location: `${elsewhere.origin}/never-answered` }).end()
          ])
          const fetcher = yield* Fetcher.Fetcher
          const failed = yield* Effect.flip(fetcher.fetch(
            yield* request({ url: `${site.origin}/refused-then-moved?q=caller`, timeoutMs: 5_000 * timeScale }),
            { urlHoldsCallerText: true }
          ))
          assert.strictEqual(site.asked(), 2)
          assert.strictEqual(elsewhere.asked(), 1)
          assert.deepStrictEqual(
            [failed._tag, failed.message],
            ["Timeout", `${site.origin} answered, but its page did not come in time`]
          )
        }))

      it.effect("counts a Fetch's attempts to the last that began when it keeps a refusal past an http retry that sent nothing", () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* LocalSite
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const refused = `${directory}/refused`
          // A refusal that marks, as it is served, that the browser's next start of interception goes unanswered, so
          // that the retry's hold gives up at its time without sending its request.
          const site = yield* answeringInTurn([(response) => {
            writeFileSync(refused, "")
            refusedWithPage(response)
          }])
          const wrapper = yield* browserReadingThrough(directory, [
            "my $dropped = 0;",
            "while (my $message = <STDIN>) {",
            String.raw`  if (!$dropped && -e $ARGV[0] && $message =~ /"method":"Fetch\.enable"/) {`,
            "    $dropped = 1;",
            "    next;",
            "  }",
            "  print $message;",
            "}"
          ], refused)
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const error = yield* Effect.flip(
            Context.get(engine, Fetcher.Fetcher).fetch(
              yield* request({
                url: `${site.origin}/refused-then-not-sent`,
                mode: "http",
                timeoutMs: 5_000 * timeScale,
                retryRules: { blocked: ["new-session"] }
              })
            )
          )
          assert.strictEqual(site.asked(), 1)
          assertRefused(error, 1)
        }))

      // A plain text response's document is shown only once the browser has
      // sniffed 1,024 bytes of its body, or its end, which a body that stalls
      // short of them never brings: an error's headers are told to the Site's
      // limits as they arrive, and any other's are not. Each names a Location,
      // which makes none of them a redirect Chrome follows, a 300 among them.
      for (const status of [404, 200, 300]) {
        it.effect(`fails with Timeout when a retry of a refused page got a ${status}'s headers and not its document in time`, () =>
          Effect.gen(function*() {
            const site = yield* answeringInTurn([
              refusedWithoutBody,
              (response) =>
                response.writeHead(status, { "content-type": "text/plain", location: "/elsewhere" }).write("Not yet")
            ])
            const fetcher = yield* Fetcher.Fetcher
            const failed = yield* Effect.flip(
              fetcher.fetch(
                yield* request({ url: `${site.origin}/refused-then-stalled`, timeoutMs: 5_000 * timeScale })
              )
            )
            assert.strictEqual(site.asked(), 2)
            assert.deepStrictEqual(
              [failed._tag, failed.message],
              ["Timeout", `${site.origin}/refused-then-stalled answered, but its page did not come in time`]
            )
          }))
      }

      it.effect("fails with Blocked when the browser reports a retry's headers only after its time ran out", () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const { origin } = yield* LocalSite
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const stalled = `${directory}/stalled`
          // The retry gets a 200's headers and stalls, marking as it is served that its page is the retry's.
          const site = yield* answeringInTurn([
            refusedWithoutBody,
            (response) => {
              writeFileSync(stalled, "")
              response.writeHead(200, { "content-type": "text/plain", "x-held": "late" }).write("Not yet")
            }
          ])
          // The filter tells the test once it has the retry's headers, then holds them until the Engine stops
          // the navigation at the page's deadline. While it holds them, the filter waits for the browser's next
          // message at most 0.2 ms at a time and then looks for the stop's mark, since a buffered read would block
          // until that message came; so they are passed on soon after the stop, as the Engine ends the attempt.
          const wrapper = yield* browserReadingThrough(
            directory,
            [
              "while (my $message = <STDIN>) {",
              String.raw`  mark("$ARGV[0].stopped") if -e $ARGV[0] && $message =~ /"method":"Page\.stopLoading"/;`,
              "  print $message;",
              "}"
            ],
            stalled,
            executablePath,
            [
              "use IO::Select;",
              "my $input = IO::Select->new(\\*STDIN);",
              "my ($buffer, @held, $released) = (\"\");",
              "while (1) {",
              "  if (!$released && @held && -e \"$ARGV[0].stopped\") {",
              "    $released = 1;",
              "    (print @held) or die \"could not forward the held headers: $!\";",
              "    mark(\"$ARGV[0].released\");",
              "  }",
              "  next unless $input->can_read($released || !@held ? undef : 0.0002);",
              "  last unless sysread(STDIN, $buffer, 65536, length $buffer);",
              "  while ((my $end = index($buffer, \"\\0\")) >= 0) {",
              "    my $message = substr($buffer, 0, $end + 1, \"\");",
              String.raw`    if (!$released && $message =~ /"x-held"/) {`,
              "      push @held, $message;",
              "      mark(\"$ARGV[0].held\") if @held == 1;",
              "      next;",
              "    }",
              "    print $message;",
              "  }",
              "}"
            ]
          )
          const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
          const clock = yield* TestClock.make({ warningDelay: "30 seconds" })
          const timeoutMs = 5_000
          const watching = yield* Deferred.make<void>()
          const release = fileSystem.watch(directory, {
            onReady: () => Deferred.doneUnsafe(watching, Exit.void)
          }).pipe(
            Stream.filter((event) => event._tag === "Create"),
            // The page gets nine tenths of the Fetch's budget. Reading and rendering have the rest.
            Stream.tap(({ path }) => path === "stalled.held" ? clock.adjust(timeoutMs * 0.9) : Effect.void),
            Stream.filter(({ path }) => path === "stalled.released"),
            Stream.runHead
          )
          const check = Effect.gen(function*() {
            yield* Deferred.await(watching)
            const retryRequest = yield* request({
              url: `${site.origin}/refused-then-told-late`,
              timeoutMs,
              retryRules: { blocked: ["new-session"], timeout: [] }
            })
            const error = yield* Context.get(engine, Fetcher.Fetcher).fetch(retryRequest).pipe(
              Effect.flip,
              Effect.provideService(Clock.Clock, clock)
            )
            assert.strictEqual(site.asked(), 2)
            assertRefused(error, 2)
          })
          // The Fetch and acknowledgement can finish in either order. A failed watch interrupts the Fetch side.
          const [, forwarded] = yield* Effect.all([check, release], { concurrency: 2 })
          assert.isTrue(Option.isSome(forwarded), "the filter forwarded the held headers")
        }))

      it.effect("waits the Retry Rules' whole wait on a refusal though the wall clock steps an hour forward as it begins", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeBlockSite
          const live = yield* Clock.Clock
          const fetcher = yield* Fetcher.Fetcher
          // A CAPTCHA drawn over the page, which never goes, so that the first wait runs its `waitMs` out.
          const overlaid = yield* request({
            url: `${origin}/captcha-over-the-page`,
            timeoutMs: 15_000 * timeScale,
            retryRules: { maxAttempts: 2, waitMs: 3_000, drawnCaptchaWaitMs: 3_000 }
          })
          const expired = yield* waitsOf((logged) =>
            Effect.flip(fetcher.fetch(overlaid)).pipe(
              Effect.provideService(Clock.Clock, steppingBy(live, hour, () => logged.began.length > 0))
            )
          )
          assert.deepInclude(expired.waits[0], { outcome: "expired" })
          // Its `waitMs`, less what the attempt took between reading the page's time and starting the wait.
          assert.isAtLeast(Number(expired.waits[0]?.["waitedMs"]), 2_900)
        }))

      it.effect("judges a page once it draws a CAPTCHA though its load still waits, so that a new Session gets the page in time", () =>
        Effect.gen(function*() {
          // The first visit's page draws a CAPTCHA over the viewport as it is parsed, and its load waits on a
          // picture the site never sends, as a request through a slow route can keep it waiting; every visit after
          // it gets the site's own page.
          let visits = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            // Only the page counts as a visit, not what the browser asks for beside it, such as an icon.
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            visits++
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              visits === 1
                ? page(
                  `<h1>Rivers</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                    "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>"
                )
                : page(`<h1>Rivers</h1><p>${paragraph}</p>`, "<title>Rivers</title>")
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const held = yield* request({
            url: `${origin}/`,
            timeoutMs: 15_000 * timeScale,
            retryRules: { waitMs: 1_000, drawnCaptchaWaitMs: 1_000 }
          })
          const fetched = yield* waitsOf(() => fetcher.fetch(held))
          assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 2 })
          assert.strictEqual(visits, 2)
          // The first attempt's wait began as the CAPTCHA was drawn, and ran its `waitMs` out on the page still
          // loading, which left the second attempt the time its page needed.
          assert.deepStrictEqual(
            fetched.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
            [{ drawn: true, outcome: "expired", verdict: "captcha" }]
          )
          assert.isBelow(Number(fetched.waits[0]?.["waitedMs"]), 1_000 + 1_000 * timeScale)
        }))

      it.effect("takes a page whose CAPTCHA goes before it has loaded as the page it then is, in one attempt", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA over the viewport as it is parsed and takes it away in place, with no
          // navigation, before a picture it waits on comes and it loads: read once it has loaded, as before the
          // page was judged as it drew a CAPTCHA, it is the site's own page.
          const server = createServer((incoming, response) => {
            if (incoming.url === "/late.png") {
              setTimeout(() => response.writeHead(404).end(), 3_000 * timeScale)
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Rivers</h1><p>${paragraph}</p><img src="/late.png" width="10" height="10">` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  })</script>`,
                "<title>Rivers</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const passing = yield* request({ url: `${origin}/`, timeoutMs: 20_000 * timeScale })
          const fetched = yield* waitsOf(() => fetcher.fetch(passing))
          assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 1 })
          // Any wait it took cleared on the page itself, once it had loaded.
          assert.isTrue(fetched.waits.every(({ outcome }) => outcome === "cleared"))
        }))

      it.effect("takes a page whose CAPTCHA goes during the wait, though it is still loading when the wait ends, in one attempt", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA over the viewport as it is parsed and takes it away in place within the wait,
          // while a picture it waits on comes only after the wait has ended: at the wait's end the page is read
          // again, no longer a CAPTCHA, and given the time to load that its navigation would have given it.
          let visits = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/late.png") {
              setTimeout(() => response.writeHead(404).end(), 6_000 * timeScale)
              return
            }
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            visits++
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Rivers</h1><p>${paragraph}</p><img src="/late.png" width="10" height="10">` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  })</script>`,
                "<title>Rivers</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const clearing = yield* request({
            url: `${origin}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(2_500 * timeScale), drawnCaptchaWaitMs: Math.round(2_500 * timeScale) }
          })
          const fetched = yield* waitsOf(() => fetcher.fetch(clearing))
          assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 1 })
          assert.strictEqual(visits, 1)
          assert.isTrue(fetched.waits.every(({ outcome }) => outcome === "cleared"))
        }))

      it.effect("gives a page the wait reaches while it is still loading the time to load before it is read", () =>
        Effect.gen(function*() {
          // The first page draws a CAPTCHA over the viewport and, before its own load, which a picture it waits on
          // holds, goes on to the shop's page. That page writes its details from a script, after a picture it
          // waits on comes, and is still loading when the wait ends: read then, it would be its shell alone.
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            if (incoming.url === "/late.png") {
              setTimeout(() => response.writeHead(404).end(), 4_500 * timeScale)
              return
            }
            const html = incoming.url === "/"
              ? page(
                `<h1>Rivers</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => location.replace("/shop"), ${1_500 * timeScale})</script>`
              )
              : incoming.url === "/shop"
              ? page(
                `<article><h1>Shop</h1><p>${paragraph}</p><p id="details">Loading</p></article>` +
                  "<img src=\"/late.png\" width=\"10\" height=\"10\">" +
                  `<script>setTimeout(() => { document.getElementById("details").textContent = "Late product ` +
                  `details: the lamp is made of brass and glass, and it ships within two days." }, ${
                    4_000 * timeScale
                  })</script>`,
                "<title>Shop</title>"
              )
              : undefined
            if (html === undefined) {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html)
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const redirected = yield* request({
            url: `${origin}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(3_000 * timeScale), drawnCaptchaWaitMs: Math.round(3_000 * timeScale) }
          })
          const fetched = yield* fetcher.fetch(redirected)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 })
          assert.include(fetched.data.markdown ?? "", "Late product details")
        }))

      it.effect("takes a page whose CAPTCHA goes in place during the wait, after the page has loaded, in one attempt", () =>
        Effect.gen(function*() {
          // The page loads at once with a CAPTCHA over the viewport and takes it away in place, with no navigation,
          // within the wait: read again at the wait's end, it is the site's own page.
          let visits = 0
          const server = createServer((incoming, response) => {
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            visits++
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Rivers</h1><p>${paragraph}</p>` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    3_000 * timeScale
                  })</script>`,
                "<title>Rivers</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const clearing = yield* request({
            url: `${origin}/`,
            timeoutMs: 30_000 * timeScale,
            retryRules: { waitMs: Math.round(6_000 * timeScale), drawnCaptchaWaitMs: Math.round(6_000 * timeScale) }
          })
          const fetched = yield* waitsOf(() => fetcher.fetch(clearing))
          assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 1 })
          assert.strictEqual(visits, 1)
          assert.deepStrictEqual(fetched.waits.map(({ outcome }) => outcome), ["cleared"])
        }))

      it.effect("leaves a new Session its time when a page the wait reaches turns out a block while it loads", () =>
        Effect.gen(function*() {
          // The first visit's page draws a CAPTCHA and, before its own load, goes on to a page that shows its text
          // and then draws a CAPTCHA of its own, while a picture it waits on never comes. Seen as a block while it
          // loads, it ends the wait, and a new Session, which the site lets through, gets the page in time.
          let visits = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            const overlay = "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>"
            const html = incoming.url === "/"
              ? (++visits === 1
                ? page(
                  `<h1>Rivers</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">${overlay}` +
                    `<script>setTimeout(() => location.replace("/next"), ${1_500 * timeScale})</script>`
                )
                : page(`<h1>Rivers</h1><p>${paragraph}</p>`, "<title>Rivers</title>"))
              : incoming.url === "/next"
              ? page(
                `<h1>Rivers</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                  `<script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", ${
                    JSON.stringify(overlay)
                  }), ${2_000 * timeScale})</script>`
              )
              : undefined
            if (html === undefined) {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html)
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const blocking = yield* request({
            url: `${origin}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(2_000 * timeScale), drawnCaptchaWaitMs: Math.round(2_000 * timeScale) }
          })
          const fetched = yield* fetcher.fetch(blocking)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 2 })
          assert.strictEqual(visits, 2)
        }))

      it.effect("leaves a request's wait condition its time on a page the wait reaches while it is still loading", () =>
        Effect.gen(function*() {
          // The CAPTCHA page goes on, before its own load, to the product's page, which holds the element the
          // request waits for from the start, while a picture it waits on never comes: the request's own condition
          // says when it is ready, so it is not waited for until it loads.
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            const html = incoming.url === "/"
              ? page(
                `<h1>Rivers</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => location.replace("/product"), ${1_500 * timeScale})</script>`
              )
              : incoming.url === "/product"
              ? page(
                `<article><h1>Lamp</h1><p>${paragraph}</p><p id="price">Price: 40 euros</p></article>` +
                  "<img src=\"/held.png\" width=\"10\" height=\"10\">",
                "<title>Lamp</title>"
              )
              : undefined
            if (html === undefined) {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html)
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const waiting = yield* request({
            url: `${origin}/`,
            timeoutMs: 15_000 * timeScale,
            retryRules: { waitMs: Math.round(3_000 * timeScale), drawnCaptchaWaitMs: Math.round(3_000 * timeScale) },
            waitFor: { type: "selector", selector: "#price" }
          })
          const fetched = yield* fetcher.fetch(waiting)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 })
          assert.include(fetched.data.markdown ?? "", "Price: 40 euros")
        }))

      it.effect("judges a page that draws a CAPTCHA before the pause for a person's first click, which a page it lets through still takes", () =>
        Effect.gen(function*() {
          // The first visit's page draws a CAPTCHA while a picture holds its load; the next is the site's own page,
          // with the button the request clicks. The wait begins right after the CAPTCHA is found, with no pause
          // for the click between them, and the click, on the page it reaches, still takes its pause.
          let visits = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            visits++
            const button = "<button id=\"go\" style=\"width: 120px; height: 40px\">Go</button>"
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              visits === 1
                ? page(
                  `<h1>Rivers</h1><p>${paragraph}</p>${button}<img src="/held.png" width="10" height="10">` +
                    "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>"
                )
                : page(`<h1>Rivers</h1><p>${paragraph}</p>${button}`, "<title>Rivers</title>")
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const clicking = yield* request({
            url: `${origin}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(1_000 * timeScale), drawnCaptchaWaitMs: Math.round(1_000 * timeScale) },
            actions: [{ type: "click", selector: "#go" }]
          })
          // When the CAPTCHA was found, and when the wait began, on the monotonic clock.
          const seen: Array<{ readonly message: string; readonly at: number }> = []
          const logger = Logger.make((options) => {
            seen.push({ message: String(options.message), at: performance.now() })
          })
          const fetched = yield* fetcher.fetch(clicking).pipe(Effect.provide(Logger.layer([logger])))
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 2 })
          const found = seen.find(({ message }) => message.startsWith("The page drew a CAPTCHA"))
          const waited = seen.find(({ message }) => message === "The Retry Rules' wait began")
          assert.isDefined(found)
          assert.isDefined(waited)
          // A person's pause before a click is at least 500 ms; judging the page takes far less.
          assert.isBelow((waited?.at ?? 0) - (found?.at ?? 0), 500)
        }))

      it.effect("gives a page whose CAPTCHA went during the wait the time to load that its navigation would, though its content comes late", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA and takes it away in place within the wait, and writes its details once it has
          // loaded, which a picture holds until well into the second half of the page's time: read before then, it
          // would be its shell alone.
          const server = createServer((incoming, response) => {
            if (incoming.url === "/late.png") {
              setTimeout(() => response.writeHead(404).end(), 11_000 * timeScale)
              return
            }
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<article><h1>Lamp</h1><p>${paragraph}</p><p id="details">Loading</p></article>` +
                  "<img src=\"/late.png\" width=\"10\" height=\"10\">" +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  }); addEventListener("load", () => { document.getElementById("details").textContent = "Late ` +
                  `product details: the lamp is made of brass and glass, and it ships within two days." })</script>`,
                "<title>Lamp</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const late = yield* request({
            url: `${origin}/`,
            timeoutMs: 16_000 * timeScale,
            retryRules: { waitMs: Math.round(2_000 * timeScale), drawnCaptchaWaitMs: Math.round(2_000 * timeScale) }
          })
          const fetched = yield* fetcher.fetch(late)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 })
          assert.include(fetched.data.markdown ?? "", "Late product details")
        }))

      it.effect("lets a page the wait reaches settle before the request's click, which its wait condition then follows", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA and takes it away in place within the wait, and adds the button the request
          // clicks once it has loaded, which a picture holds past the wait's end; the click shows what the request's
          // wait condition looks for.
          const server = createServer((incoming, response) => {
            if (incoming.url === "/late.png") {
              setTimeout(() => response.writeHead(404).end(), 5_000 * timeScale)
              return
            }
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Lamp</h1><p>${paragraph}</p><img src="/late.png" width="10" height="10">` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  }); addEventListener("load", () => { const buy = document.createElement("button"); buy.id = "buy"; ` +
                  `buy.textContent = "Buy"; buy.style.cssText = "width: 120px; height: 40px"; buy.onclick = () => ` +
                  `document.body.insertAdjacentHTML("beforeend", "<p id='confirmation'>In the basket</p>"); ` +
                  `document.body.append(buy) })</script>`,
                "<title>Lamp</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const buying = yield* request({
            url: `${origin}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(2_500 * timeScale), drawnCaptchaWaitMs: Math.round(2_500 * timeScale) },
            actions: [{ type: "click", selector: "#buy" }],
            waitFor: { type: "selector", selector: "#confirmation" }
          })
          const fetched = yield* fetcher.fetch(buying)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 })
          assert.include(fetched.data.markdown ?? "", "In the basket")
        }))

      it.effect("ends the settling of a page the wait reaches by the page's time though the browser holds its reads", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA and takes it away in place within the wait, then, still loading, goes on to a
          // page of another site that never answers, during which the browser can hold the reads of the page: the
          // attempt ends by its time with the page as it was last read.
          // The site's port, once it listens, for the address of the other site, which is the same server.
          let port = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png" || incoming.url === "/never") return
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Lamp</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  }); setTimeout(() => { location.href = "http://localhost:${port}/never" }, ${
                    4_000 * timeScale
                  })</script>`,
                "<title>Lamp</title>"
              )
            )
          })
          port = yield* listen(server, new Set())
          const origin = `http://127.0.0.1:${port}`
          const fetcher = yield* Fetcher.Fetcher
          const holding = yield* request({
            url: `${origin}/`,
            timeoutMs: 12_000 * timeScale,
            retryRules: { waitMs: Math.round(2_500 * timeScale), drawnCaptchaWaitMs: Math.round(2_500 * timeScale) }
          })
          const startedAt = performance.now()
          const fetched = yield* fetcher.fetch(holding)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 })
          assert.include(fetched.data.markdown ?? "", "Lamp")
          assert.isBelow(performance.now() - startedAt, 12_000 * timeScale + 2_000)
        }))

      it.effect("starts the rules' new Session though the browser holds the reads of the page during the wait and at its end", () =>
        Effect.gen(function*() {
          // The first visit's page draws a CAPTCHA, then goes on to a page of another site that never answers,
          // during which the browser holds the reads of the page: the wait still ends on time, and the new Session
          // the rules take next gets the site's own page.
          let port = 0
          let visits = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png" || incoming.url === "/never") return
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            visits++
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              visits === 1
                ? page(
                  `<h1>Lamp</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                    "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                    `<script>setTimeout(() => { location.href = "http://localhost:${port}/never" }, ${
                      1_200 * timeScale
                    })</script>`
                )
                : page(`<h1>Lamp</h1><p>${paragraph}</p>`, "<title>Lamp</title>")
            )
          })
          port = yield* listen(server, new Set())
          const fetcher = yield* Fetcher.Fetcher
          const holding = yield* request({
            url: `http://127.0.0.1:${port}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(2_500 * timeScale), drawnCaptchaWaitMs: Math.round(2_500 * timeScale) }
          })
          const fetched = yield* fetcher.fetch(holding)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 2 })
          assert.strictEqual(visits, 2)
        }))

      it.effect("leaves a request's actions their time on a page the wait reaches while a picture they do not need holds its load", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA and takes it away in place within the wait; the button the request clicks is
          // there from the start, and a picture it does not need never comes, so the page never loads. The click
          // shows what the request's wait condition looks for.
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Lamp</h1><p>${paragraph}</p><img src="/held.png" width="10" height="10">` +
                  "<button id=\"buy\" style=\"width: 120px; height: 40px\" onclick=\"document.body.insertAdjacentHTML(" +
                  "'beforeend', '<p id=confirmation>In the basket</p>')\">Buy</button>" +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  })</script>`,
                "<title>Lamp</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          const buying = yield* request({
            url: `${origin}/`,
            timeoutMs: 20_000 * timeScale,
            retryRules: { waitMs: Math.round(2_500 * timeScale), drawnCaptchaWaitMs: Math.round(2_500 * timeScale) },
            actions: [{ type: "click", selector: "#buy" }],
            waitFor: { type: "selector", selector: "#confirmation" }
          })
          const fetched = yield* fetcher.fetch(buying)
          assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 })
          assert.include(fetched.data.markdown ?? "", "In the basket")
        }))

      it.effect("reads a page that is still loading when its time runs out once more then, as its navigation would", () =>
        Effect.gen(function*() {
          // The page draws a CAPTCHA and takes it away in place within the wait, and writes its details just before
          // the page's time runs out, while a picture it waits on never comes. Three Fetches, so that none passes by
          // a read that happened to fall after the details came.
          const timeoutMs = 10_000 * timeScale
          let fetchStartedAt = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            if (new URL(incoming.url ?? "/", "http://127.0.0.1").pathname !== "/") {
              response.writeHead(404).end()
              return
            }
            // Just before the page's time, nine tenths of the Fetch's, runs out, from when the Fetch began.
            const due = Math.max(0, Math.round(fetchStartedAt + timeoutMs * 0.9 - 150 - performance.now()))
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<article><h1>Lamp</h1><p>${paragraph}</p><p id="details">Loading</p></article>` +
                  "<img src=\"/held.png\" width=\"10\" height=\"10\">" +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>" +
                  `<script>setTimeout(() => document.getElementById("slider-captcha").remove(), ${
                    1_500 * timeScale
                  }); setTimeout(() => { document.getElementById("details").textContent = "Late product ` +
                  `details: the lamp is made of brass and glass, and it ships within two days." }, ${due})</script>`,
                "<title>Lamp</title>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const fetcher = yield* Fetcher.Fetcher
          for (const round of [1, 2, 3]) {
            const late = yield* request({
              url: `${origin}/?round=${round}`,
              timeoutMs,
              retryRules: { waitMs: Math.round(2_000 * timeScale), drawnCaptchaWaitMs: Math.round(2_000 * timeScale) }
            })
            fetchStartedAt = performance.now()
            const fetched = yield* fetcher.fetch(late)
            assert.deepInclude(fetched.meta, { verdict: "ok", attempts: 1 }, `round ${round}`)
            assert.include(fetched.data.markdown ?? "", "Late product details", `round ${round}`)
          }
        }))

      it.effect("waits 8 s by default on a page that draws a CAPTCHA before a new Session, and `drawnCaptchaWaitMs` when a request gives it", () =>
        Effect.gen(function*() {
          // The first visit to each site draws a CAPTCHA over the viewport, which never goes; every visit after it
          // gets the site's own page.
          const fetcher = yield* Fetcher.Fetcher
          const waitOf = Effect.fn(function*(retryRules: Readonly<Record<string, number>>) {
            const { origin, visits } = yield* blockedFirst(drawnCaptchaPage)
            const fetched = yield* waitsOf(() =>
              Effect.flatMap(
                request({ url: `${origin}/`, timeoutMs: 40_000 * timeScale, retryRules }),
                (fetchRequest) => fetcher.fetch(fetchRequest)
              )
            )
            assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 2 })
            assert.strictEqual(visits(), 2)
            assert.deepStrictEqual(
              fetched.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
              [{ drawn: true, outcome: "expired", verdict: "captcha" }]
            )
            return Number(fetched.waits[0]?.["waitedMs"])
          })
          // By default, 8 s, though `waitMs` is longer: less what the attempt took between reading the page's time
          // and starting the wait.
          const byDefault = yield* waitOf({})
          assert.isAtLeast(byDefault, 7_900)
          assert.isBelow(byDefault, 8_000 + 1_000 * timeScale)
          // Given as `waitMs`' 15 s, the wait before this change.
          const given = yield* waitOf({ drawnCaptchaWaitMs: 15_000 })
          assert.isAtLeast(given, 14_900)
          assert.isBelow(given, 15_000 + 1_000 * timeScale)
        }))

      it.effect("waits `drawnCaptchaWaitMs`, not `waitMs`, on a page that draws a CAPTCHA in a diagnosis, before a new Session", () =>
        Effect.gen(function*() {
          // The first visit draws a CAPTCHA over the viewport, which never goes; the second gets the site's own page.
          const { origin, visits } = yield* blockedFirst(drawnCaptchaPage)
          const waitMs = 20_000
          const drawnCaptchaWaitMs = 2_000
          const result = yield* fetcherDiagnose(`${origin}/`, {}, {
            timeoutMs: 40_000 * timeScale,
            retryRules: { waitMs, drawnCaptchaWaitMs }
          })
          assert.deepStrictEqual([result.status, result.verdict, visits()], [200, "ok", 2])
          const noted = /^attempt 1 ended captcha after (\d+) ms; the Retry Rules took new-session$/.exec(
            result.notes[0] ?? ""
          )
          assert.isNotNull(noted, result.notes[0])
          // The first attempt prepared its Session, loaded the page, and waited `drawnCaptchaWaitMs` on it, well
          // short of `waitMs`.
          assert.isAtLeast(Number(noted?.[1]), drawnCaptchaWaitMs)
          assert.isBelow(Number(noted?.[1]), drawnCaptchaWaitMs + 4_000 * timeScale)
        }))

      it.effect(
        "waits on a drawn CAPTCHA only until one's wait has expired in the Fetch: a later Session's is judged at once, and a new Session follows",
        () =>
          Effect.gen(function*() {
            // The first two visits to each site draw a CAPTCHA over the viewport, which never goes; every visit
            // after them gets the site's own page. Its Mode is named, so that the rules take a new Session after
            // each CAPTCHA rather than escalate.
            const fetcher = yield* Fetcher.Fetcher
            const fetchedWith = Effect.fn(function*(retryRules: Readonly<Record<string, number>>) {
              const { origin, visits } = yield* blockedFirst(drawnCaptchaPage, drawnCaptchaPage)
              const fetched = yield* waitsOf(() =>
                Effect.flatMap(
                  request({ url: `${origin}/`, mode: "headless", timeoutMs: 60_000 * timeScale, retryRules }),
                  (fetchRequest) => fetcher.fetch(fetchRequest)
                )
              )
              assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 3 })
              assert.strictEqual(visits(), 3)
              // The first Session's wait, which expired, is the Fetch's only one.
              assert.deepStrictEqual(
                fetched.waits.map(({ attempt, drawn, outcome, verdict }) => ({ attempt, drawn, outcome, verdict })),
                [{ attempt: 1, drawn: true, outcome: "expired", verdict: "captcha" }]
              )
              // The second Session's CAPTCHA was judged at once, its wait skipped, and a new Session followed it.
              assert.deepStrictEqual(
                fetched.skipped.map(({ attempt, drawn, verdict }) => ({ attempt, drawn, verdict })),
                [{ attempt: 2, drawn: true, verdict: "captcha" }]
              )
              assert.deepStrictEqual(
                fetched.attempts.slice(0, 2).map(({ action, attempt, verdict }) => ({ action, attempt, verdict })),
                [
                  { action: "new-session", attempt: 1, verdict: "captcha" },
                  { action: "new-session", attempt: 2, verdict: "captcha" }
                ]
              )
              return {
                waitedMs: Number(fetched.waits[0]?.["waitedMs"]),
                skippedMs: Number(fetched.skipped[0]?.["skippedMs"]),
                secondTookMs: Number(fetched.attempts[1]?.["tookMs"])
              }
            })
            // By default, the first wait lasts 8 s; the second Session, which skipped the 8 s it would have waited,
            // took less than that whole, its Session's preparation and its page's load included.
            const byDefault = yield* fetchedWith({})
            assert.isAtLeast(byDefault.waitedMs, 7_900)
            assert.isBelow(byDefault.waitedMs, 8_000 + 1_000 * timeScale)
            assert.isAtLeast(byDefault.skippedMs, 7_900)
            assert.isAtMost(byDefault.skippedMs, 8_000)
            assert.isBelow(byDefault.secondTookMs, 8_000)
            // A longer `drawnCaptchaWaitMs` lengthens the first wait alone, and brings back no wait in a later Session.
            const given = yield* fetchedWith({ drawnCaptchaWaitMs: 15_000 })
            assert.isAtLeast(given.waitedMs, 14_900)
            assert.isBelow(given.waitedMs, 15_000 + 1_000 * timeScale)
            assert.isAtLeast(given.skippedMs, 14_900)
            assert.isBelow(given.secondTookMs, 8_000)
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect("still waits on a later drawn CAPTCHA when the Fetch's earlier wait on one cleared", () =>
        Effect.gen(function*() {
          // The first visit draws a CAPTCHA that goes by itself during the wait, onto a page with no words, which
          // the rules wait on and then leave for a new Session; the second draws one that never goes; every
          // visit after them gets the site's own page.
          const drawnCaptchaWaitMs = 3_000
          const { origin, visits } = yield* blockedFirst(
            passingCaptchaOverNothing(Math.round(1_000 * timeScale)),
            drawnCaptchaPage
          )
          const fetcher = yield* Fetcher.Fetcher
          const fetched = yield* waitsOf(() =>
            Effect.flatMap(
              request({
                url: `${origin}/`,
                mode: "headless",
                timeoutMs: 40_000 * timeScale,
                retryRules: { waitMs: 1_000, drawnCaptchaWaitMs }
              }),
              (fetchRequest) => fetcher.fetch(fetchRequest)
            )
          )
          assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 3 })
          assert.strictEqual(visits(), 3)
          // The second Session's CAPTCHA is the first whose wait could expire, so it is waited on in full.
          assert.deepStrictEqual(
            fetched.waits.map(({ attempt, drawn, outcome, verdict }) => ({ attempt, drawn, outcome, verdict })),
            [
              { attempt: 1, drawn: true, outcome: "cleared", verdict: "captcha" },
              { attempt: 1, drawn: false, outcome: "expired", verdict: "empty" },
              { attempt: 2, drawn: true, outcome: "expired", verdict: "captcha" }
            ]
          )
          assert.deepStrictEqual(fetched.skipped, [])
          assert.isAtLeast(Number(fetched.waits[2]?.["waitedMs"]), drawnCaptchaWaitMs - 100)
        }))

      it.effect("judges a later drawn CAPTCHA at once in a diagnosis too, once the wait on one has expired", () =>
        Effect.gen(function*() {
          // The first two visits draw a CAPTCHA over the viewport, which never goes; the third gets the site's own
          // page.
          const { origin, visits } = yield* blockedFirst(drawnCaptchaPage, drawnCaptchaPage)
          const drawnCaptchaWaitMs = 6_000
          const result = yield* fetcherDiagnose(`${origin}/`, {}, {
            timeoutMs: 60_000 * timeScale,
            retryRules: { waitMs: 20_000, drawnCaptchaWaitMs }
          })
          assert.deepStrictEqual([result.status, result.verdict, visits()], [200, "ok", 3])
          // The first attempt waited `drawnCaptchaWaitMs` on its CAPTCHA; the second, which waited on none, took
          // less than that whole, its Session's preparation and its page's load included.
          assert.isAtLeast(captchaAttemptTookMs(result.notes[0], 1), drawnCaptchaWaitMs)
          assert.isBelow(captchaAttemptTookMs(result.notes[1], 2), drawnCaptchaWaitMs)
        }))

      it.effect("still waits on a later drawn CAPTCHA in a diagnosis when the earlier one went in place during its wait", () =>
        Effect.gen(function*() {
          // The first visit draws a CAPTCHA that goes by itself during the wait, in place, onto a page with no
          // words, which the rules leave for a new Session; the second draws one that never goes; the third gets
          // the site's own page.
          const drawnCaptchaWaitMs = 3_000
          const { origin, visits } = yield* blockedFirst(
            passingCaptchaOverNothing(Math.round(1_000 * timeScale)),
            drawnCaptchaPage
          )
          const result = yield* fetcherDiagnose(`${origin}/`, {}, {
            timeoutMs: 40_000 * timeScale,
            retryRules: { waitMs: 20_000, drawnCaptchaWaitMs }
          })
          assert.deepStrictEqual([result.status, result.verdict, visits()], [200, "ok", 3])
          assert.match(result.notes[0] ?? "", /^attempt 1 ended empty after \d+ ms; the Retry Rules took new-session$/)
          // The second attempt's CAPTCHA is the first whose wait could expire, so it is waited on in full.
          assert.isAtLeast(captchaAttemptTookMs(result.notes[1], 2), drawnCaptchaWaitMs)
        }))

      it.effect("leaves a diagnosis time for a new Session after its drawn CAPTCHA went in place, though its assertion waits longer", () =>
        Effect.gen(function*() {
          // The first visit draws a CAPTCHA that goes by itself during the wait, in place, onto a page with no
          // words; the second gets the site's own page, whose heading the assertion looks for, longer than the
          // request's whole time.
          const { origin, visits } = yield* blockedFirst(passingCaptchaOverNothing(Math.round(1_000 * timeScale)))
          const result = yield* fetcherDiagnose(`${origin}/`, { selector: "h1", assertionTimeoutMs: 30_000 }, {
            timeoutMs: 20_000 * timeScale,
            retryRules: { maxAttempts: 2, waitMs: 20_000, drawnCaptchaWaitMs: 3_000 }
          })
          assert.deepStrictEqual([result.status, result.verdict, visits()], [200, "ok", 2])
        }))

      it.effect("gives a diagnosis's last attempt no more time on a drawn CAPTCHA once a wait on one has expired", () =>
        Effect.gen(function*() {
          // Both visits draw a CAPTCHA that never goes, and the diagnosis looks for a selector neither page has,
          // for longer than the request's whole wait.
          const { origin, visits } = yield* blockedFirst(drawnCaptchaPage, drawnCaptchaPage)
          const drawnCaptchaWaitMs = 2_000
          const assertionTimeoutMs = 30_000
          const took = yield* Stopwatch.start
          const result = yield* fetcherDiagnose(`${origin}/`, { selector: "#never-drawn", assertionTimeoutMs }, {
            timeoutMs: 60_000 * timeScale,
            retryRules: { maxAttempts: 2, waitMs: 20_000, drawnCaptchaWaitMs }
          })
          assert.deepStrictEqual([result.verdict, visits()], ["captcha", 2])
          // The first attempt's wait, and the second attempt judged at once, well short of the assertion's time.
          assert.isBelow(yield* took, drawnCaptchaWaitMs + 10_000 * timeScale)
        }))

      it.effect("logs no negative time for a wait on a drawn CAPTCHA that a diagnosis skips past the page's time", () =>
        Effect.gen(function*() {
          // Both visits draw a CAPTCHA that never goes; the second's load waits on a picture the site never sends,
          // so a diagnosis reads that page only once the request's time has run out.
          let visited = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/held.png") return
            if (incoming.url !== "/") {
              response.writeHead(404).end()
              return
            }
            visited++
            const held = visited === 2 ? "<img src=\"/held.png\" width=\"10\" height=\"10\">" : ""
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
              page(
                `<h1>Rivers</h1><p>${paragraph}</p>${held}` +
                  "<div id=\"slider-captcha\" style=\"position: fixed; inset: 0; background: white\"></div>"
              )
            )
          })
          const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
          const diagnosed = yield* waitsOf(() =>
            Effect.exit(fetcherDiagnose(`${origin}/`, { loadTimeoutMs: 60_000 }, {
              timeoutMs: 10_000 * timeScale,
              retryRules: { waitMs: 20_000, drawnCaptchaWaitMs: 2_000 }
            }))
          )
          assert.strictEqual(visited, 2)
          assert.deepStrictEqual(
            diagnosed.skipped.map(({ attempt, drawn, verdict }) => ({ attempt, drawn, verdict })),
            [{ attempt: 2, drawn: true, verdict: "captcha" }]
          )
          assert.strictEqual(diagnosed.skipped[0]?.["skippedMs"], 0)
        }))

      // With no assertion, and with one the rules give no time once the wait has left the page a block.
      for (
        const [named, fields] of [
          ["", {}],
          [", though its assertion gets no time", { selector: "h1", assertionTimeoutMs: 30_000 }]
        ] as const
      ) {
        it.effect(
          `reads a diagnosis's drawn CAPTCHA once at its wait's end, leaving a new Session the time a second read would take${named}`,
          () =>
            Effect.gen(function*() {
              const fileSystem = yield* FileSystem.FileSystem
              const { origin } = yield* LocalSite
              const directory = yield* fileSystem.makeTempDirectoryScoped()
              // The first visit draws a CAPTCHA over the viewport, which never goes; the second gets the site's own
              // page.
              const { origin: siteOrigin, visits } = yield* blockedFirst(drawnCaptchaPage)
              // Each of the browser's answers that holds the CAPTCHA page's HTML is passed on only after `readMs`, as
              // a busy renderer takes to give it; the Exit IP check's page and the site's own page are read at once.
              const readMs = 6_000 * timeScale
              const wrapper = yield* browserReadingThrough(
                directory,
                ["while (my $message = <STDIN>) {", "  print $message;", "}"],
                `${directory}/unused`,
                executablePath,
                [
                  "while (my $message = <STDIN>) {",
                  String.raw`  select(undef, undef, undef, ${
                    readMs / 1_000
                  }) if $message =~ /"outerHTML":.*slider-captcha/s;`,
                  "  print $message;",
                  "}"
                ]
              )
              const engine = yield* Layer.build(engineLayer({ browser: wrapper, echoEndpoint: `${origin}/trace` }))
              // The page's time ends 18 s in. The first attempt reads its page, waits 2 s on the CAPTCHA, and reads
              // it again as the wait ends, 14 s and the Session's preparation and the page's load after it began: a
              // third read, 6 s more, would take it past the page's time, and leave the new Session none.
              const result = yield* fetcherDiagnose(`${siteOrigin}/`, fields, {
                timeoutMs: 20_000 * timeScale,
                retryRules: { maxAttempts: 2, waitMs: 20_000, drawnCaptchaWaitMs: 2_000 * timeScale }
              }).pipe(Effect.provideService(Fetcher.Fetcher, Context.get(engine, Fetcher.Fetcher)))
              assert.deepStrictEqual([result.status, result.verdict, visits()], [200, "ok", 2])
            }),
          { timeout: 60_000 * timeScale }
        )
      }

      it.effect("waits `waitMs` on a block that draws no CAPTCHA, not `drawnCaptchaWaitMs`", () =>
        Effect.gen(function*() {
          // On the first visit to a site, a refusal that names a CAPTCHA it does not draw, or a refusal that
          // names none; every visit after it gets the site's own page.
          const refusals = [
            ["captcha", page("<div id=\"captcha-box\"></div><p>Please show that you are a person.</p>")],
            ["blocked", page("<h1>Access denied</h1><p>You may not see this page.</p>")]
          ] as const
          const fetcher = yield* Fetcher.Fetcher
          for (const [refusedAs, body] of refusals) {
            const { origin, visits } = yield* blockedFirst({ status: 403, body })
            const fetched = yield* waitsOf(() =>
              Effect.flatMap(
                request({
                  url: `${origin}/`,
                  timeoutMs: 20_000 * timeScale,
                  retryRules: { waitMs: 3_000, drawnCaptchaWaitMs: 1_000 }
                }),
                (fetchRequest) => fetcher.fetch(fetchRequest)
              )
            )
            assert.deepInclude(fetched.value.meta, { verdict: "ok", attempts: 2 }, refusedAs)
            assert.strictEqual(visits(), 2, refusedAs)
            assert.deepStrictEqual(
              fetched.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
              [{ drawn: false, outcome: "expired", verdict: refusedAs }]
            )
            // Its `waitMs`, less what the attempt took between reading the page's time and starting the wait.
            assert.isAtLeast(Number(fetched.waits[0]?.["waitedMs"]), 2_900, refusedAs)
            assert.isBelow(Number(fetched.waits[0]?.["waitedMs"]), 3_000 + 1_000 * timeScale, refusedAs)
          }
        }))

      it.effect("records each wait of the Retry Rules: the Verdict that began it, a drawn CAPTCHA, cleared or expired, and its time", () =>
        Effect.gen(function*() {
          // A refusal whose check passes, and the page replaces itself: one wait, cleared well within `waitMs`.
          const cleared = yield* waitsOf(() => fetchPath("/diagnostic-challenge"))
          assert.strictEqual(cleared.value.meta.verdict, "ok")
          assert.lengthOf(cleared.waits, 1)
          const [wait] = cleared.waits
          assert.deepInclude(wait, { drawn: false, outcome: "cleared" })
          assert.include(["blocked", "challenge"], wait?.["verdict"])
          assert.isAbove(Number(wait?.["waitedMs"]), 0)
          assert.isBelow(Number(wait?.["waitedMs"]), 15_000 * timeScale)
          // Its start carries the attempt's time so far, its Session's preparation, no more than its whole.
          assert.isAtMost(Number(cleared.started[0]?.["tookMs"]), Number(cleared.attempts[0]?.["tookMs"]))
          // When the attempt started on the request's time limit: the first, at its start.
          assert.isAtLeast(Number(cleared.started[0]?.["startedAfterMs"]), 0)
          assert.isBelow(Number(cleared.started[0]?.["startedAfterMs"]), Number(cleared.started[0]?.["tookMs"]) + 1_000)
          // The one attempt, which gave the result, is logged as it began and with its Mode, Verdict and time.
          assert.deepStrictEqual(cleared.started.map(({ attempt, mode }) => ({ attempt, mode })), [{
            attempt: 1,
            mode: "headless"
          }])
          assert.deepInclude(cleared.attempts[0], { attempt: 1, mode: "headless", verdict: "ok" })
          assert.isAtLeast(Number(cleared.attempts[0]?.["tookMs"]), Number(wait?.["waitedMs"]))
          // A CAPTCHA drawn over the page, which never goes: the first attempt's wait expires at
          // `drawnCaptchaWaitMs`, since a new Session can follow it, and the last attempt's is skipped, since a
          // wait on a drawn CAPTCHA has expired in the Fetch, though it would have run until the page's time ran out.
          const { origin } = yield* makeBlockSite
          const timeoutMs = 15_000 * timeScale
          const fetcher = yield* Fetcher.Fetcher
          const overlaid = yield* request({
            url: `${origin}/captcha-over-the-page`,
            timeoutMs,
            retryRules: { maxAttempts: 2, waitMs: 1_000, drawnCaptchaWaitMs: 1_000 }
          })
          const expired = yield* waitsOf(() => Effect.flip(fetcher.fetch(overlaid)))
          assert.deepInclude(expired.value, { _tag: "Blocked", verdict: "captcha", attempts: 2 })
          assert.deepStrictEqual(
            expired.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
            [{ drawn: true, outcome: "expired", verdict: "captcha" }]
          )
          assert.deepStrictEqual(expired.began, [{ attempt: 1, drawn: true, verdict: "captcha" }])
          assert.deepStrictEqual(
            expired.skipped.map(({ attempt, drawn, verdict }) => ({ attempt, drawn, verdict })),
            [{ attempt: 2, drawn: true, verdict: "captcha" }]
          )
          // Each attempt, timed by the Engine, its wait and more: the first the rules acted on, then the last.
          assert.deepStrictEqual(
            expired.attempts.map(({ action, attempt, mode, verdict }) => ({ action, attempt, mode, verdict })),
            [
              { action: "new-session", attempt: 1, mode: "headless", verdict: "captcha" },
              { action: undefined, attempt: 2, mode: "headless", verdict: "captcha" }
            ]
          )
          assert.isAtLeast(Number(expired.attempts[0]?.["tookMs"]), Number(expired.waits[0]?.["waitedMs"]))
          // Its `waitMs`, less what the attempt took between reading the page's time and starting the wait.
          assert.isAtLeast(Number(expired.waits[0]?.["waitedMs"]), 900)
          assert.isBelow(Number(expired.waits[0]?.["waitedMs"]), 1_000 + 1_000 * timeScale)
          // The wait skipped would have run until the page's time was out, however much of it was left.
          assert.isAtLeast(Number(expired.skipped[0]?.["skippedMs"]), 0)
          assert.isBelow(Number(expired.skipped[0]?.["skippedMs"]), timeoutMs)
          // A Fetch stopped during a wait still records it: stopped once its start is logged.
          let forkedAt = 0
          let interruptedAt = 0
          const interrupted = yield* waitsOf((logged) =>
            Effect.gen(function*() {
              forkedAt = yield* Clock.currentTimeMillis
              const loading = yield* Effect.forkChild(
                fetchPath("/diagnostic-refusal", { timeoutMs: 30_000 * timeScale })
              )
              while (logged.began.length === 0) yield* Effect.sleep(Duration.millis(50))
              interruptedAt = yield* Clock.currentTimeMillis
              yield* Fiber.interrupt(loading)
            })
          )
          assert.deepStrictEqual(
            interrupted.waits.map(({ drawn, outcome, verdict }) => ({ drawn, outcome, verdict })),
            [{ drawn: false, outcome: "interrupted", verdict: "blocked" }]
          )
          assert.deepStrictEqual(interrupted.began, [{ attempt: 1, drawn: false, verdict: "blocked" }])
          // Its attempt, which began, is logged as stopped, not left as one that never ran.
          assert.deepStrictEqual(interrupted.started.map(({ attempt, mode }) => ({ attempt, mode })), [{
            attempt: 1,
            mode: "headless"
          }])
          assert.deepStrictEqual(interrupted.stopped.map(({ attempt, mode }) => ({ attempt, mode })), [{
            attempt: 1,
            mode: "headless"
          }])
          // Timed as it was stopped, before its page and Session closed: within the time the test gave it.
          assert.isAtMost(Number(interrupted.stopped[0]?.["tookMs"]), interruptedAt - forkedAt + 100)
          // A logger that fails on the retry line, which was logged before these records, still stops the Fetch, as it
          // did: only the records this measurement adds ignore a logger's failure.
          const throwingOnRetry = Logger.make(({ message }) => {
            if (String(message) === retryMessage) throw new Error("the sink broke")
          })
          const broken = yield* Effect.exit(
            // An empty page, which is no refusal, so that no `Blocked` is settled on before the logger throws.
            fetchPath("/blank", { retryRules: { maxAttempts: 2, empty: ["new-session"] } }).pipe(
              Effect.provide(Logger.layer([throwingOnRetry], { mergeWithExisting: true }))
            )
          )
          assert.isTrue(
            Exit.isFailure(broken) &&
              broken.cause.reasons.some((reason) =>
                reason._tag === "Die" && reason.defect instanceof Error && reason.defect.message === "the sink broke"
              )
          )
          // A refusal that replaces itself with Chrome's own page for a response without a body: neither cleared nor
          // expired. That page is empty, so a new Session follows, whose refusal does the same.
          const errorPage = yield* waitsOf(() => Effect.exit(fetchPath("/refusal-to-bodiless")))
          assert.deepStrictEqual(errorPage.waits.map(({ outcome }) => outcome), ["error-page", "error-page"])
          // A refusal that replaces itself with a page the browser cannot load: judging it fails the attempt.
          const failed = yield* waitsOf(() => Effect.flip(fetchPath("/refusal-failed-replacement")))
          assert.strictEqual(failed.value._tag, "NavigationFailed")
          assert.deepStrictEqual(failed.waits.map(({ outcome }) => outcome), ["failed"])
        }))

      it.effect("tags each diagnosis's lines with a request id of its own, as a Fetch's are", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const both = yield* waitsOf(() =>
            Effect.all([fetcherDiagnose(`${origin}/article`), fetcherDiagnose(`${origin}/article`)], {
              concurrency: 2
            })
          )
          const ids = both.started.map(({ requestId }) => requestId)
          assert.lengthOf(ids, 2)
          assert.strictEqual(new Set(ids).size, 2)
          // Each diagnosis's last attempt carries its start's id.
          for (const id of ids) {
            assert.isString(id)
            assert.lengthOf(both.attempts.filter(({ requestId }) => requestId === id), 1)
          }
        }))

      it.effect("waits on a page its script fills after it was first judged empty, and returns what it fills it with", () =>
        Effect.gen(function*() {
          const { value: { data, meta }, waits } = yield* waitsOf(() => fetchPath("/filled-late"))
          assert.deepStrictEqual([meta.verdict, meta.mode, meta.attempts], ["ok", "headless", 1])
          assert.include(data.markdown ?? "", "Rivers of Europe")
          // The wait ended once the page had words, well before the 15 s `waitMs` allows it.
          assert.deepStrictEqual(waits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "cleared"]])
          assert.isBelow(Number(waits[0]?.["waitedMs"]), 10_000 * timeScale)
        }))

      it.effect("ends a wait on an empty page at `waitMs` though its renderer is busy, with the page last judged", () =>
        Effect.gen(function*() {
          const took = yield* Stopwatch.start
          const { value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/blank-busy", { timeoutMs: 40_000 * timeScale, retryRules: { empty: ["wait"], waitMs: 3_000 } })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts, data.markdown], ["empty", 1, ""])
          assert.deepStrictEqual(waits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "expired"]])
          // The renderer stays busy for 12 s, from 1 s or more into the wait: a read it holds ends with the wait.
          assert.isBelow(Number(waits[0]?.["waitedMs"]), 3_000 + 1_500 * timeScale)
          assert.isBelow(yield* took, 10_000 * timeScale)
        }))

      it.effect("runs a request's actions on an empty page at once, leaving them the page's time", () =>
        Effect.gen(function*() {
          const fill = `document.body.innerHTML = ${
            JSON.stringify(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)
          }`
          const { value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/blank", { timeoutMs: 5_000 * timeScale, actions: [{ type: "script", code: fill }] })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.include(data.markdown ?? "", "Rivers of Europe")
          assert.deepStrictEqual(waits, [])
        }))

      it.effect("waits on a blank page that goes on to a check, and then on the check, in one attempt", () =>
        Effect.gen(function*() {
          const { value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/blank-then-check", { retryRules: { maxAttempts: 1 } })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(waits.map(({ outcome }) => outcome), ["cleared", "cleared"])
          assert.strictEqual(waits[0]?.["verdict"], "empty")
        }))

      it.effect("waits on a check, and then on the page it leads to until its script fills it, in one attempt", () =>
        Effect.gen(function*() {
          const { value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/check-then-filled-late", { retryRules: { maxAttempts: 1 } })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.include(data.markdown ?? "", "Rivers of Europe")
          assert.deepStrictEqual(waits.map(({ outcome }) => outcome), ["cleared", "cleared"])
          assert.notStrictEqual(waits[0]?.["verdict"], "empty")
          assert.strictEqual(waits[1]?.["verdict"], "empty")
        }))

      it.effect("waits on a page the page went on to during its Screenshot until its script fills it", () =>
        Effect.gen(function*() {
          const { value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/screenshot-moves-to-filled-late", {
              screenshot: { area: "page" },
              retryRules: { maxAttempts: 1 }
            })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.isTrue(data.url.endsWith("/filled-late-after-capture"))
          assert.include(data.markdown ?? "", "Rivers of Europe")
          assert.deepStrictEqual(waits.map(({ outcome, verdict }) => [verdict, outcome]), [["empty", "cleared"]])
        }))

      it.effect("waits on a check that a page met during its Screenshot goes on to, after its wait as empty", () =>
        Effect.gen(function*() {
          const { value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/screenshot-moves-to-blank-then-check", {
              screenshot: { area: "page" },
              retryRules: { maxAttempts: 1 }
            })
          )
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 1])
          assert.include(data.markdown ?? "", "old stone bridges")
          assert.deepStrictEqual(waits.map(({ outcome }) => outcome), ["cleared", "cleared"])
          assert.strictEqual(waits[0]?.["verdict"], "empty")
          assert.notStrictEqual(waits[1]?.["verdict"], "empty")
        }))

      // The check met during the wait on the blank page it led to goes on to a page the browser cannot load, or
      // crashes its renderer, during the check's own wait: the Fetch ends as the page was last judged, refused.
      for (const how of ["failing", "crashing"] as const) {
        it.effect(`ends a refused page it asked for Blocked when the check met during its Screenshot is ${how}`, () =>
          Effect.gen(function*() {
            const error = yield* Effect.flip(fetchPath(`/screenshot-moves-to-blank-then-${how}-check`, {
              screenshot: { area: "page" },
              blockedPage: true,
              retryRules: { maxAttempts: 1 }
            }))
            assert.strictEqual(error._tag, "Blocked", error.message)
            if (error._tag === "Blocked") {
              assert.strictEqual(error.status, 403)
              assert.include(error.page?.markdown ?? "", "Checking")
              assert.notProperty(error.page, "screenshot")
            }
          }))
      }

      it.effect("follows a request's own empty rule in http, as a default rule it leaves to escalate alone", () =>
        Effect.gen(function*() {
          const own = yield* fetchPath("/blank", {
            mode: "http",
            retryRules: { maxAttempts: 2, empty: ["new-session"] }
          })
          assert.deepStrictEqual([own.meta.mode, own.meta.verdict, own.meta.attempts], ["http", "empty", 2])
          const byDefault = yield* fetchPath("/blank", { mode: "http" })
          assert.deepStrictEqual([byDefault.meta.mode, byDefault.meta.verdict, byDefault.meta.attempts], [
            "http",
            "empty",
            1
          ])
        }))

      it.effect("gives up a page that stays blank after a wait of `waitMs` in each of two Sessions", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const sent = () => received.filter(({ line }) => line.startsWith("GET /blank-stays ")).length
          const before = sent()
          const took = yield* Stopwatch.start
          const { attempts, value: { data, meta }, waits } = yield* waitsOf(() =>
            fetchPath("/blank-stays", { retryRules: { waitMs: 1_000 } })
          )
          assert.deepStrictEqual([meta.verdict, meta.mode, meta.attempts, data.markdown], ["empty", "headless", 2, ""])
          assert.deepStrictEqual(attempts.map(({ action, verdict }) => [verdict, action]), [
            ["empty", "new-session"],
            ["empty", undefined]
          ])
          // Each wait lasts `waitMs`, the last one's too, which nothing follows: never the request's whole time.
          assert.deepStrictEqual(waits.map(({ outcome, verdict }) => [verdict, outcome]), [
            ["empty", "expired"],
            ["empty", "expired"]
          ])
          // Timed from a moment after the wait's end was set, so up to a few milliseconds short of it.
          for (const wait of waits) assert.isAtLeast(Number(wait["waitedMs"]), 950)
          assert.isBelow(yield* took, 30_000 * timeScale)
          assert.strictEqual(sent() - before, 2)
        }))

      it.effect("returns a site's own error page and an empty page as results, with their status and Verdict", () =>
        Effect.gen(function*() {
          const gone = yield* fetchPath("/gone")
          assert.deepStrictEqual([gone.meta.status, gone.meta.verdict], [404, "ok"])
          assert.include(gone.data.markdown ?? "", "not here any more")
          const blank = yield* fetchPath("/blank")
          assert.deepStrictEqual([blank.meta.status, blank.meta.verdict], [200, "empty"])
          // Without a body, Chrome shows a page of its own, which is not the site's content.
          const bodiless = yield* fetchPath("/gone-without-body", { formats: ["markdown", "rawHtml"] })
          assert.deepStrictEqual(
            [bodiless.meta.status, bodiless.meta.verdict, bodiless.data.markdown, bodiless.data.rawHtml],
            [404, "empty", "", ""]
          )
        }))

      it.effect("reads a page once each wait condition holds, checked from the end of its default wait", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          // What the page's HTML holds when it is read, with each condition and without one.
          const cases = [
            ["/late", undefined, "Waiting", "Late paragraph"],
            ["/late", { type: "selector", selector: "#late" }, "Late paragraph", undefined],
            ["/late", { type: "text", text: "Late paragraph" }, "Late paragraph", undefined],
            ["/late", { type: "time", ms: lateMs + 500 }, "Late paragraph", undefined],
            // With no condition, a page quiet with a request still open is waited on until its network is idle.
            ["/data-late", undefined, "Data from the server", ">Loading<"],
            ["/data-late", { type: "networkQuiet" }, "Data from the server", undefined],
            // An attached element holds as soon as it is there, hidden or not.
            ["/shown-late", { type: "selector", selector: "#price" }, ">Loading<", "Price: 10 euros"],
            ["/shown-late", { type: "selector", selector: "#price", visible: true }, "Price: 10 euros", undefined]
          ] as const
          const results = yield* Effect.forEach(cases, ([path, waitFor]) =>
            fetcher.fetch(
              Schema.decodeUnknownSync(FetchRequest)({
                url: `${origin}${path}`,
                formats: ["rawHtml"],
                timeoutMs: 15_000 * timeScale,
                ...(waitFor === undefined ? {} : { waitFor })
              })
            ), { concurrency: 4 })
          for (const [index, [path, waitFor, holds, lacks]] of cases.entries()) {
            const { data, meta } = results[index] ?? assert.fail("no result")
            const name = `${path} ${JSON.stringify(waitFor)}`
            assert.deepStrictEqual([data.url, meta.status, meta.verdict, meta.attempts], [
              `${origin}${path}`,
              200,
              "ok",
              1
            ], name)
            assert.include(data.rawHtml, holds, name)
            if (lacks !== undefined) assert.notInclude(data.rawHtml, lacks, name)
          }
        }))

      it.effect("fails with Timeout, and tries nothing else, when a wait condition does not hold in the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeWaitingSite
          const timeoutMs = 3_000 * timeScale
          const cases = [
            ["/late?case=selector", { type: "selector", selector: "#never" }, "the element #never"],
            [
              "/hidden?case=visible",
              { type: "selector", selector: "#price", visible: true },
              "the element #price to be visible"
            ],
            ["/late?case=text", { type: "text", text: "Never written" }, "the text \"Never written\""],
            ["/never-quiet?case=network", { type: "networkQuiet" }, "the network to go quiet"]
          ] as const
          yield* Effect.forEach(cases, ([path, waitFor, condition]) =>
            Effect.gen(function*() {
              const startedAt = yield* Clock.currentTimeMillis
              const error = yield* Effect.flip(
                fetcher.fetch(Schema.decodeUnknownSync(FetchRequest)({ url: `${origin}${path}`, timeoutMs, waitFor }))
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.strictEqual(error._tag, "Timeout", path)
              assert.strictEqual(error._tag === "Timeout" ? error.timeoutMs : 0, timeoutMs, path)
              assert.include(error.message, `was not ready in time: the wait for ${condition} did not end`, path)
              // It waits out the page's time, the tenth kept for reading and rendering aside.
              assert.isAtLeast(tookMs, timeoutMs * 0.85, path)
              assert.isBelow(tookMs, timeoutMs, path)
              assert.strictEqual(received.filter((url) => url === path).length, 1, path)
            }), { concurrency: "unbounded" })
        }))

      it.effect("gives up a check of its wait condition that the browser has not answered by the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          // Closing a page whose renderer has stopped takes about half a second, which the tenth kept leaves room for.
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/hangs-late`,
                timeoutMs,
                waitFor: { type: "text", text: "Never written" }
              })
            )
          )
          assert.strictEqual(error._tag, "Timeout")
          assert.include(error.message, "the wait for the text \"Never written\" did not end within the page's time")
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs)
        }))

      it.effect("fails at once with Timeout when the time to wait cannot end within the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const timeoutMs = 10_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({ url: `${origin}/late`, timeoutMs, waitFor: { type: "time", ms: timeoutMs } })
            )
          )
          assert.strictEqual(error._tag, "Timeout")
          assert.include(error.message, `the wait for ${timeoutMs} ms did not end within the page's time`)
          // Once the page is loaded and judged, not when its time runs out.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs / 2)
        }))

      it.effect("counts no frame's request for the network to go quiet, as the default wait counts none", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeWaitingSite
          const { meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/framed`,
              timeoutMs: 15_000 * timeScale,
              waitFor: { type: "networkQuiet" }
            })
          )
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          // The frame's request went out before the page loaded, and never ended.
          assert.include(received, "/hang")
        }))

      it.effect("waits for the condition on each page of a request of several URLs", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const urls = [`${origin}/late?page=1`, `${origin}/late?page=2`]
          const { data: { pages } } = yield* fetcher.fetchUrls(
            Schema.decodeUnknownSync(FetchUrlsRequest)({
              urls,
              formats: ["rawHtml"],
              waitFor: { type: "selector", selector: "#late" }
            })
          )
          assert.deepStrictEqual(pages.map((fetched) => fetched.url), urls)
          for (const fetched of pages) {
            assert.strictEqual(fetched.status, "succeeded", fetched.url)
            assert.include(fetched.status === "succeeded" ? fetched.data.rawHtml : "", "Late paragraph", fetched.url)
          }
        }))

      it.effect("refuses a selector the browser cannot read before asking for the page", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeWaitingSite
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${origin}/late`, waitFor: { type: "selector", selector: "p[[" } }))
          )
          assert.deepStrictEqual([error._tag, error.message], [
            "InvalidRequest",
            "The browser cannot read the selector p[["
          ])
          assert.deepStrictEqual(received, [])
        }))

      it.effect("judges a block before its wait condition, as without one", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/refused`,
                waitFor: { type: "selector", selector: "#never" },
                retryRules: { blocked: [] }
              })
            )
          )
          assert.strictEqual(error._tag, "Blocked", error.message)
        }))

      it.effect("reads the document a page goes on to while its wait condition is waited for, with that document's status", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeWaitingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/replaced-late`,
              formats: ["rawHtml"],
              waitFor: { type: "time", ms: lateMs + 1_000 }
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/replacement`, 203, "ok"])
          assert.include(data.rawHtml, "Replacement document")
          assert.notInclude(data.rawHtml, "First document")
        }))
    }
  )

  // The Site's requests start at least `intervalMs` apart: the second attempt
  // starts well before the page's deadline, and the third could start only
  // after it, so it never begins.
  const intervalMs = 5_500 * timeScale
  layer(
    fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), {
      siteLimits: { maxInFlight: 1_000, intervalMs, backoffMs: 0, maxBackoffMs: 0 }
    }),
    { excludeTestServices: true }
  )("and a Site whose requests start far apart", (it) => {
    it.effect("fails with Blocked when a retry with no answer is followed by one its Site gives no turn in time", () =>
      Effect.gen(function*() {
        // The second attempt is not answered within its share of the time, which
        // its `timeout` rule's `new-session` leaves for a third; that third gets
        // no turn before the deadline, so the second is the last that began.
        const site = yield* answeringInTurn([refusedWithoutBody])
        const fetcher = yield* Fetcher.Fetcher
        const refused = yield* Effect.flip(fetcher.fetch(
          yield* request({
            url: `${site.origin}/refused-then-held`,
            timeoutMs: 10_000 * timeScale,
            retryRules: { blocked: ["new-session"], timeout: ["new-session"] }
          })
        ))
        assert.strictEqual(site.asked(), 2)
        assertRefused(refused, 2)
      }))
  })
})
