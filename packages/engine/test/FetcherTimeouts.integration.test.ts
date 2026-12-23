// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Connection } from "@xrio-ai/driver"
import { Clock, Context, Duration, Effect, Exit, FileSystem, Layer, Option, Tracer } from "effect"
import { TestClock } from "effect/testing"
import ChildProcess from "node:child_process"
import { createServer } from "node:http"
import { syncBuiltinESMExports } from "node:module"
import { vi } from "vitest"
import * as Fetcher from "../src/Fetcher.ts"
import * as Monotonic from "../src/Monotonic.ts"
import { ArticleSite, engineLayer as articleEngineLayer } from "./ArticleSite.ts"
import { page } from "./BlockSite.ts"
import {
  engineLayer,
  executablePath,
  fetcherLayer,
  lateMs,
  loggedIn,
  makeActingSite,
  makeScriptingSite,
  paragraph,
  request
} from "./Fetchers.ts"
import { listen, makeStalledSite, makeTextSite } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"
import { withMonotonicTime } from "./WallClock.ts"

// These cases cover the deadlines of a Fetch whose page is still running an
// Action, reading its document or making its Formats.

/**
 * How far past its `timeoutMs` a Fetch may answer, as these tests time it,
 * in the wall-clock script cases. It answers as its timer fires, and the Engine's
 * thread runs the timer, and the answer after it, late while other work
 * holds the thread, as other Fetches' work does here. Twice the largest time
 * past `timeoutMs`, as the tests time it, among the Fetches the Fetch's own
 * timer ended in the count beside 64 busy processes in the CI runner's
 * image, a stand-in for a browser build's load, on the current timer: 7 ms,
 * of the 40 Fetches whose own time ended them in 20 runs of these tests, all
 * of the page whose Formats outlast their time. Counts on earlier versions
 * of the timer gave 3.99 to 7 ms.
 */
const answerLatenessMs = 2 * 7

/** `url` on a local site, as localhost: a Site apart from the one its sites are as 127.0.0.1. */
const asLocalhost = (url: string) => url.replace("127.0.0.1", "localhost")

