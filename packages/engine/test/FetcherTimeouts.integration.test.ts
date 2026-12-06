// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Clock, Effect } from "effect"
import * as Fetcher from "../src/Fetcher.ts"
import {
  executablePath,
  fetcherLayer,
  lateMs,
  loggedIn,
  makeActingSite,
  makeScriptingSite,
  request
} from "./Fetchers.ts"
import { timeScale } from "./TimeScale.ts"

// Four of the Fetcher's tests with a browser that bound a Fetch on the wall
// clock and have failed on a loaded machine: the wait past a command's usual
// 30 seconds, a Fetch's end within the request's time when a script never
// settles or leaves a loop behind, and its end by its own time while its
// page's Formats are made, a case made again when its set-up overruns the
// page's time. They are a file of their own, so that they can be run and
// counted by themselves. Other tests bound a Fetch on the wall clock too, and
// a new one goes into the file of its group, as they are; it comes here only
// once it has failed so. What they share with the other Fetcher files is in
// Fetchers.ts.

/**
 * How far past its `timeoutMs` a Fetch may answer, as these tests time it,
 * when its own time ends it: it answers as its timer fires, and the Engine's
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

/**
 * How far past its `timeoutMs` the Fetch of the page whose Formats outlast
 * their time may answer, the one case here measured beside test suites
 * starting on the CI machine. Twice the largest time past `timeoutMs` among
 * the 20 Fetches whose own timer ended them, ten of each Mode, on 2026-11-29:
 * 19 ms. They ran beside two unit suites starting together every 45 s, in a
 * container of the CI runner's image at a quarter of the runners' CPU weight,
 * the machine 64 to 75% busy on average and up to 97%. It bounds how late
 * the timer answers, not how busy the machine is: an answer seconds late
 * still fails. `answerLatenessMs` was counted on this same page, beside 64
 * busy processes; the two script cases keep it, though no count measured
 * them under such load.
 */
const formatsAnswerLatenessMs = 2 * 19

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

      // Not under ASan, which scales the other tests' times: preparing a Session there takes longer than this
      // test's one second, so the Fetch would end before it came to the page's Formats.
      it.effect.skipIf(timeScale > 1)(
        "answers as its own time ends, within the allowance, when its page's Formats take longer than the time kept for them",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeScriptingSite
            // Not scaled: the Formats are made in the Engine's own process, which no variant of the browser slows.
            const timeoutMs = 1_000
            // Each is still making the page's Formats, in a worker or on the Engine's thread, when its time ends, so
            // that its own timer ends it in every run, as it ends the other cases only in a few. Made in a request of
            // 5 seconds, these Formats took the request 1.3 seconds or more, so a load that ended past the time, and
            // gave the same error as the timer, would answer far past the allowance.
            //
            // The page reaches its Formats only once its Session is prepared and its 21 MB are loaded and read, all
            // within nine tenths of the second. On a machine whose threads other work fills for a few seconds, as a
            // test suite's start beside it does, that set-up can overrun: the Fetch then ends at the page's deadline,
            // with one of these errors, and the timer this case is about never runs against the Formats. Such a run
            // tells nothing of the case, so it is made again, at most `tries` times in all, and said in the output,
            // so that a machine growing slower is seen. A run that reaches the Formats is held to the bounds below.
            const tries = 3
            const page = `${origin}/long`
            const overrunMessages = [
              `${page} did not answer in time`,
              `${page} answered, but its page did not come in time`,
              `No time was left to load ${page} after preparing its Session`,
              `The Session to load ${page} was not prepared in the page's time`
            ]
            yield* Effect.forEach(["http", "headless"] as const, (mode) =>
              Effect.gen(function*() {
                for (let tried = 1;; tried += 1) {
                  const startedAt = yield* Clock.currentTimeMillis
                  const error = yield* Effect.flip(
                    fetcher.fetch(yield* request({ url: `${page}?mode=${mode}`, mode, timeoutMs }))
                  )
                  const tookMs = (yield* Clock.currentTimeMillis) - startedAt
                  if (tried < tries && error._tag === "Timeout" && overrunMessages.includes(error.message)) {
                    yield* Effect.logWarning("The case's set-up overran its page's time, so it is made again").pipe(
                      Effect.annotateLogs({ mode, tried, tries, tookMs, error: error.message })
                    )
                    continue
                  }
                  const label = `${mode}, try ${tried} of ${tries}`
                  assert.deepStrictEqual(
                    [error._tag, error.message],
                    ["Timeout", `The fetch took longer than ${timeoutMs} ms`],
                    label
                  )
                  assert.isAtLeast(tookMs, timeoutMs, label)
                  assert.isAtMost(tookMs, timeoutMs + formatsAnswerLatenessMs, label)
                  return
                }
              }), { concurrency: "unbounded" })
          })
      )
    }
  )
})
