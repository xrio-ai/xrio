// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Clock, Effect } from "effect"
import { DiagnosticOptions } from "../src/Diagnostic.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks } from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import { executablePath, fetcherLayer, lateMs, loggedIn, makeActingSite, request } from "./Fetchers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of the request's actions. What they share
// with the other Fetcher files is in Fetchers.ts.

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect("runs each action as trusted input, in order, and reads the page they left", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting`,
              formats: ["rawHtml"],
              timeoutMs: 30_000 * timeScale,
              actions: [
                { type: "type", selector: "#q", text: "Hi" },
                { type: "click", selector: "#button" },
                { type: "click", selector: "#inner", frame: "#frame" },
                { type: "scroll", y: 600 },
                // The button comes well after the default wait, so the click waits for it.
                { type: "wait", for: { type: "selector", selector: "#late" } },
                { type: "click", selector: "#late" }
              ]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict, meta.attempts], [
            `${origin}/acting`,
            200,
            "ok",
            1
          ])
          const lines = loggedIn(data.rawHtml)
          const expected = [
            "click q true",
            "keydown q true H",
            "keydown q true i",
            "click button true",
            "frame click inner true",
            "scrolled 600",
            "click late true"
          ]
          for (const line of expected) assert.include(lines, line)
          // In the order the actions came.
          const places = expected.map((line) => lines.indexOf(line))
          assert.deepStrictEqual(places, places.toSorted((first, second) => first - second))
          const wheels = lines.filter((line) => line.startsWith("wheel "))
          assert.isNotEmpty(wheels)
          for (const line of wheels) assert.match(line, /^wheel \S* true/, line)
        }))

      it.effect("reads the document an action takes the page to, with that document's own status", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const cases = [
            [[{ type: "click", selector: "#next" }], `${origin}/next-document`, 203, "Next document"],
            // A line break presses Enter, which submits the form the field is in.
            [
              [{ type: "type", selector: "#search", text: "rivers\n" }],
              `${origin}/searched?q=rivers`,
              201,
              "Searched for rivers"
            ],
            // A click on the form's button, whose submission begins in a task of its own after the click.
            [
              [{ type: "type", selector: "#search", text: "lakes" }, { type: "click", selector: "#submit" }],
              `${origin}/searched?q=lakes`,
              201,
              "Searched for lakes"
            ]
          ] as const
          for (const [actions, url, status, holds] of cases) {
            const { data, meta } = yield* fetcher.fetch(
              yield* request({ url: `${origin}/acting`, formats: ["rawHtml"], timeoutMs: 20_000 * timeScale, actions })
            )
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [url, status, "ok"])
            assert.include(data.rawHtml, holds)
            assert.notInclude(data.rawHtml, "<h1>Acting</h1>")
          }
        }))

      it.effect("clicks in a frame within a frame of the page's own site, named outermost first", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting?case=nested`,
              formats: ["rawHtml"],
              actions: [{ type: "click", selector: "#inner", frame: ["#outer", "#nested"] }]
            })
          )
          assert.include(loggedIn(data.rawHtml), "frame click inner true")
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/acting?case=nested-absent`,
                actions: [{ type: "click", selector: "#absent", frame: ["#outer", "#nested"] }]
              })
            )
          )
          assert.strictEqual(
            error.message,
            "actions[0], a click on #absent in the frame #outer, then #nested: No element matches #absent in the frame #outer, then #nested"
          )
        }))

      it.effect("acts on the page of another site that an action takes the page to", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const otherSite = origin.replace("127.0.0.1", "localhost")
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting`,
              formats: ["rawHtml"],
              timeoutMs: 20_000 * timeScale,
              actions: [{ type: "click", selector: "#other-site" }, { type: "click", selector: "#button" }]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${otherSite}/acting?case=moved`, 200, "ok"])
          assert.include(loggedIn(data.rawHtml), "click button true")
        }))

      it.effect("reads the page an action took it to once it has loaded, though its network never goes quiet", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting?case=busy-network`,
              formats: ["rawHtml"],
              timeoutMs: 8_000 * timeScale,
              actions: [{ type: "click", selector: "#busy-network" }]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/busy-network`, 200, "ok"])
          assert.include(data.rawHtml, "Busy network")
        }))

      it.effect(
        "reads a page past a command's usual 30 seconds while it runs a long task or navigates itself, by the request's time",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeActingSite
            // How long a long task or a navigation holds every read of the page: well past a command's 30 seconds
            // after the wait before the read, and scaled with the pages' times, so that it fits within the long
            // page's time.
            const longMs = 36_000 * timeScale
            const longTimeoutMs = 60_000 * timeScale
            // Long enough for a held read to fail after a command's 30 seconds, after the wait before it, and
            // shorter than the long task of the page it is given.
            const expiringTimeoutMs = 40_000 * timeScale
            // Past the long task's start, so that the Fetch's last read comes while the task runs.
            const waitFor = { type: "time", ms: lateMs + 1_000 }
            yield* Effect.all([
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/acting?longtask=${longMs}&case=read`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    waitFor
                  })
                )
                assert.strictEqual(meta.verdict, "ok")
                assert.include(data.rawHtml, "<h1>Acting</h1>")
              }),
              // A long task that outlasts the request's time: the page used it up.
              Effect.gen(function*() {
                const error = yield* Effect.flip(
                  fetcher.fetch(
                    yield* request({
                      url: `${origin}/acting?longtask=${2 * expiringTimeoutMs}&case=read-expires`,
                      timeoutMs: expiringTimeoutMs,
                      waitFor
                    })
                  )
                )
                assert.deepStrictEqual([error._tag, error.message], [
                  "Timeout",
                  `The fetch took longer than ${expiringTimeoutMs} ms`
                ])
              }),
              // A refusal that replaces itself with a document that answers past 30 seconds, which the rules'
              // wait, with nothing to follow it, waits for until the page's time runs out.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/refused-moving?slow=${longMs}`,
                    formats: ["rawHtml"],
                    timeoutMs: longTimeoutMs,
                    retryRules: { blocked: ["wait"] }
                  })
                )
                assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/slow-document`, 200, "ok"])
                assert.include(data.rawHtml, "Slow document")
              }),
              // A diagnosis of a refusal whose replacement answers only after the request's time: a diagnosis
              // reads as before, so a check and a capture the browser holds past a command's limit are recorded,
              // and it returns what it retained within its budget.
              Effect.gen(function*() {
                const diagnosed = yield* fetcher.diagnose(
                  yield* request({
                    url: `${origin}/refused-moving?slow=${2 * longTimeoutMs}`,
                    timeoutMs: longTimeoutMs,
                    retryRules: { blocked: ["wait"] }
                  }),
                  new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 })
                )
                assert.deepStrictEqual([diagnosed.verdict, diagnosed.error?.type], ["error", "Internal"])
                assert.include(diagnosed.html, "Access denied")
                assert.include(diagnosed.notes, "final capture failed; retained the last observed document")
              })
            ], { concurrency: "unbounded", discard: true })
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect(
        "reads the page a block replaced itself with at the end of the rules' wait, though its network never goes quiet",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, received } = yield* makeActingSite
            const timeoutMs = 20_000 * timeScale
            yield* Effect.all([
              // A replacement the server answers well after the wait has ended, which holds the wait's checks
              // until then, under a wait an action of the rules could follow: read, in one request of the site.
              Effect.gen(function*() {
                const url = `${origin}/refused-moving?slow=${10_000 * timeScale}&case=held-after-wait`
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url,
                    mode: "headless",
                    timeoutMs: 30_000 * timeScale,
                    retryRules: { maxAttempts: 2, waitMs: 3_000 * timeScale }
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/slow-document`, "ok", 1])
                assert.lengthOf(received.filter((path) => url.endsWith(path)), 1)
              }),
              // A wait that an action of the rules could follow.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/refused-moving-busy?case=followed`,
                    mode: "headless",
                    timeoutMs,
                    retryRules: { maxAttempts: 2, waitMs: 3_000 * timeScale }
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/busy-network`, "ok", 1])
              }),
              // A wait that runs to the page's time, which leaves no time for an action.
              Effect.gen(function*() {
                const { data, meta } = yield* fetcher.fetch(
                  yield* request({
                    url: `${origin}/refused-moving-busy?case=capped`,
                    mode: "headless",
                    timeoutMs: 6_000 * timeScale,
                    retryRules: { maxAttempts: 2, waitMs: timeoutMs }
                  })
                )
                assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/busy-network`, "ok", 1])
              })
            ], { concurrency: "unbounded", discard: true })
          }),
        { timeout: 60_000 * timeScale }
      )

      it.effect("fails with ActionFailed, and tries nothing else, when an action's element is not there", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          // The late button is not there yet: an action does not wait for its element.
          const cases = [
            [
              "/acting?case=absent",
              { type: "click", selector: "#absent" },
              "a click on #absent: No element matches #absent"
            ],
            ["/acting?case=late", { type: "click", selector: "#late" }, "a click on #late: No element matches #late"],
            [
              "/acting?case=frame",
              { type: "type", selector: "#absent", frame: "#frame", text: "Hi" },
              "typing into #absent in the frame #frame: No element matches #absent in the frame #frame"
            ]
          ] as const
          for (const [path, action, message] of cases) {
            const error = yield* Effect.flip(
              fetcher.fetch(
                yield* request({ url: `${origin}${path}`, actions: [{ type: "click", selector: "#button" }, action] })
              )
            )
            assert.deepStrictEqual(
              [error._tag, error.message, error._tag === "ActionFailed" ? error.index : -1],
              ["ActionFailed", `actions[1], ${message}`, 1],
              path
            )
            assert.strictEqual(received.filter((url) => url === path).length, 1, path)
          }
        }))

      it.effect("fails with Timeout within the request's time when an action does not end in the page's time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          const cases = [
            [
              "/acting?case=wait",
              { type: "wait", for: { type: "selector", selector: "#never" } },
              "the wait for the element #never",
              5_000 * timeScale
            ],
            // Each notch held a second by the page's own handler, so the page's time runs out long before its last.
            // Ten seconds, so that the tenth kept after the actions outlasts the half second the browser waits on a
            // busy page as it closes it.
            ["/acting?case=scroll&wheelbusy=1000", { type: "scroll", y: 5_000 }, "a scroll", 10_000 * timeScale]
          ] as const
          yield* Effect.forEach(cases, ([path, action, description, timeoutMs]) =>
            Effect.gen(function*() {
              const startedAt = yield* Clock.currentTimeMillis
              const error = yield* Effect.flip(
                fetcher.fetch(yield* request({ url: `${origin}${path}`, timeoutMs, actions: [action] }))
              )
              const tookMs = (yield* Clock.currentTimeMillis) - startedAt
              assert.strictEqual(error._tag, "Timeout", path)
              assert.strictEqual(
                error.message,
                `${origin}/acting: actions[0], ${description} did not end within the page's time`,
                path
              )
              // It runs until the page's time is out, the tenth kept for reading and rendering aside.
              assert.isAtLeast(tookMs, timeoutMs * 0.85, path)
              assert.isBelow(tookMs, timeoutMs, path)
              assert.strictEqual(received.filter((url) => url === path).length, 1, path)
            }), { concurrency: "unbounded" })
        }))

      it.effect("takes no other attempt once its input has begun, whatever the page then ends with", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const playbooks = yield* Playbooks
          const local = Site.Site.make("127.0.0.1")
          yield* playbooks.reset(local)
          const { origin, received } = yield* makeActingSite
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/acting?case=refused`,
                actions: [{ type: "click", selector: "#refused" }]
              })
            )
          )
          // The default rules for a block would wait, then take a new Session.
          assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.attempts : 0], ["Blocked", 1])
          // The Playbook learns how the page ended before the click: the refusal was the caller's input's doing.
          assert.deepStrictEqual((yield* playbooks.show(local)).modes, {
            headless: { attempts: 1, succeeded: 1, successRate: 1 }
          })
          assert.deepStrictEqual(received.filter((url) => url === "/acting?case=refused" || url === "/refused"), [
            "/acting?case=refused",
            "/refused"
          ])
        }))

      it.effect("refuses an action's selector the browser cannot read before asking for the page", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          for (
            const action of [
              { type: "click", selector: "p[[" },
              { type: "scroll", y: 100, selector: "#box", frame: "iframe[[" }
            ]
          ) {
            const error = yield* Effect.flip(
              fetcher.fetch(yield* request({ url: `${origin}/acting`, actions: [action] }))
            )
            assert.strictEqual(error._tag, "InvalidRequest")
            assert.match(error.message, /^The browser cannot read the selector (p\[\[|iframe\[\[)$/)
          }
          assert.deepStrictEqual(received, [])
        }))

      it.effect("goes on when a click opens a pop-up of the page's own site that opens a dialog", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeActingSite
          const timeoutMs = 20_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/acting?case=pop-up`,
              formats: ["rawHtml"],
              timeoutMs,
              actions: [{ type: "click", selector: "#pop-up" }, { type: "click", selector: "#button" }]
            })
          )
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          assert.include(received, "/pop-up")
          assert.include(loggedIn(data.rawHtml), "click button true")
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs / 2)
        }))
    }
  )
})