const spawn = ChildProcess.spawn
const holdRender = new URL("./HoldFormatsRender.ts", import.meta.url).href

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect(
        "waits past a command's usual 30 seconds for an action's handler, its navigation and a long task, by the page's time",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeActingSite
            // How long a handler, a navigation or a long task holds the page: past a command's 30 seconds, and scaled
            // with the pages' times, so that it fits within the long page's and outlasts the short page's at every scale.
            const longMs = 32_000 * timeScale
            const longTimeoutMs = 60_000 * timeScale
            // Long enough for the wait before a click on a loaded machine, and for the half second it takes to close a
            // page whose renderer a handler holds, within the tenth kept; shorter than the hold.
            const shortTimeoutMs = 15_000 * timeScale
            // A long task of 28 seconds, within a command's 30 seconds wherever the wait's first check lands in it, so
            // that the browser answers the check it holds as the task ends, having held it about 26 seconds. With L the
            // time the page takes to load, from the request's start: the task begins `lateMs` after it and ends at
            // L + `lateMs` + 28 s, the element comes 2 s later, and a check that came as long after the task as the hold
            // would come about 26 s after its end. The wait ends at the page's deadline, nine tenths of the request's
            // time, since the last tenth is kept for reading the page. It must fall past the element and before such a
            // check. A margin of 16 s puts it 11.45 s after the task's end, less L, in a release build. In a run under
            // ASan (`lateMs` 4.5 s) with 30 s of margin, beside this case's other long tasks, the element was found
            // 48.0 s into the request, past the 43.65 s deadline a margin of 16 s gives, so the page loaded in about
            // 13.5 s. 7 s more for each step of `timeScale`, 30 s in all, put the deadline at 56.25 s: past the element
            // whenever L is under 21.75 s, and before such a check at any L while the first check is held about 26 s.
            // The case does not measure that hold, and a first check that comes later is held for less, so under ASan
            // the deadline rules out such a check only at loads near the measured one: the release build's deadline,
            // which CI runs, is the case's guard. A whole `timeScale`, 48 s, would put the ASan deadline at 72.45 s,
            // past a check that comes 26 s after the task whenever L is under 13.95 s.
            const withinMs = 28_000
            const withinTimeoutMs = lateMs + withinMs + 16_000 + 7_000 * (timeScale - 1)
            // A wait for the element the page adds 2 seconds after a long task of `lengthMs`: its first check is
            // held, answers no, and the next comes soon after the task, not as long after as the hold.
            const afterTask = (lengthMs: number, timeoutMs: number, label: string) =>
              Effect.gen(function*() {
                const { meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${lengthMs}&case=${label}`,
                    timeoutMs,
                    actions: [
                      { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                      { type: "wait", for: { type: "selector", selector: "#after-task" } }
                    ]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
              })
            yield* Effect.all([
              // A click whose handler holds the page past 30 seconds, and one whose navigation answers after them.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?busy=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    actions: [{ type: "click", selector: "#busy-click" }]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
                assert.include(loggedIn(data.rawHtml), "busy click done")
              }),
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?slow=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    actions: [{ type: "click", selector: "#slow-link" }]
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict], [`${origin}/slow-document`, "ok"])
                assert.include(data.rawHtml, "Slow document")
              }),
              // A click that comes while the page runs a long task, which holds every read of it past 30 seconds.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    actions: [
                      { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                      { type: "click", selector: "#button" }
                    ]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
                assert.include(loggedIn(data.rawHtml), "click button true")
              }),
              Effect.gen(function*() {
                const startedAt = yield* Clock.currentTimeMillis
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?longtask=${longMs}&case=expires`,
                      timeoutMs: shortTimeoutMs,
                      actions: [
                        { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                        { type: "click", selector: "#button" }
                      ]
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}/acting: actions[1], a click on #button did not end within the page's time`
                ])
                assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, shortTimeoutMs)
              }),
              // A wait for an element that comes while the page runs a long task, which holds each check of it.
              Effect.gen(function*() {
                const { meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${longMs}&case=wait`,
                    timeoutMs: longTimeoutMs,
                    actions: [
                      { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                      { type: "wait", for: { type: "selector", selector: "#button" } }
                    ]
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
              }),
              Effect.gen(function*() {
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?longtask=${longMs}&case=wait-expires`,
                      timeoutMs: shortTimeoutMs,
                      actions: [
                        { type: "wait", for: { type: "time", ms: lateMs + 1_000 } },
                        { type: "wait", for: { type: "selector", selector: "#button" } }
                      ]
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}/acting: actions[1], the wait for the element #button did not end within the page's time`
                ])
              }),
              // A long task past a command's limit, which holds the first check past it or answers it as it ends,
              // as the check comes; and one within the limit, which always answers it, its time counting the hold.
              afterTask(longMs, longTimeoutMs, "after-task"),
              afterTask(withinMs, withinTimeoutMs, "after-task-within"),
              // A handler that holds the page past its time ends with a timeout that names its action.
              Effect.gen(function*() {
                const startedAt = yield* Clock.currentTimeMillis
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?busy=${longMs}&case=expires`,
                      timeoutMs: shortTimeoutMs,
                      actions: [{ type: "click", selector: "#busy-click" }]
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}/acting: actions[0], a click on #busy-click did not end within the page's time`
                ])
                assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, shortTimeoutMs)
              })
            ], { concurrency: "unbounded", discard: true })
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "reads a page past a command's usual 30 seconds, by the page's time, when the page holds its read or a frame's set-up, or its site its answer",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            // Past the time the browser is given to answer one command, which no time scale changes.
            const holdMs = Duration.toMillis(Connection.defaultTimeout) + 5_000
            const timeoutMs = 60_000 * timeScale
            const article = `<h1>Held</h1><p>${paragraph}</p>`
            const server = createServer((incoming, response) => {
              const { pathname } = new URL(incoming.url ?? "/", "http://127.0.0.1")
              const answer = (body: string) =>
                response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(body))
              if (pathname === "/long-task") {
                // A long task that begins as the page loads, which holds every read of the page until it ends.
                answer(
                  `${article}<script>addEventListener("load", () => setTimeout(() => { const end = Date.now() + ${holdMs}; while (Date.now() < end) {} }, 0))</script>`
                )
              } else if (pathname === "/framed") {
                // A frame of another site that runs a long task as it loads, and, once it has begun, a second frame
                // of that site, which shares its renderer and so waits on the task to be set up.
                const other = `http://localhost:${new URL(`http://${incoming.headers.host}`).port}`
                answer(
                  `${article}<iframe src="${other}/busy-frame"></iframe><script>addEventListener("load", () => setTimeout(() => document.body.append(Object.assign(document.createElement("iframe"), { src: "${other}/frame" })), 2000))</script>`
                )
              } else if (pathname === "/busy-frame") {
                answer(
                  `<p>Busy</p><script>addEventListener("load", () => setTimeout(() => { const end = Date.now() + ${holdMs}; while (Date.now() < end) {} }, 0))</script>`
                )
              } else if (pathname === "/frame") {
                answer("<p>Frame</p>")
              } else if (pathname === "/slow-answer") {
                // A site that holds its answer, headers and all.
                setTimeout(() => answer(article), holdMs)
              } else response.writeHead(404).end()
            })
            const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
            const cases = [
              ["/long-task", "headless"],
              ["/slow-answer", "headless"],
              ["/slow-answer", "http"],
              ["/framed", "headless"]
            ] as const
            const outcomes = yield* Effect.forEach(cases, ([path, mode]) =>
              Effect.gen(function*() {
                const startedAt = yield* Clock.currentTimeMillis
                const outcome = yield* Effect.result(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}${path}`,
                      mode,
                      timeoutMs,
                      formats: ["rawHtml"],
                      // On the page past the second frame's set-up.
                      ...(path === "/framed"
                        ? { actions: [{ type: "wait", for: { type: "time", ms: holdMs + 5_000 } }] }
                        : {})
                    })
                  )
                )
                const tookMs = (yield* Clock.currentTimeMillis) - startedAt
                return outcome._tag === "Success"
                  ? `${path} in ${mode}: ${outcome.success.meta.verdict}, ${
                    outcome.success.data.rawHtml?.includes(paragraph) === true ? "read" : "not read"
                  }`
                  : `${path} in ${mode}: ${outcome.failure._tag} after ${tookMs} ms, ${outcome.failure.message}`
              }), { concurrency: "unbounded" })
            assert.deepStrictEqual(outcomes, cases.map(([path, mode]) => `${path} in ${mode}: ok, read`))
          }),
        { timeout: 90_000 * timeScale }
      )

      it.effect("fails with Timeout within the request's time when a script never settles, or never ends", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeScriptingSite
          const timeoutMs = 5_000 * timeScale
          // A loop holds the page's renderer, and every command to the page with it, until the script is stopped.
          const cases = [["settles", "await new Promise(() => {})"], ["ends", "while (true) {}"]] as const
          yield* Effect.forEach(cases, ([label, code]) =>
            Effect.gen(function*() {
              const path = `/scripting?case=${label}`
              const startedAt = yield* Clock.currentTimeMillis
              const error = yield* Effect.flip(
                fetcher.fetch(
                  yield* request({ url: `${origin}${path}`, timeoutMs, actions: [{ type: "script", code }] })
                )
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.deepStrictEqual(
                [error._tag, error.message],
                ["Timeout", `${origin}/scripting: actions[0], the script did not end within the page's time`],
                label
              )
              assert.isAtLeast(tookMs, timeoutMs * 0.85, label)
              assert.isAtMost(tookMs, timeoutMs + answerLatenessMs, label)
              assert.strictEqual(received.filter((url) => url === path).length, 1, label)
            }), { concurrency: "unbounded" })
        }))

      it.effect(
        "fails with Timeout, saying why, at the page's time when the page goes on replacing its document, or an element read, between a read's commands",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            // A page that sends itself to itself as soon as each of its documents has loaded, and one that takes an
            // element the Verdict measures out of its document, and puts a copy in its place, in task after task.
            const { origin } = yield* makeTextSite({
              "/replaces-itself": {
                status: 200,
                type: "text/html",
                body: "<!doctype html><script>onload = () => location.replace(location.href)</script>"
              },
              // A page that shows only a frame, beside an element drawn transparent that it replaces in task after task,
              // which the read of the frame that fills the page looks into.
              "/a-frame-beside-a-replaced-element": {
                status: 200,
                type: "text/html",
                body: "<!doctype html><iframe src=\"/framed\" style=\"position: fixed; inset: 0; width: 100%;"
                  + " height: 100%; border: 0\"></iframe><div class=\"clear\" style=\"opacity: 0; position: fixed;"
                  + " left: 0; top: 0; width: 8px; height: 8px\"></div><script>onmessage = () => {"
                  + " const old = document.querySelector(\".clear\"); old.replaceWith(old.cloneNode(true));"
                  + " postMessage(0) }; postMessage(0)</script>"
              },
              "/framed": { status: 200, type: "text/html", body: "<!doctype html><h1>The frame's document</h1>" },
              "/replaces-an-element": {
                status: 200,
                type: "text/html",
                // In tasks run back to back, which no clamp spaces as it does timers.
                body: "<!doctype html><div class=\"captcha-box\" style=\"width: 10px; height: 10px\"></div>"
                  + "<script>onmessage = () => { const old = document.querySelector(\".captcha-box\");"
                  + " old.replaceWith(old.cloneNode(true)); postMessage(0) }; postMessage(0)</script>"
              }
            })
            const timeoutMs = 5_000 * timeScale
            const cases = [
              ["/replaces-itself", "its document"],
              ["/replaces-an-element", "the elements read in its document"],
              ["/a-frame-beside-a-replaced-element", "the elements read in its document"]
            ] as const
            // One after another: two pages that run their tasks back to back, in one browser beside a page that sends
            // itself to itself, hold the reads of that page past its request's time, so that it says nothing of why.
            yield* Effect.forEach(cases, ([path, taken]) =>
              Effect.gen(function*() {
                const startedAt = yield* Clock.currentTimeMillis
                const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: `${origin}${path}`, timeoutMs })))
                const tookMs = (yield* Clock.currentTimeMillis) - startedAt
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `${origin}${path} went on replacing ${taken} as it was read, for the whole of the page's time, so no read of it ended`
                ], path)
                // At the page's time, which leaves the rest of the request's for its Formats.
                assert.isAtLeast(tookMs, Fetcher.pageTimeMs({ timeoutMs }) * 0.85, path)
                assert.isAtMost(tookMs, timeoutMs + answerLatenessMs, path)
              }))
          })
      )

      it.effect("fails with Timeout, saying why, when a wait for a visible element ends with the page replacing it as it is checked", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          // An element drawn and shown, which the page takes out of its document, and puts a copy in its place of,
          // in task after task.
          const { origin } = yield* makeTextSite({
            "/replaces-the-price": {
              status: 200,
              type: "text/html",
              body: "<!doctype html><h1>Rivers</h1><p class=\"price\" style=\"width: 100px; height: 20px\">9</p>"
                + "<script>onmessage = () => { const old = document.querySelector(\".price\");"
                + " old.replaceWith(old.cloneNode(true)); postMessage(0) }; postMessage(0)</script>"
            }
          })
          const timeoutMs = 5_000 * timeScale
          const error = yield* Effect.flip(fetcher.fetch(
            yield* request({
              url: `${origin}/replaces-the-price`,
              timeoutMs,
              waitFor: { type: "selector", selector: ".price", visible: true }
            })
          ))
          assert.deepStrictEqual([error._tag, error.message], [
            "Timeout",
            `${origin}/replaces-the-price was not ready in time: the wait for the element .price to be visible did not`
            + " end within the page's time, as the page went on replacing the elements read in its document as it was"
            + " checked"
          ])
        }))

      it.effect("ends its live load by the moment its caller gives, with what it used, when that comes before its own time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, requests } = yield* makeStalledSite("Never more than this")
          const endsByMs = 5_000 * timeScale
          const endsBy = Monotonic.after(yield* Monotonic.now, endsByMs)
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: origin, mode: "http", timeoutMs: 4 * endsByMs }), { endsBy })
          )
          const ended = yield* Monotonic.now
          assert.strictEqual(error._tag, "Timeout")
          assert.isAtMost(ended - endsBy, answerLatenessMs)
          // Its attempt began, and the error counts it, with the Session it used.
          assert.strictEqual(requests(), 1)
          assert.isTrue(error._tag === "Timeout" && error.meta !== undefined && error.meta.attempts >= 1)
        }))

      it.effect("ends its live load by the moment its caller gives, though the thread is held between its reading of the clock and its timer", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeStalledSite("Never more than this")
          // The Fetch's clock leaps a second as its live load's time limit begins, as when the thread is held there,
          // before the timer is armed.
          const leapMs = 1_000
          const base = yield* Clock.Clock
          let offset = 0n
          const clock = withMonotonicTime(base, () => base.monotonicTimeNanosUnsafe() + offset)
          const tracer = Tracer.make({
            span(options) {
              if (offset === 0n && options.name.startsWith("TimeLimit.")) offset = BigInt(leapMs) * 1_000_000n
              return Tracer.nativeTracer.span(options)
            }
          })
          const endsByMs = 5_000 * timeScale
          const endsBy = Monotonic.after(yield* Monotonic.now, endsByMs)
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: origin, mode: "http", timeoutMs: 4 * endsByMs }), { endsBy }).pipe(
              Effect.provideService(Tracer.Tracer, tracer),
              Effect.provideService(Clock.Clock, clock)
            )
          )
          // Read on the Fetch's clock, past the leap, which counts against the moment it was given.
          const ended = yield* Monotonic.now.pipe(Effect.provideService(Clock.Clock, clock))
          assert.strictEqual(offset, BigInt(leapMs) * 1_000_000n)
          assert.strictEqual(error._tag, "Timeout")
          assert.isAtMost(ended - endsBy, answerLatenessMs)
        }))

      it.effect("checks its turn against the moment its caller gives, less what its time keeps after its page, and asks a Site held past it for nothing", () =>
        Effect.gen(function*() {
          const { origin, requests } = yield* makeStalledSite("Never more than this")
          // Both as localhost, one Site apart from the echo endpoint's: one page holds it by its 429's Retry-After.
          const endsByMs = 5_000 * timeScale
          const retryAfterMs = Math.round(0.8 * endsByMs / 1_000) * 1_000
          const site = yield* makeTextSite({
            "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
            "/busy": {
              status: 429,
              body: "Too many requests",
              headers: { "retry-after": String(retryAfterMs / 1_000) }
            }
          })
          const engine = yield* Layer.build(engineLayer({
            echoEndpoint: `${site.origin}/trace`,
            siteLimits: { intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, honorRetryAfter: true }
          }))
          const fetcher = Context.get(engine, Fetcher.Fetcher)
          yield* Effect.flip(fetcher.fetch(
            yield* request({ url: asLocalhost(`${site.origin}/busy`), mode: "http", retryRules: { maxAttempts: 1 } })
          ))
          // Its time, four times what is left until the moment given, keeps a tenth of it, two fifths of what is
          // left, after its page, so that its turn is checked against three fifths of the way there; the Site is held
          // until about four fifths of the way, between the two, and where its time alone would let its turn wait.
          const startedAt = yield* Monotonic.now
          const endsBy = Monotonic.after(startedAt, endsByMs)
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: asLocalhost(origin), mode: "http", timeoutMs: 4 * endsByMs }), {
              endsBy
            })
          )
          const ended = yield* Monotonic.now
          assert.strictEqual(error._tag, "Timeout")
          // Ended at once, its page never asked for, nor its turn waited for.
          assert.strictEqual(requests(), 0)
          assert.isBelow(ended - startedAt, 0.6 * endsByMs)
        }))

      it.effect("ends within the request's time when a script leaves a loop behind that holds the renderer", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeScriptingSite
          // The loop begins once the script's value has come, before the page is read or after: the page is then
          // read, or its read waits out the page's time. Either way its closing would wait on the renderer.
          // An interval's loop comes again after each stop.
          const cases = [["setTimeout", 0, 5_000], ["setTimeout", 50, 5_000], ["setInterval", 10, 5_000]] as const
          yield* Effect.forEach(cases, ([timer, delayMs, givenMs]) =>
            Effect.gen(function*() {
              const timeoutMs = givenMs * timeScale
              const startedAt = yield* Clock.currentTimeMillis
              const outcome = yield* Effect.result(
                fetcher.fetch(
                  yield* request({
                    url: `${origin}/scripting?case=${timer}-${delayMs}-${givenMs}`,
                    timeoutMs,
                    actions: [{ type: "script", code: `${timer}(() => { while (true) {} }, ${delayMs})\nreturn 1` }]
                  })
                )
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.include(
                ["Success", "Timeout"],
                outcome._tag === "Success" ? "Success" : outcome.failure._tag,
                `${timer} ${delayMs} ${givenMs}`
              )
              if (outcome._tag === "Success") {
                assert.deepStrictEqual(outcome.success.data.scripts, [{ index: 0, value: 1 }])
              }
              assert.isAtMost(tookMs, timeoutMs + answerLatenessMs, `${timer} ${delayMs} ${givenMs}`)
            }), { concurrency: "unbounded" })
        }))
    }
  )

  for (const mode of ["http", "headless"] as const) {
    it.live(
      `answers at the deadline while a Content worker is making the page's Formats in ${mode} Mode`,
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* fileSystem.makeTempDirectoryScoped()
          const entered = `${directory}/render-entered`
          const workerScript = /[/\\]content[/\\]src[/\\]Worker\.ts$/

          // Keep the actual worker and its IPC. The preload holds only the article's render, inside the worker.
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const spy = vi.spyOn(ChildProcess, "spawn").mockImplementation((file, args, options) => {
                const script = Array.isArray(args) ? args.findIndex((arg) => workerScript.test(arg)) : -1
                if (script < 0) return spawn(file, args, options)
                const workerArgs = [...args]
                workerArgs.splice(script, 0, "--import", holdRender)
                return spawn(file, workerArgs, {
                  ...options,
                  env: { ...options?.env, XRIO_TEST_FORMATS_ENTERED: entered }
                })
              })
              syncBuiltinESMExports()
              return spy
            }),
            (spy) =>
              Effect.sync(() => {
                spy.mockRestore()
                syncBuiltinESMExports()
              })
          )

          yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const site = yield* ArticleSite
            const timeoutMs = 5_000
            const options = yield* request({ url: site.url("127.0.0.1", "/long"), mode, timeoutMs })
            const startedAt = yield* Clock.currentTimeMillis
            const fetch = yield* Effect.forkChild(fetcher.fetch(options))
            // The test clock moves with the live one until the render is entered: a page read in a browser first
            // waits for its network to stay quiet for a while, measured on the Engine's clock, which would
            // otherwise never move. The time it moves counts against the Fetch's deadline.
            while (!(yield* fileSystem.exists(entered))) {
              assert.isUndefined(fetch.pollUnsafe(), "Fetch ended before the article entered the worker's render")
              yield* TestClock.withLive(Effect.sleep("10 millis"))
              yield* TestClock.adjust("10 millis")
            }
            const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt
            assert.isBelow(elapsedMs, timeoutMs - 1, "The render was entered only at the Fetch's deadline")

            yield* TestClock.adjust(timeoutMs - elapsedMs - 1)
            assert.isUndefined(fetch.pollUnsafe(), "Fetch answered before its deadline")
            yield* TestClock.adjust(1)
            const exit = fetch.pollUnsafe()
            assert.isDefined(exit, "Fetch was still waiting for the held render at its deadline")
            const error = exit && Option.getOrUndefined(Exit.findErrorOption(exit))
            assert.deepStrictEqual(
              error && [error._tag, error.message],
              ["Timeout", `The fetch took longer than ${timeoutMs} ms`]
            )
          }).pipe(
            Effect.provide([
              TestClock.layer({ warningDelay: "1 minute" }),
              articleEngineLayer({ contentWorkers: 1 })
            ])
          )
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      { timeout: 60_000 }
    )
  }
})
