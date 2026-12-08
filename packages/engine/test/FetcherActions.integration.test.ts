// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Clock, Effect, Random } from "effect"
import { Blocked } from "xrio-contract"
import { DiagnosticOptions } from "../src/Diagnostic.ts"
import * as Fetcher from "../src/Fetcher.ts"
import { Playbooks } from "../src/Playbook.ts"
import * as Site from "../src/Site.ts"
import { executablePath, fetcherLayer, lateMs, loggedIn, makeActingSite, recordedIn, request } from "./Fetchers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of the request's actions. What they share
// with the other Fetcher files is in Fetchers.ts.

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect("sends the actions' input at a person's pace by default: paths, varying keys, notches and pauses", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          // The pace's draws seeded, and what is checked of them wide enough to hold on a slow machine.
          const { data } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/recording`,
              formats: ["rawHtml"],
              timeoutMs: 60_000 * timeScale,
              actions: [
                { type: "click", selector: "#button" },
                { type: "type", selector: "#q", text: "Hello there" },
                { type: "scroll", y: 250 },
                { type: "click", selector: "#button" }
              ]
            })
          ).pipe(Random.withSeed("a person's pace"))
          const recorded = recordedIn(data.rawHtml)
          const presses = recorded.flatMap(({ type }, index) => type === "pointerdown" ? [index] : [])
          // Three clicks, the typing's among them, each after the pointer traveled to it, its moves counted from the last
          // press or wheel event before it, so that the scroll's own trip is not counted: one or more, as a slow
          // machine can skip every place along a path but the last. The path itself is checked on a test clock, in the
          // driver's tests.
          assert.lengthOf(presses, 3)
          for (const [nth, press] of presses.entries()) {
            const since = recorded.slice(0, press).findLastIndex(({ type }) =>
              type === "pointerdown" || type === "wheel"
            )
            const moves = recorded.slice(since + 1, press).filter(({ type }) => type === "pointermove")
            assert.isAtLeast(moves.length, 1, `moves before press ${nth}`)
          }
          // Keys a typist's varying gaps apart, never all alike and none faster than a person's.
          const keys = recorded.filter(({ type }) => type === "keydown")
          assert.strictEqual(keys.map(({ detail }) => detail).filter((key) => key !== "Shift").join(""), "Hello there")
          const typed = keys.filter(({ detail }) => detail !== "Shift")
          const gaps = typed.slice(1).map(({ at }, index) => at - (typed[index]?.at ?? 0))
          for (const gap of gaps) assert.isAtLeast(gap, 30)
          assert.isAtLeast(new Set(gaps).size, 3)
          // The wheel in whole notches of the Session's system, 40, 100 or 120 pixels, none of which divides 250: as
          // many as come within half a notch of it.
          const wheels = recorded.filter(({ type }) => type === "wheel").map(({ detail }) => Number(detail))
          const notch = wheels[0] ?? 0
          assert.include([40, 100, 120], notch)
          assert.deepStrictEqual(wheels, Array.from({ length: Math.round(250 / notch) }, () => notch))
          // A pause before each action: the pointer rests after a click, and after the typing, before it moves on.
          const restAfter = (index: number) => {
            const next = recorded.slice(index + 1).find(({ type }) => type === "pointermove")
            return (next?.at ?? 0) - (recorded[index]?.at ?? 0)
          }
          assert.isAtLeast(restAfter(presses[0] ?? 0), 400)
          assert.isAtLeast(restAfter(recorded.findLastIndex(({ type }) => type === "keydown")), 400)
          // And after the scroll's last notch, before the last click: a pause has a floor no slow machine shortens.
          assert.isAtLeast(restAfter(recorded.findLastIndex(({ type }) => type === "wheel")), 400)
        }))

      it.effect("judges again a page that went to another document during the pause before its first click", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          // The page goes to a refusal while the click's pause runs: the refusal is judged before any input, and the
          // click never reaches it.
          const failed = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/goes-to-refusal`,
                formats: ["rawHtml"],
                blockedPage: true,
                retryRules: { maxAttempts: 1 },
                timeoutMs: 30_000 * timeScale,
                actions: [{ type: "click", selector: "#button" }]
              })
            ).pipe(Random.withSeed("pause 0"))
          )
          assert.strictEqual(failed._tag, "Blocked", failed.message)
          const refused = failed instanceof Blocked ? failed.page?.rawHtml : undefined
          assert.include(refused ?? "", "Access denied")
          assert.deepStrictEqual(recordedIn(refused).filter(({ type }) => type === "pointerdown"), [])
        }))

      it.effect("pauses before the first click again on a page that cleared a block during the Retry Rules' wait", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          // A refusal that replaces itself with the recording page 6 s after load, once it has been judged, as a check
          // in the browser does once it passes. The pause taken before the refusal was judged is taken again on the
          // page that cleared, so the pointer first moves there 500 ms of quiet after its load, and that pause, of
          // 500 ms at least, after it: a second in, where without it the pointer moves as soon as the page is judged,
          // about 600 ms in.
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/refused-to-recording`,
              formats: ["rawHtml"],
              timeoutMs: 60_000 * timeScale,
              actions: [{ type: "click", selector: "#button" }]
            })
          ).pipe(Random.withSeed("a page that clears"))
          assert.strictEqual(data.url, `${origin}/recording`)
          // The first move that takes the pointer somewhere: the browser itself moves it where it stands as a new page
          // comes under it.
          const moves = recordedIn(data.rawHtml).filter(({ type }) => type === "pointermove")
          const firstMove = moves.find(({ detail }) => detail !== moves[0]?.detail)
          assert.isAtLeast(
            firstMove?.at ?? 0,
            1_000,
            JSON.stringify({ attempts: meta.attempts, verdict: meta.verdict, recorded: recordedIn(data.rawHtml) })
          )
        }))

      it.effect("sends the actions' input at once with humanize false: one move to each click, the exact distance", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/recording`,
              formats: ["rawHtml"],
              timeoutMs: 30_000 * timeScale,
              humanize: false,
              actions: [{ type: "click", selector: "#button" }, { type: "scroll", y: 250 }]
            })
          )
          const recorded = recordedIn(data.rawHtml)
          // One press, and one move before it.
          assert.lengthOf(recorded.filter(({ type }) => type === "pointerdown"), 1)
          const press = recorded.findIndex(({ type }) => type === "pointerdown")
          assert.lengthOf(recorded.slice(0, press).filter(({ type }) => type === "pointermove"), 1)
          const wheels = recorded.filter(({ type }) => type === "wheel").map(({ detail }) => Number(detail))
          assert.strictEqual(wheels.reduce((sum, delta) => sum + delta, 0), 250)
        }))

      it.effect("answers a Session's first dialogs after a person's pause, by default, within its bound, and at once with humanize false", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          // By default, with `humanize` left out, and with `false`, the draws seeded. What the page measures holds
          // the browser's own time to hand each dialog over and take its answer too, so the bounds leave room for it;
          // the waits' budget itself is checked on a test clock, in the driver's `Humanize.test.ts`.
          const held = (humanize: false | undefined) =>
            Effect.gen(function*() {
              const { data } = yield* fetcher.fetch(
                yield* request({
                  url: `${origin}/alerts`,
                  formats: ["rawHtml"],
                  timeoutMs: 30_000 * timeScale,
                  ...(humanize === undefined ? {} : { humanize })
                })
              ).pipe(Random.withSeed("a dialog's pause"))
              return (/<p id="held">([^<]*)<\/p>/.exec(data.rawHtml ?? "")?.[1] ?? "").split(" ").map(Number)
            })
          const paced = yield* held(undefined)
          assert.lengthOf(paced, 4)
          assert.isAtLeast(paced[0] ?? 0, 790)
          // The first three wait 5 seconds at most in all, with a second's room for a slow machine; the fourth not at
          // all.
          assert.isAtMost((paced[0] ?? 0) + (paced[1] ?? 0) + (paced[2] ?? 0), 5_000 + 1_000)
          assert.isBelow(paced[3] ?? 0, 790)
          const atOnce = yield* held(false)
          assert.lengthOf(atOnce, 4)
          for (const ms of atOnce) assert.isBelow(ms, 790)
        }))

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
            ],
            // The caller's own search, whose words name robots, leads to a page with a sign-in form: the site's own
            // results, not a sign-in page the site sent a bot to.
            [
              [{ type: "type", selector: "#search", text: "robot vacuum\n" }],
              `${origin}/searched?q=robot+vacuum`,
              201,
              "Searched for robot vacuum"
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

      it.effect("reads the destination after a click goes back in history and a wait finds it", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const { data, meta } = yield* fetcher.fetch(
            yield* request({
              url: `${origin}/history-start`,
              formats: ["rawHtml"],
              timeoutMs: 30_000 * timeScale,
              humanize: false,
              actions: [
                { type: "click", selector: "#next" },
                { type: "click", selector: "#back" },
                { type: "wait", for: { type: "selector", selector: "#returned" } }
              ]
            })
          )
          assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/history-start`, 200, "ok"])
          assert.include(data.rawHtml, "<h1 id=\"returned\">History start</h1>")
        }))

      it.effect("reads a sign-in page the site sends its visitor to as a bot during a wait, before any input, as blocked", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          // The wait sends no input, so the site alone led the page there.
          const error = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/goes-to-sign-in`,
                timeoutMs: 20_000 * timeScale,
                retryRules: { maxAttempts: 1 },
                actions: [{ type: "wait", for: { type: "selector", selector: "#password" } }]
              })
            )
          )
          assert.deepStrictEqual(
            error._tag === "Blocked" ? [error._tag, error.verdict] : [error._tag, error.message],
            ["Blocked", "blocked"]
          )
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
          // The late button is not there yet: an action does not wait for its element. At once, so that the
          // pauses of a person's pace do not outlast the button's lateness.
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
                yield* request({
                  url: `${origin}${path}`,
                  humanize: false,
                  actions: [{ type: "click", selector: "#button" }, action]
                })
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
              // At once, so that what the time below measures is the dialog's answer, not a person's pace.
              humanize: false,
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
