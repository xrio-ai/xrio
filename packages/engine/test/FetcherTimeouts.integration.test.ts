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

// Three of the Fetcher's tests with a browser that bound a Fetch on the wall
// clock and have failed on a loaded machine: the wait past a command's usual
// 30 seconds, and a Fetch's end within the request's time when a script never
// settles or leaves a loop behind. They are a file of their own, so that they
// can be run and counted by themselves. Other tests bound a Fetch on the wall
// clock too, and a new one goes into the file of its group, as they are; it
// comes here only once it has failed so. What they share with the other
// Fetcher files is in Fetchers.ts.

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
            // that the browser answers the check it holds as the task ends, having held it about 26 seconds. The wait
            // ends about 11.5 seconds after the task, 11.2 under ASan, less the time the page took to load, since the
            // request's last tenth is kept for reading the page: past the element the page adds 2 seconds after the
            // task, and before a check that came as long after the task as the hold.
            const withinMs = 28_000
            const withinTimeoutMs = lateMs + withinMs + 16_000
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
              assert.isBelow(tookMs, timeoutMs, label)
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
              assert.isBelow(tookMs, timeoutMs, `${timer} ${delayMs} ${givenMs}`)
            }), { concurrency: "unbounded" })
        }))
    }
  )
})
