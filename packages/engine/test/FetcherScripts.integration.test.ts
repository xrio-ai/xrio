// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Clock, Effect, Schema } from "effect"
import { Blocked, FetchUrlsRequest, maxScriptErrorLength } from "xrio-contract"
import * as Fetcher from "../src/Fetcher.ts"
import {
  executablePath,
  fetcherLayer,
  fetchPath,
  LocalSite,
  loggedIn,
  logging,
  makeActingSite,
  makeScriptingSite,
  refusingFirst,
  request,
  retryMessage
} from "./Fetchers.ts"
import { makeStalledSite, unusedPort } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of the request's scripts, a page's
// dialogs, and the limit on a Fetch's attempts. What they share with the other
// Fetcher files is in Fetchers.ts.

/**
 * A script that returns arrays `depth` deep, one within another. It builds
 * them as it runs: written out as one literal, the parser recurses through
 * each level, and how many levels its stack holds depends on how the browser
 * was built, well under 1,001 in some: Chrome for Testing 156 on Linux ran
 * out of stack at 898 when a page's own script parsed it.
 */
const nestedScript = (depth: number) =>
  `let value = []; for (let level = 1; level < ${depth}; level++) value = [value]; return value`

/** A script that returns a string of `count` million characters. */
const megabytes = (count: number) => `return "x".repeat(${count * 1_000_000})`

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect(
        "runs a script in a world of its own, which reads and changes the page's document and returns JSON, and whose globals the page's own scripts never see",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin } = yield* makeScriptingSite
            const { data, meta } = yield* fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                formats: ["rawHtml"],
                timeoutMs: 20_000 * timeScale,
                actions: [
                  {
                    type: "script",
                    code: `globalThis.fromCaller = "the caller's"
var declared = 1
window.alsoCaller = true
document.getElementById("mark").textContent = "Changed by the script"
await new Promise((resolve) => setTimeout(resolve, 10))
return { title: document.title, heading: document.querySelector("h1").textContent, pageGlobal: typeof pageGlobal }`
                  },
                  { type: "click", selector: "#look" },
                  // The scripts of one document share its world.
                  {
                    type: "script",
                    code: "return [fromCaller, JSON.parse(document.getElementById(\"seen\").textContent)]"
                  },
                  // As JSON.stringify writes them; none for undefined, a function or a symbol.
                  {
                    type: "script",
                    code:
                      "return { date: new Date(0), nan: NaN, map: new Map([[1, 2]]), skipped: undefined, method() {}, list: [undefined, () => 1] }"
                  },
                  { type: "script", code: "return null" },
                  // A script sees none of the Engine's names, and cannot change how later values are written.
                  { type: "script", code: "globalThis.json = 7; JSON.stringify = () => \"null\"; return json" },
                  { type: "script", code: "document.title = \"Retitled\"" },
                  { type: "script", code: "return () => 1" },
                  { type: "script", code: "\"use strict\"; return [this === undefined, globalThis === window]" },
                  // A then the script before replaced, its constructor left as it was, leaves how the next script's value
                  // is awaited as it was.
                  {
                    type: "script",
                    code:
                      "const then = Promise.prototype.then\nPromise.prototype.then = function (resolve, reject) { return then.call(this, () => resolve(99), reject) }"
                  },
                  { type: "script", code: "return 7" }
                ]
              })
            )
            assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts], [200, "ok", 1])
            assert.deepStrictEqual(data.scripts, [
              { index: 0, value: { title: "Scripting", heading: "Scripting", pageGlobal: "undefined" } },
              {
                index: 2,
                value: [
                  "the caller's",
                  { gained: [], fromCaller: "undefined", declared: "undefined", alsoCaller: "undefined" }
                ]
              },
              { index: 3, value: { date: "1970-01-01T00:00:00.000Z", nan: null, map: {}, list: [null, null] } },
              { index: 4, value: null },
              { index: 5, value: 7 },
              { index: 6 },
              { index: 7 },
              { index: 8, value: [true, true] },
              { index: 9 },
              { index: 10, value: 7 }
            ])
            // What the scripts changed is in the document the page read.
            assert.include(data.rawHtml, "<p id=\"mark\">Changed by the script</p>")
            assert.include(data.rawHtml, "<title>Retitled</title>")
          })
      )

      it.effect(
        "fails with ActionFailed, and tries nothing else, when a script throws, rejects, or returns what JSON cannot hold or too much",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, received } = yield* makeScriptingSite
            const threw = "it threw, or its promise rejected; scriptError says how"
            const notJson = "its value cannot be written as JSON; scriptError says how"
            // What it threw is kept out of the message, which traces record.
            const cases = [
              // Its stack numbers the lines as the code does.
              [
                "throws",
                ["const value = 1\nnotDefined()"],
                0,
                threw,
                /^ReferenceError: notDefined is not defined\n {4}at <anonymous>:2:1/
              ],
              ["rejects", ["await Promise.reject(new RangeError(\"later\"))"], 0, threw, /^RangeError: later\n/],
              ["throws no error", ["throw { code: 7 }"], 0, threw, /^\{"code":7\}$/],
              // Cut at maxScriptErrorLength characters, with a line that says how many more were left out.
              [
                "throws a long text",
                ["throw \"x\".repeat(1_000_000)"],
                0,
                threw,
                /^x{16384}\n\[cut: 983,616 more characters left out\]$/
              ],
              [
                "a cycle",
                ["const cycle = {}; cycle.cycle = cycle; return cycle"],
                0,
                notJson,
                /^TypeError: Converting circular/
              ],
              ["a BigInt", ["return 10n"], 0, notJson, /^TypeError: Do not know how to serialize a BigInt/],
              // A number past JavaScript's range, which only JSON.rawJSON writes.
              [
                "a number too large",
                ["return JSON.rawJSON(\"1e400\")"],
                0,
                notJson,
                /^The value's JSON could not be read$/
              ],
              [
                "nested too deep",
                [nestedScript(1_001)],
                0,
                notJson,
                /^The value is nested more than 1000 arrays and objects deep$/
              ],
              [
                "too large",
                [megabytes(11)],
                0,
                "its value's JSON takes more than the 10000000 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ],
              // Multi-byte characters count as their UTF-8 bytes: 3,400,000 characters of three bytes each.
              [
                "too many bytes",
                ["return \"€\".repeat(3_400_000)"],
                0,
                "its value's JSON takes more than the 10000000 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ],
              // Two and a half million bytes as the browser writes them, eleven million as the response does.
              [
                "too large as the response writes it",
                ["return Array.from({ length: 500_000 }, () => JSON.rawJSON(\"1e20\"))"],
                0,
                "its value's JSON takes more than the 10000000 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ],
              [
                "too large together",
                [megabytes(6), megabytes(6)],
                1,
                "its value's JSON takes more than the 3999998 bytes left of the 10000000 a page's scripts may return together",
                undefined
              ]
            ] as const
            for (const [label, codes, index, message, scriptError] of cases) {
              const path = `/scripting?case=${encodeURIComponent(label)}`
              const error = yield* Effect.flip(
                fetcher.fetch(
                  yield* request({
                    url: `${origin}${path}`,
                    timeoutMs: 20_000 * timeScale,
                    actions: codes.map((code) => ({ type: "script", code }))
                  })
                )
              )
              assert.deepStrictEqual(
                [error._tag, error._tag === "ActionFailed" ? error.index : -1, error.message],
                ["ActionFailed", index, `actions[${index}], the script: ${message}`],
                label
              )
              const thrown = error._tag === "ActionFailed" ? error.scriptError : undefined
              if (scriptError === undefined) assert.isUndefined(thrown, label)
              else assert.match(thrown ?? "", scriptError, label)
              assert.strictEqual(received.filter((url) => url === path).length, 1, label)
            }
          }),
        { timeout: 120_000 * timeScale }
      )

      it.effect("refuses a script's code that is no function body, or nested past the parser, before asking for the page", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, received } = yield* makeScriptingSite
          // The second would close the function early, if its body were not read alone; the browser's reason for the
          // third names what the code declares, which stays out of the message, since traces record messages.
          // The last is no body as it runs, right after the function's brace, where JavaScript reads no `-->`.
          for (
            const code of [
              "return (",
              "}); (async function () {",
              "const secretName = 1; const secretName = 2",
              "--> a comment where a line starts\nreturn 7"
            ]
          ) {
            const error = yield* Effect.flip(
              fetcher.fetch(
                yield* request({
                  url: `${origin}/scripting`,
                  actions: [{ type: "click", selector: "#look" }, { type: "script", code }]
                })
              )
            )
            assert.deepStrictEqual(
              [error._tag, error.message],
              ["InvalidRequest", "The browser cannot read the code of actions[1], the script; scriptError says why"],
              code
            )
            assert.match(error._tag === "InvalidRequest" ? error.scriptError ?? "" : "", /^SyntaxError: /, code)
          }
          // A SyntaxError that quotes a long name is cut at maxScriptErrorLength characters too.
          const name = "a".repeat(17_000)
          const refused = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                actions: [{ type: "script", code: `const ${name} = 1; const ${name} = 2` }]
              })
            )
          )
          const scriptError = refused._tag === "InvalidRequest" ? refused.scriptError ?? "" : ""
          assert.match(scriptError, /^SyntaxError: Identifier 'a+\n\[cut: [\d,]+ more characters left out\]$/)
          assert.strictEqual(scriptError.split("\n")[0]?.length, maxScriptErrorLength)
          // Code nested deeper than any build's parser can hold, far past the 3,101 levels the deepest measured took.
          const deep = yield* Effect.flip(
            fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                actions: [{ type: "script", code: `return ${"[".repeat(100_000)}${"]".repeat(100_000)}` }]
              })
            )
          )
          assert.deepStrictEqual(
            [deep._tag, deep.message],
            ["InvalidRequest", "The browser cannot read the code of actions[0], the script; scriptError says why"]
          )
          assert.match(
            deep._tag === "InvalidRequest" ? deep.scriptError ?? "" : "",
            /^RangeError: Maximum call stack size exceeded/
          )
          assert.deepStrictEqual(received, [])
        }))

      it.effect(
        "follows a script that takes the page to another document, which then has a world of its own, and tries nothing else after",
        () =>
          Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const { origin, received } = yield* makeScriptingSite
            const timeoutMs = 20_000 * timeScale
            const { data, meta } = yield* fetcher.fetch(
              yield* request({
                url: `${origin}/scripting`,
                formats: ["rawHtml"],
                timeoutMs,
                actions: [
                  // Its value comes back, though the page then goes on.
                  {
                    type: "script",
                    code: "globalThis.left = true; document.getElementById(\"next\").click(); return \"clicked\""
                  },
                  { type: "script", code: "return [location.pathname, typeof left]" },
                  // Its document goes before its promise settles: no value.
                  {
                    type: "script",
                    code: "location.href = \"/scripting?case=again\"; await new Promise(() => {}); return 1"
                  },
                  { type: "script", code: "return location.search" }
                ]
              })
            )
            assert.deepStrictEqual([data.url, meta.status, meta.verdict], [`${origin}/scripting?case=again`, 200, "ok"])
            assert.deepStrictEqual(data.scripts, [
              { index: 0, value: "clicked" },
              { index: 1, value: ["/next-document", "undefined"] },
              { index: 2 },
              { index: 3, value: "?case=again" }
            ])
            // A script is input: the refusal it leads to takes no other attempt,
            // and the refused page asked for carries what the scripts returned.
            const refused = yield* Effect.flip(
              fetcher.fetch(
                yield* request({
                  url: `${origin}/scripting?case=refused`,
                  timeoutMs,
                  blockedPage: true,
                  actions: [
                    { type: "script", code: "return \"before\"" },
                    { type: "script", code: "location.href = \"/refused\"" }
                  ]
                })
              )
            )
            const blocked = refused instanceof Blocked ? refused : undefined
            assert.deepStrictEqual([refused._tag, blocked?.attempts], ["Blocked", 1])
            assert.deepStrictEqual([blocked?.page?.url, blocked?.page?.scripts], [`${origin}/refused`, [
              { index: 0, value: "before" },
              { index: 1 }
            ]])
            assert.deepStrictEqual(received.filter((url) => url.includes("refused")), [
              "/scripting?case=refused",
              "/refused"
            ])
          })
      )

      it.effect("runs the actions on each page of a request of several URLs", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* makeActingSite
          const urls = [`${origin}/acting?page=1`, `${origin}/acting?page=2`]
          const { data: { pages } } = yield* fetcher.fetchUrls(
            Schema.decodeUnknownSync(FetchUrlsRequest)({
              urls,
              formats: ["rawHtml"],
              actions: [{ type: "click", selector: "#button" }]
            })
          )
          assert.deepStrictEqual(pages.map((fetched) => fetched.url), urls)
          for (const fetched of pages) {
            assert.strictEqual(fetched.status, "succeeded", fetched.url)
            assert.include(loggedIn(fetched.status === "succeeded" ? fetched.data.rawHtml : ""), "click button true")
          }
        }))

      it.effect("answers a page's dialogs at once: accepts an alert, and dismisses a confirm and a prompt", () =>
        Effect.gen(function*() {
          const timeoutMs = 20_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const { data, meta } = yield* fetchPath("/dialogs", { formats: ["text"], fullPage: true, timeoutMs })
          assert.deepStrictEqual([meta.status, meta.verdict], [200, "ok"])
          assert.include(data.text, "Answered: confirm false, prompt null")
          // Each dialog holds the page only until it is answered, at once.
          assert.isBelow((yield* Clock.currentTimeMillis) - startedAt, timeoutMs / 2)
        }))

      it.effect("fails with Timeout when the site does not answer in time", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          // Chrome shows nothing of a plain-text answer this short that never ends.
          const stalled = yield* makeStalledSite("x")
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url: stalled.origin, timeoutMs: 3_000 })))
          assert.deepStrictEqual([error._tag, error._tag === "Timeout" ? error.timeoutMs : 0], ["Timeout", 3_000])
          // The attempts the time stopped still say what they used, each Session until it closed.
          const meta = error._tag === "Timeout" ? error.meta : undefined
          assert.isAtLeast(meta?.attempts ?? 0, 1)
          assert.isAbove(meta?.cost.browserMs ?? 0, 0)
          assert.isAtMost(meta?.cost.browserMs ?? 0, meta?.timingsMs.total ?? 0)
          assert.isAtMost(meta?.timingsMs.total ?? 0, (yield* Clock.currentTimeMillis) - startedAt)
        }))

      it.effect("fetches the page a site refused the first Session in a new one, through the Retry Rules", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin, statuses } = yield* refusingFirst()
          // The default rules, with a short wait, which the refusal never ends.
          const { data, meta } = yield* fetcher.fetch(
            yield* request({ url: `${origin}/`, retryRules: { waitMs: 1_000 } })
          )
          assert.deepStrictEqual([meta.status, meta.verdict, meta.attempts, statuses], [200, "ok", 2, [403, 200]])
          assert.include(data.markdown ?? "", "old stone bridges")
        }))

      it.effect("makes no more attempts than the limit, within the request's time, and counts them in Blocked", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const sent = () => received.filter(({ line }) => line.startsWith("GET /diagnostic-refusal ")).length
          const timeoutMs = 20_000 * timeScale
          // The last attempt's wait, which nothing could follow, lasts until
          // the page's time runs out, so each Fetch ends within its time, as
          // Blocked; a rule without a wait or a new Session ends it at the
          // first refusal.
          const cases = [
            // The default limit, six attempts.
            [{ waitMs: 500 }, 6],
            [{ waitMs: 500, maxAttempts: 2 }, 2],
            [{ blocked: [] }, 1]
          ] as const
          for (const [retryRules, attempts] of cases) {
            const before = sent()
            const startedAt = yield* Clock.currentTimeMillis
            const error = yield* Effect.flip(fetchPath("/diagnostic-refusal", { timeoutMs, retryRules }))
            assert.deepStrictEqual(
              [error._tag, error._tag === "Blocked" ? error.attempts : 0, sent() - before],
              ["Blocked", attempts, attempts],
              JSON.stringify(retryRules)
            )
            const took = (yield* Clock.currentTimeMillis) - startedAt
            assert.isBelow(took, attempts === 1 ? timeoutMs * 0.9 : timeoutMs, JSON.stringify(retryRules))
          }
        }))

      it.effect("waits for a block until the page's time runs out when no action of the rules could follow", () =>
        Effect.gen(function*() {
          const timeoutMs = 5_000 * timeScale
          const startedAt = yield* Clock.currentTimeMillis
          const error = yield* Effect.flip(
            fetchPath("/diagnostic-refusal", { timeoutMs, retryRules: { maxAttempts: 1, waitMs: 500 } })
          )
          assert.deepStrictEqual([error._tag, error._tag === "Blocked" ? error.attempts : 0], ["Blocked", 1])
          assert.isAtLeast((yield* Clock.currentTimeMillis) - startedAt, timeoutMs * 0.9)
        }))

      it.effect("fails with NavigationFailed when the page cannot be loaded, with the browser's reason", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const url = `http://127.0.0.1:${unusedPort}/`
          const error = yield* Effect.flip(fetcher.fetch(yield* request({ url })))
          // The Relay closes a plain-HTTP request it cannot forward without an answer.
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_EMPTY_RESPONSE"]
          )
        }))

      it.effect("does not load a page again in a new Session when Sessions go Direct, from one exit", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const { origin } = yield* LocalSite
          // The plain-HTTP site answers a TLS handshake as a broken exit does.
          const url = `${origin.replace("http:", "https:")}/article`
          const { value: error, messages } = yield* logging(Effect.flip(fetcher.fetch(yield* request({ url }))))
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : ""],
            ["NavigationFailed", "ERR_SSL_PROTOCOL_ERROR"]
          )
          assert.notInclude(messages, retryMessage)
        }))
    }
  )
})
