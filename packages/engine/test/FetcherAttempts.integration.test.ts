// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Browser } from "@xrio-ai/driver"
import { Clock, Deferred, Duration, Effect, Exit, FileSystem, Layer, Option, Result, Schema } from "effect"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { DiagnosticOptions, DiagnosticResult } from "../src/Diagnostic.ts"
import * as Engine from "../src/Engine.ts"
import * as Fetcher from "../src/Fetcher.ts"
import * as SessionPool from "../src/SessionPool.ts"
import * as Stopwatch from "../src/Stopwatch.ts"
import { makeBlockSite, page } from "./BlockSite.ts"
import { killsBrowserAtFrameTree } from "./BrowserFilters.ts"
import { isXrioBrowserAt } from "./Browsers.ts"
import { folderForWrapper } from "./BuildFolder.ts"
import {
  browserReadingThrough,
  engineLayer,
  executablePath,
  fetcherDiagnose,
  fetcherLayer,
  fetchPath,
  headersOf,
  html,
  LocalSite,
  paragraph,
  quote,
  refusingFirst,
  request,
  waitsOf
} from "./Fetchers.ts"
import { pinnedLibrary } from "./Library.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { eventually, listen, makeStalledSite, makeTextSite, unusedPort } from "./Servers.ts"
import { signalDescendant } from "./Signals.ts"
import { timeScale } from "./TimeScale.ts"
import { afterMs, hour, steppingBack, steppingBy } from "./WallClock.ts"

// The Fetcher's tests with a browser of how a Fetch tries a page again: after
// its browser exits, in a diagnosis, and in the Retry Rules' waits. What they
// share with the other Fetcher files is in Fetchers.ts.

const machine = SessionPool.machineOs

class DiagnosticFixtureError extends Schema.TaggedError<DiagnosticFixtureError>()("DiagnosticFixtureError", {
  message: Schema.String
}) {}

/**
 * The line of a wrapper script that writes, to `processFile`, the wrapper's
 * own process, which the browser it `exec`s into keeps: its ID and, on Linux,
 * its start, read from `/proc` in the same moment. `cut` counts the fields of
 * `/proc/<id>/stat` from the line's start, so it reads the start only while
 * the process's name holds no space, as these wrappers' names, `browser` and
 * the shell's, do.
 */
const recordsItself = (processFile: string) =>
  `printf '%s %s' "$$" "$(cut -d ' ' -f 22 /proc/$$/stat 2>/dev/null)" > ${quote(processFile)}`

/**
 * The browser a wrapper wrote to `processFile` as it started, as the process
 * it `exec`s into keeps its ID: its ID and, on Linux, its start, read by the
 * wrapper itself from `/proc` in the same moment.
 */
const launchedBrowser = (processFile: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const [id = "", started = ""] = (yield* fileSystem.readFileString(processFile)).trim().split(" ")
    const processId = yield* Schema.decodeUnknownEffect(Schema.Int.check(Schema.isGreaterThan(0)))(Number(id))
    return { processId, started: started === "" ? undefined : started }
  })

/**
 * Kills the browser `launched` names with SIGKILL, as a crash would, only
 * while it is this process's child and, on Linux, still has the start its
 * wrapper wrote (`signalDescendant`), so that an ID the system gave another
 * process once the browser ended, a later launch's among them, is not
 * signalled.
 */
const killBrowser = (launched: { readonly processId: number; readonly started: string | undefined }) =>
  Effect.try({
    try: () => signalDescendant(launched.processId, { ancestor: process.pid, started: launched.started }, "SIGKILL"),
    catch: (error) => new DiagnosticFixtureError({ message: String(error) })
  }).pipe(
    Effect.filterOrFail(
      (signalled) => signalled,
      () =>
        new DiagnosticFixtureError({
          message: `the browser's process ${launched.processId} is not this process's child of that start`
        })
    )
  )

/**
 * A diagnosis of an article that waits for a selector it never has, in
 * an Engine whose browser is killed once that wait has begun, with
 * `maxAttempts`.
 */
const diagnosedThroughABrowserExit = (maxAttempts: number) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-exit-" })
    const wrapper = `${directory}/browser`
    const processFile = `${directory}/process`
    const commandsFile = `${directory}/commands`
    // The browser reads the driver's commands on fd 3; tee keeps a copy.
    // The driver sees the browser gone only when fd 4, the event pipe,
    // reaches its end, so the substitution closes it before it becomes
    // tee: neither tee nor a shell left behind by an older Bash holds it.
    // The close is a command of its own because Bash 3.2 keeps a saved
    // copy of fd 4 for a redirection on the exec of tee itself.
    yield* fileSystem.writeFileString(
      wrapper,
      [
        "#!/usr/bin/env bash",
        recordsItself(processFile),
        `exec 3< <(exec 4>&-; exec tee ${quote(commandsFile)} <&3)`,
        `exec ${quote(executablePath ?? "")} "$@"`
      ].join("\n") + "\n"
    )
    yield* fileSystem.chmod(wrapper, 0o700)
    const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
    const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
    const { origin } = yield* LocalSite
    const diagnosticRequest = yield* request({
      url: `${origin}/article`,
      timeoutMs: 20_000,
      retryRules: { maxAttempts }
    })
    const options = new DiagnosticOptions({
      loadTimeoutMs: 3_000,
      networkIdleTimeoutMs: 1_000,
      assertionTimeoutMs: 15_000,
      selector: "#never"
    })
    const query = `"selector":${JSON.stringify(options.selector)}`
    const result = yield* Effect.gen(function*() {
      const fetcher = yield* Fetcher.Fetcher
      const operations = yield* Effect.all({
        attempt: fetcher.diagnose(diagnosticRequest, options),
        exit: Effect.gen(function*() {
          // The Fetcher asks for the selector only once it has captured
          // the page and waited for the network: its first such command
          // is sent once the assertion wait has begun.
          yield* eventually(
            () => existsSync(commandsFile) && readFileSync(commandsFile, "utf8").includes(query),
            Duration.millis(diagnosticRequest.timeoutMs)
          )
          yield* killBrowser(yield* launchedBrowser(processFile))
        })
      }, { concurrency: 2 })
      return operations.attempt
    }).pipe(Effect.provide(
      Engine.layer({
        browser: {
          executablePath: wrapper,
          screen: { width: 1920, height: 1080 },
          environment: Browser.environmentFrom(process.env)
        },
        locationDatabase: database,
        stateDirectory,
        echoEndpoint: `${origin}/trace`,
        allow: ["127.0.0.1"]
      }).pipe(Layer.fresh)
    ))
    return result
  })

/**
 * A Fetch of an article, with `maxAttempts`, in an Engine of its own whose
 * browser exits as its Session's check of its Exit IP asks the IP echo
 * endpoint: after the browser started, while the Session is prepared, and
 * before the attempt's page is asked for. The endpoint kills the browser
 * that asks, the process its wrapper recorded, in the step it receives the
 * request, which it never answers: the first browser's. The browser
 * launched in its place, by `replacement`: `loads`, its check answered;
 * `exits`, as the first did; or `cannotStart`, its launch ending at once,
 * before any browser starts. With how the Fetch ended and how long it took,
 * how many checks asked and how many browsers were killed, and the lines
 * `waitsOf` reads.
 */
const fetchedThroughAnExitWhilePrepared = (maxAttempts: number, replacement: "loads" | "exits" | "cannotStart") =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-prepared-exit-" })
    const wrapper = `${directory}/browser`
    const processFile = `${directory}/process`
    const launches = `${directory}/launches`
    yield* fileSystem.writeFileString(
      wrapper,
      [
        "#!/bin/sh",
        // Each launch counted, so that one after the first can end before it starts the browser.
        `echo >> ${quote(launches)}`,
        ...(replacement === "cannotStart" ? [`[ "$(wc -l < ${quote(launches)})" -gt 1 ] && exit 1`] : []),
        recordsItself(processFile),
        `exec ${quote(executablePath ?? "")} "$@"`
      ].join("\n") + "\n"
    )
    yield* fileSystem.chmod(wrapper, 0o700)
    let checks = 0
    let killed = 0
    const server = createServer((incoming, response) => {
      if (incoming.url === "/trace") {
        checks++
        if (checks > 1 && replacement === "loads") {
          response.writeHead(200, { "content-type": "text/plain" }).end("ip=93.184.216.34\nloc=de\n")
          return
        }
        // Only while it is this process's child and has the start its wrapper wrote (`signalDescendant`).
        const [id = "", started = ""] = readFileSync(processFile, "utf8").trim().split(" ")
        const asked = { ancestor: process.pid, started: started === "" ? undefined : started }
        if (signalDescendant(Number(id), asked, "SIGKILL")) killed++
        return
      }
      if (incoming.url === "/article") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          .end(page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
        return
      }
      response.writeHead(404).end()
    })
    const origin = `http://127.0.0.1:${yield* listen(server, new Set())}`
    const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
    const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
    const logged = yield* waitsOf(() =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.Fetcher
        const fetching = fetcher.fetch(
          yield* request({
            url: `${origin}/article`,
            mode: "headless",
            formats: ["text"],
            timeoutMs: 20_000 * timeScale,
            retryRules: { maxAttempts }
          })
        )
        const took = yield* Stopwatch.start
        const exit = yield* Effect.exit(fetching)
        return { exit, tookMs: yield* took }
      }).pipe(Effect.provide(
        Engine.layer({
          browser: {
            executablePath: wrapper,
            screen: { width: 1920, height: 1080 },
            environment: Browser.environmentFrom(process.env)
          },
          locationDatabase: database,
          stateDirectory,
          echoEndpoint: `${origin}/trace`,
          allow: ["127.0.0.1"],
          playbooks: { probeShare: 0 }
        }).pipe(Layer.fresh)
      ))
    )
    return { ...logged, checks, killed }
  })

const diagnostic = Effect.fn("test.diagnostic")(
  function*(path: string, fields: Readonly<Record<string, unknown>> = {}) {
    const { origin } = yield* LocalSite
    return yield* fetcherDiagnose(`${origin}${path}`, fields)
  }
)

/**
 * A thin refusal that, once loaded, adds an image from `stalled`, a site whose
 * answers never end, so that the page's network never goes quiet.
 */
const refusalNeverQuiet = (stalled: string) =>
  page(
    "<h1>Access denied</h1><script>addEventListener(\"load\", () => { document.body.append(Object.assign(new Image(), "
      + `{ src: "${stalled}" })) })</script>`
  )

/**
 * A site that refuses its page with 429 to every request that carries a
 * referer, as a site may refuse a visit from search results, and serves the
 * article to one that arrives from no page, or to none when `refusesEvery`;
 * with the referer each request for the page carried, in order.
 */
const refusingReferred = (refusesEvery = false) =>
  Effect.gen(function*() {
    const referers: Array<string | undefined> = []
    const server = createServer((incoming, response) => {
      // The browser's own requests, such as for a favicon, are not the page's.
      if (incoming.url !== "/") {
        response.writeHead(404).end()
        return
      }
      referers.push(incoming.headers.referer)
      const refused = refusesEvery || incoming.headers.referer !== undefined
      response.writeHead(refused ? 429 : 200, { "content-type": "text/html; charset=utf-8" })
      response.end(
        refused
          ? page("<h1>Too many requests</h1>")
          : page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)
      )
    })
    return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, referers }
  })

/** Fetches `url` with `fields`, under Retry Rules that answer a refusal with a new Session alone. */
const fetchRetried = (url: string, maxAttempts: number, fields: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    return yield* fetcher.fetch(
      yield* request({ url, formats: ["text"], retryRules: { maxAttempts, blocked: ["new-session"] }, ...fields })
    )
  })

/** Google's results page, as a Fetch that names no referer sends it in Xrio Browser. */
const fromGoogle = "https://www.google.com/"

/**
 * A site that refuses the first request for its page with 429 and a
 * `Retry-After` of five minutes, and serves the article to every request
 * after it; with how many requests for the page it received.
 */
const askingToWait = Effect.gen(function*() {
  let received = 0
  const server = createServer((incoming, response) => {
    // The browser's own requests, such as for a favicon, are not the page's.
    if (incoming.url !== "/") {
      response.writeHead(404).end()
      return
    }
    received++
    const refused = received === 1
    response.writeHead(refused ? 429 : 200, {
      "content-type": "text/html; charset=utf-8",
      ...(refused ? { "retry-after": "300" } : {})
    })
    response.end(
      refused
        ? page("<h1>Too many requests</h1>")
        : page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`)
    )
  })
  return { origin: `http://127.0.0.1:${yield* listen(server, new Set())}`, received: () => received }
})

describe.skipIf(executablePath === undefined)("Fetcher with a browser", () => {
  // The Engine's own Site limits, as a user who sets none has them.
  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`), { siteLimits: {} }), {
    excludeTestServices: true
  })("and the default Site limits", (it) => {
    it.effect("tries a page again within its Fetch after a 429 whose Retry-After asks for minutes", () =>
      Effect.gen(function*() {
        const site = yield* askingToWait
        const fetched = yield* fetchRetried(`${site.origin}/`, 2)
        assert.include(fetched.data.text, "Rivers of Europe")
        assert.strictEqual(site.received(), 2)
      }))
  })

  layer(fetcherLayer((origin) => Effect.succeed(`${origin}/trace`)), { excludeTestServices: true })(
    "and a working echo endpoint",
    (it) => {
      it.effect("arrives from a referer as a link on its page opened in a new tab, in Xrio Browser alone", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* LocalSite
          const referer = `${origin.replace("127.0.0.1", "localhost")}/results?q=rivers`
          // What Chrome's default referrer policy keeps for another origin.
          const sentReferer = `${new URL(referer).origin}/`
          const fetched = yield* Effect.result(
            fetchPath("/arrival-asked", { referer, formats: ["text"], fullPage: true })
          )
          const diagnosed = yield* Effect.result(
            fetcherDiagnose(`${origin}/arrival-diagnosed`, { networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 }, {
              referer
            })
          )
          if (!(yield* isXrioBrowserAt(executablePath ?? ""))) {
            // Any other Chrome would send it with `Sec-Fetch-Site: none`, so neither page is asked for.
            assert.isTrue(Result.isFailure(fetched) && fetched.failure._tag === "InvalidRequest")
            assert.isTrue(Result.isFailure(diagnosed) && diagnosed.failure._tag === "InvalidRequest")
            assert.isEmpty(received.filter(({ line }) => line.startsWith("GET /arrival-asked ")))
            assert.isEmpty(received.filter(({ line }) => line.startsWith("GET /arrival-diagnosed ")))
            return
          }
          const read = `Arrived from (${sentReferer}) as page 1 of its tab`
          assert.include(Result.isSuccess(fetched) ? fetched.success.data.text : "", read)
          assert.include(Result.isSuccess(diagnosed) ? diagnosed.success.html : "", read)
          for (const path of ["/arrival-asked", "/arrival-diagnosed"]) {
            const headers = headersOf(received, path)
            assert.include(headers, `referer: ${sentReferer}`, path)
            assert.include(headers, "sec-fetch-site: cross-site", path)
          }
        }))

      it.effect("arrives from a page of its own origin with its whole URL, as a link on that page does, in Xrio Browser alone", () =>
        Effect.gen(function*() {
          const { origin, received } = yield* LocalSite
          const referer = `${origin}/results?q=rivers`
          const fetched = yield* Effect.result(
            fetchPath("/arrival-same-origin", { referer, formats: ["text"], fullPage: true })
          )
          if (!(yield* isXrioBrowserAt(executablePath ?? ""))) {
            assert.isTrue(Result.isFailure(fetched) && fetched.failure._tag === "InvalidRequest")
            assert.isEmpty(received.filter(({ line }) => line.startsWith("GET /arrival-same-origin ")))
            return
          }
          // What Chrome's default referrer policy keeps for the same origin: the whole URL.
          assert.include(
            Result.isSuccess(fetched) ? fetched.success.data.text : "",
            `Arrived from (${referer}) as page 1 of its tab`
          )
          const headers = headersOf(received, "/arrival-same-origin")
          assert.include(headers, `referer: ${referer}`)
          assert.include(headers, "sec-fetch-site: same-origin")
        }))

      it.effect("arrives from Google's results at an http page too, under the results page's policy, in Xrio Browser alone", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const fetched = yield* fetchPath("/arrival-default", { formats: ["text"], fullPage: true })
          // Google's results page sends its origin alone, to an http page too,
          // where Chrome's default policy, from an https page, sends nothing.
          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          assert.include(
            fetched.data.text,
            xrioBrowser
              ? "Arrived from (https://www.google.com/) as page 1 of its tab"
              : "Arrived from () as page 2 of its tab"
          )
          const referer = headersOf(received, "/arrival-default").find((header) => header.startsWith("referer:"))
          assert.strictEqual(referer, xrioBrowser ? "referer: https://www.google.com/" : undefined)
        }))

      it.effect("arrives from no page on the second attempt after a site refuses the first from Google's results", () =>
        Effect.gen(function*() {
          const xrioBrowser = yield* isXrioBrowserAt(executablePath ?? "")
          // Each way an attempt loads its page: rendered, held in http Mode, and a diagnosis's.
          const loads = [
            [
              "headless",
              (url: string) => Effect.map(fetchRetried(url, 2, { mode: "headless" }), ({ data }) => data.text)
            ],
            ["http", (url: string) => Effect.map(fetchRetried(url, 2, { mode: "http" }), ({ data }) => data.text)],
            [
              "diagnosis",
              (url: string) =>
                Effect.map(
                  fetcherDiagnose(url, { networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 }, {
                    retryRules: { maxAttempts: 2, blocked: ["new-session"] }
                  }),
                  (diagnosed) => diagnosed.html
                )
            ]
          ] as const
          for (const [name, load] of loads) {
            const { origin, referers } = yield* refusingReferred()
            assert.include(yield* load(`${origin}/`), "Rivers of Europe", name)
            // Any other browser arrives from no page from the first attempt on.
            assert.deepStrictEqual(referers, xrioBrowser ? [fromGoogle, undefined] : [undefined], name)
          }
        }))

      it.effect("arrives from Google's results again after its one attempt from no page, when the site refuses each", () =>
        Effect.gen(function*() {
          const { origin, referers } = yield* refusingReferred(true)
          const fetched = yield* Effect.result(fetchRetried(`${origin}/`, 3))
          assert.isTrue(Result.isFailure(fetched) && fetched.failure._tag === "Blocked")
          assert.deepStrictEqual(
            referers,
            (yield* isXrioBrowserAt(executablePath ?? ""))
              ? [fromGoogle, undefined, fromGoogle]
              : [undefined, undefined, undefined]
          )
        }))

      it.effect("keeps on every attempt the arrival the caller names, from a page or from none", () =>
        Effect.gen(function*() {
          const none = yield* refusingReferred(true)
          const fromNone = yield* Effect.result(fetchRetried(`${none.origin}/`, 2, { referer: null }))
          assert.isTrue(Result.isFailure(fromNone) && fromNone.failure._tag === "Blocked")
          assert.deepStrictEqual(none.referers, [undefined, undefined])
          // Only Xrio Browser arrives from a page the caller names.
          if (!(yield* isXrioBrowserAt(executablePath ?? ""))) return
          const named = yield* refusingReferred(true)
          // A page of the site's own origin, whose whole URL Chrome's default referrer policy sends.
          const referer = `${named.origin}/results?q=rivers`
          const fromNamed = yield* Effect.result(fetchRetried(`${named.origin}/`, 2, { referer }))
          assert.isTrue(Result.isFailure(fromNamed) && fromNamed.failure._tag === "Blocked")
          assert.deepStrictEqual(named.referers, [referer, referer])
        }))

      it.effect("makes no attempt from no page when the Retry Rules allow one attempt", () =>
        Effect.gen(function*() {
          const { origin, referers } = yield* refusingReferred()
          const fetched = yield* Effect.result(fetchRetried(`${origin}/`, 1))
          if (!(yield* isXrioBrowserAt(executablePath ?? ""))) {
            assert.isTrue(Result.isSuccess(fetched))
            assert.deepStrictEqual(referers, [undefined])
            return
          }
          assert.isTrue(Result.isFailure(fetched) && fetched.failure._tag === "Blocked")
          assert.deepStrictEqual(referers, [fromGoogle])
        }))

      it.effect("does not retain completed cross-site frame requests in the main-frame idle counter", () =>
        Effect.gen(function*() {
          const result = yield* diagnostic("/diagnostic-cross-frame")
          assert.strictEqual(result.status, 200)
          assert.notInclude(result.notes, "network idle timed out")
        }))

      it.effect("reports a late transport failure without retaining the previous document's status", () =>
        Effect.gen(function*() {
          const result = yield* diagnostic("/diagnostic-failed-redirect", {
            selector: "#never",
            assertionTimeoutMs: 1_500
          })
          assert.strictEqual(result.url, "http://127.0.0.1:1/unreachable")
          assert.isUndefined(result.status)
          assert.strictEqual(result.verdict, "error")
          assert.strictEqual(result.error?.type, "NavigationFailed")
          assert.include(result.error?.message ?? "", "ERR_UNSAFE_PORT")
        }))

      it.effect("tries a page in a new Session as its rules say when it loaded and went on to an address it could not load", () =>
        Effect.gen(function*() {
          const { received } = yield* LocalSite
          const before = received.filter(({ line }) => line.startsWith("GET /away-once-loaded ")).length
          // Chrome's error page stands in for the document the page went on to: the Verdict is `error`.
          const error = yield* Effect.flip(
            fetchPath("/away-once-loaded", { retryRules: { maxAttempts: 2, error: ["new-session"] } })
          )
          assert.deepStrictEqual(
            [error._tag, error._tag === "NavigationFailed" ? error.reason : error.message],
            ["NavigationFailed", "ERR_UNSAFE_PORT"]
          )
          assert.strictEqual(
            received.filter(({ line }) => line.startsWith("GET /away-once-loaded ")).length - before,
            2
          )
        }))

      it.effect("retains an observed article and timings when an assertion operation fails", () =>
        Effect.gen(function*() {
          // A selector the browser cannot read, which is the caller's mistake.
          const result = yield* diagnostic("/article", { selector: "[" })
          assert.include(result.html, "old stone bridges")
          assert.strictEqual(result.status, 200)
          assert.deepStrictEqual(result.error, {
            type: "InvalidRequest",
            message: "The browser cannot read the selector ["
          })
          assert.strictEqual(result.verdict, "error")
          assert.isAbove(result.timingsMs.page, 0)
        }))

      it.effect("notes a page that loaded and says only that it failed, whose error has no failure beside it", () =>
        Effect.gen(function*() {
          // Sessions go Direct here, so the `error` rule's new exit cannot run, and the page is the result.
          const result = yield* diagnostic("/diagnostic-failed-page")
          assert.strictEqual(result.status, 200)
          assert.strictEqual(result.verdict, "error")
          assert.isUndefined(result.error)
          assert.include(result.html, "Something went wrong")
          assert.include(result.notes, "the page loaded and says only that it failed, so its Verdict is error")
        }))

      it.effect("retains observed HTML when its own browser process exits during an assertion wait", () =>
        Effect.scoped(Effect.gen(function*() {
          // One attempt: a browser that exits is the browser's own failure,
          // which another attempt would meet in a new browser; this reads
          // what the attempt it ended retained.
          const { value: result, attempts } = yield* waitsOf(() => diagnosedThroughABrowserExit(1))
          // Its record gives the browser's failure, which has no Verdict, though the result's is `error`.
          assert.deepStrictEqual(
            attempts.map(({ attempt, reason, verdict }) => ({ attempt, reason, verdict })),
            [{ attempt: 1, reason: "the browser's connection closed", verdict: undefined }]
          )
          assert.include(result.html, "old stone bridges")
          assert.strictEqual(result.status, 200)
          assert.strictEqual(result.verdict, "error")
          assert.strictEqual(result.error?.type, "Internal")
          // The exit ended the wait, rather than its timeout, as the browser's failure, which the attempt notes.
          assert.notInclude(result.notes, "assertion did not appear within the wait")
          assert.include(result.notes, "the browser failed the attempt; retained the last observed document")
          assert.isAbove(result.timingsMs.page, 0)
        })))

      it.effect("tries a page whose browser exited again in a new Session, in the browser that replaces it", () =>
        Effect.scoped(Effect.gen(function*() {
          // The lost connection is the browser's failure, which the second attempt does not meet: it reads the
          // article in the browser launched in place of the one that exited, and waits out its assertion there.
          const { value: result, attempts, started } = yield* waitsOf(() => diagnosedThroughABrowserExit(2))
          assert.deepStrictEqual([result.status, result.verdict, result.error], [200, "ok", undefined])
          // Each attempt began and ended in the log: the first as the browser's failure, the second as the last.
          assert.deepStrictEqual(started.map(({ attempt }) => attempt), [1, 2])
          assert.deepStrictEqual(
            attempts.map(({ attempt, action, reason, verdict }) => ({ attempt, action, reason, verdict })),
            [
              { attempt: 1, action: "new-session", reason: "the browser's connection closed", verdict: undefined },
              { attempt: 2, action: undefined, reason: undefined, verdict: "ok" }
            ]
          )
          assert.include(result.html, "old stone bridges")
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 failed in the browser, as the browser's connection closed, after \d+ ms; it took a new Session$/
          )
          assert.include(result.notes, "assertion did not appear within the wait")
        })))

      it.effect("records a diagnosis whose browser exits before its page is asked for as an attempt that did not begin", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-unbegun-" })
          // The first read of a page's frame is the diagnosis's document observer setting up, before its page is
          // asked for: the filter kills the browser there, by the wrapper's process, which the browser's is, while it
          // is still the filter's parent (`killsBrowserAtFrameTree`).
          const wrapper = yield* browserReadingThrough(directory, killsBrowserAtFrameTree, `${directory}/unused`)
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const { value: error, notBegun, started } = yield* waitsOf(() =>
            Effect.gen(function*() {
              const fetcher = yield* Fetcher.Fetcher
              return yield* Effect.flip(fetcher.diagnose(
                yield* request({ url: `${origin}/article`, timeoutMs: 20_000, retryRules: { maxAttempts: 1 } }),
                new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
              ))
            }).pipe(Effect.provide(
              Engine.layer({
                browser: {
                  executablePath: wrapper,
                  screen: { width: 1920, height: 1080 },
                  environment: Browser.environmentFrom(process.env)
                },
                locationDatabase: database,
                stateDirectory,
                echoEndpoint: `${origin}/trace`,
                allow: ["127.0.0.1"]
              }).pipe(Layer.fresh)
            ))
          )
          // The lost connection, before the page was asked for: no attempt began, and the one that did not gives
          // the browser's failure as the retry reads it, where it gave the error's tag.
          assert.strictEqual(error._tag, "Internal")
          assert.deepStrictEqual(started, [])
          assert.deepStrictEqual(notBegun.map(({ attempt, reason, verdict }) => ({ attempt, reason, verdict })), [
            { attempt: 1, reason: "the browser's connection closed", verdict: undefined }
          ])
        })))

      it.effect("tries a diagnosis whose browser exits before its page answers again in a new Session", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-start-" })
          // A browser that records its process, so that it can be killed: each launch, the replacement's included.
          const wrapper = `${directory}/browser`
          const processFile = `${directory}/process`
          yield* fileSystem.writeFileString(
            wrapper,
            [
              "#!/bin/sh",
              recordsItself(processFile),
              `exec ${quote(executablePath ?? "")} "$@"`
            ]
              .join("\n") + "\n"
          )
          yield* fileSystem.chmod(wrapper, 0o700)
          // An article that answers its first request never, so that the attempt's navigation is still waiting
          // for it, inside the attempt's start, when its browser exits; and every later one at once.
          const asked = yield* Deferred.make<void>()
          let requests = 0
          const articles = createServer((incoming, response) => {
            // The browser's own requests, as for a favicon, are none of the article's.
            if (incoming.url !== "/article") {
              response.writeHead(404).end()
              return
            }
            requests++
            if (requests === 1) {
              Deferred.doneUnsafe(asked, Exit.void)
              return
            }
            response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
              .end(page(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`))
          })
          const articleUrl = `http://127.0.0.1:${yield* listen(articles, new Set())}/article`
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const result = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const operations = yield* Effect.all({
              attempt: fetcher.diagnose(
                yield* request({ url: articleUrl, timeoutMs: 20_000, retryRules: { maxAttempts: 2 } }),
                new DiagnosticOptions({ loadTimeoutMs: 8_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
              ),
              exit: Effect.gen(function*() {
                yield* Deferred.await(asked)
                yield* killBrowser(yield* launchedBrowser(processFile))
              })
            }, { concurrency: 2 })
            return operations.attempt
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1"]
            }).pipe(Layer.fresh)
          ))
          assert.deepStrictEqual([result.status, result.verdict, result.error], [200, "ok", undefined])
          assert.include(result.html, "Rivers of Europe")
          assert.strictEqual(requests, 2)
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 failed in the browser, as the browser's connection closed, after \d+ ms; it took a new Session$/
          )
        })))

      it.effect("tries a Fetch whose browser exits while it waits for the network to go quiet again in a new Session", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-quiet-exit-" })
          // A browser that records its process, so that it can be killed: each launch, the replacement's included.
          const wrapper = `${directory}/browser`
          const processFile = `${directory}/process`
          yield* fileSystem.writeFileString(
            wrapper,
            [
              "#!/bin/sh",
              recordsItself(processFile),
              `exec ${quote(executablePath ?? "")} "$@"`
            ]
              .join("\n") + "\n"
          )
          yield* fileSystem.chmod(wrapper, 0o700)
          // An article whose script asks for `/later`, which keeps the network busy the first time, never answered,
          // and is answered at once after.
          const asked = yield* Deferred.make<void>()
          let later = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/article") {
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(
                `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article><script>fetch("/later")</script>`
              ))
              return
            }
            if (incoming.url === "/later") {
              later++
              if (later === 1) {
                Deferred.doneUnsafe(asked, Exit.void)
                return
              }
            }
            response.writeHead(incoming.url === "/later" ? 200 : 404).end()
          })
          const port = yield* listen(server, new Set())
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const { meta } = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            const operations = yield* Effect.all({
              fetched: fetcher.fetch(
                yield* request({
                  url: `http://127.0.0.1:${port}/article`,
                  timeoutMs: 20_000,
                  waitFor: { type: "networkQuiet" },
                  retryRules: { maxAttempts: 2 }
                })
              ),
              // Once the page's request is in flight, while the Fetch waits for the network to go quiet.
              exit: Effect.gen(function*() {
                yield* Deferred.await(asked)
                yield* killBrowser(yield* launchedBrowser(processFile))
              })
            }, { concurrency: 2 })
            return operations.fetched
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1"],
              playbooks: { probeShare: 0 }
            }).pipe(Layer.fresh)
          ))
          // The lost connection, the browser's failure, which the replacement browser does not meet: the page loads
          // there, with its request answered. The kill comes once the page's request is in flight, which may be
          // while the Fetch still navigates rather than in its wait for the network to go quiet; and a real browser
          // ends that wait at a closed connection by itself. So this shows the retry with a request in flight, not
          // the attempt's race with the browser's failure, which a browser that held the wait would need.
          assert.deepStrictEqual([meta.verdict, meta.attempts], ["ok", 2])
          assert.strictEqual(later, 2)
        })))

      it.effect("tries a Fetch whose browser exits while its Session is prepared again, in the browser that replaces it", () =>
        Effect.scoped(Effect.gen(function*() {
          const { value: { exit }, attempts, notBegun, started, checks, killed } =
            yield* fetchedThroughAnExitWhilePrepared(
              2,
              "loads"
            )
          const fetched = Exit.isSuccess(exit) ? exit.value : undefined
          assert.deepStrictEqual([fetched?.meta.verdict, fetched?.meta.attempts], ["ok", 2], String(exit))
          assert.include(fetched?.data.text, "Rivers of Europe")
          // The first browser's check asked and was killed; the replacement's asked and was answered.
          assert.deepStrictEqual([checks, killed], [2, 1])
          // The first attempt did not begin, as the browser's failure, which took a new Session; the second began
          // and was the last.
          assert.deepStrictEqual(notBegun.map(({ attempt, reason }) => ({ attempt, reason })), [
            { attempt: 1, reason: "the browser's connection closed" }
          ])
          assert.deepStrictEqual(started.map(({ attempt }) => attempt), [2])
          assert.deepStrictEqual(
            attempts.map(({ attempt, action, reason, verdict }) => ({ attempt, action, reason, verdict })),
            [
              { attempt: 1, action: "new-session", reason: "the browser's connection closed", verdict: undefined },
              { attempt: 2, action: undefined, reason: undefined, verdict: "ok" }
            ]
          )
        })))

      it.effect("ends a Fetch whose every browser exits while its Session is prepared at once, as a browser that cannot be kept running", () =>
        Effect.scoped(Effect.gen(function*() {
          const { value: { exit, tookMs }, notBegun, started, checks, killed } =
            yield* fetchedThroughAnExitWhilePrepared(
              3,
              "exits"
            )
          const error = Option.getOrUndefined(Exit.findErrorOption(exit))
          assert.strictEqual(error?._tag, "Internal", String(exit))
          assert.match(error?.message ?? "", /^The browser could not be kept running: /)
          // One browser in its place, not one for each attempt the request had left.
          assert.deepStrictEqual([checks, killed], [2, 2])
          assert.deepStrictEqual(started, [])
          assert.deepStrictEqual(notBegun.map(({ attempt, reason }) => ({ attempt, reason })), [
            { attempt: 1, reason: "the browser's connection closed" },
            { attempt: 2, reason: "the browser's connection closed" }
          ])
          // The first browser's check, then the replacement's launch and its check, far inside the request's 20 s:
          // the error comes as soon as the second browser exits.
          assert.isBelow(tookMs, 10_000 * timeScale)
        })))

      it.effect("ends a Fetch at once with why a browser could not start, when the one replacing a browser that exited cannot", () =>
        Effect.scoped(Effect.gen(function*() {
          const { value: { exit, tookMs }, notBegun, started, checks, killed } =
            yield* fetchedThroughAnExitWhilePrepared(
              3,
              "cannotStart"
            )
          const error = Option.getOrUndefined(Exit.findErrorOption(exit))
          assert.strictEqual(error?._tag, "Internal", String(exit))
          // The browser could not be kept running, and why the one after it could not start.
          assert.match(
            error?.message ?? "",
            /^The browser could not be kept running: .*\(Could not start a browser for the Session: /
          )
          assert.deepStrictEqual([checks, killed], [1, 1])
          assert.deepStrictEqual(started, [])
          assert.deepStrictEqual(notBegun.map(({ attempt }) => attempt), [1, 2])
          assert.isBelow(tookMs, 10_000 * timeScale)
        })))

      it.effect("ends a diagnosis at once when the browser replacing one that exited before its page was asked for exits there too", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-unbegun-twice-" })
          // Each browser launched is killed as the diagnosis's document observer first reads its page's frame tree,
          // before the page is asked for (`killsBrowserAtFrameTree`): the first's failure takes a new Session, as a
          // browser's failure does, and the second's, in the browser launched in its place, ends the diagnosis.
          const wrapper = yield* browserReadingThrough(directory, killsBrowserAtFrameTree, `${directory}/unused`)
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const { value: error, notBegun, started } = yield* waitsOf(() =>
            Effect.gen(function*() {
              const fetcher = yield* Fetcher.Fetcher
              return yield* Effect.flip(fetcher.diagnose(
                yield* request({ url: `${origin}/article`, timeoutMs: 20_000, retryRules: { maxAttempts: 3 } }),
                new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
              ))
            }).pipe(Effect.provide(
              Engine.layer({
                browser: {
                  executablePath: wrapper,
                  screen: { width: 1920, height: 1080 },
                  environment: Browser.environmentFrom(process.env)
                },
                locationDatabase: database,
                stateDirectory,
                echoEndpoint: `${origin}/trace`,
                allow: ["127.0.0.1"]
              }).pipe(Layer.fresh)
            ))
          )
          // Not a third browser, though the request allows a third attempt.
          assert.strictEqual(error._tag, "Internal")
          assert.match(error.message, /^The browser could not be kept running: /)
          assert.deepStrictEqual(started, [])
          assert.deepStrictEqual(notBegun.map(({ attempt, reason }) => ({ attempt, reason })), [
            { attempt: 1, reason: "the browser's connection closed" },
            { attempt: 2, reason: "the browser's connection closed" }
          ])
        })))

      it.effect("tries a diagnosis a third time when its browser exited after its page was asked for and the next before", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-begun-then-not-" })
          const marker = `${directory}/launch`
          // Each launch's filter marks which launch it is. The first browser is killed as it is sent the navigation
          // to the article, once its page was asked for; the second as the diagnosis's document observer first reads
          // its page's frame tree, before its page is asked for; the third runs on.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $launch = -e \"$ARGV[0].1\" ? (-e \"$ARGV[0].2\" ? 3 : 2) : 1;",
            "mark(\"$ARGV[0].$launch\");",
            "my $killed = 0;",
            "while (my $message = <STDIN>) {",
            String
              .raw`  if (!$killed && (($launch == 1 && $message =~ /"method":"(?:Page\.navigate|Xrio\.navigateThrough)".*\/article"/) || ($launch == 2 && $message =~ /"method":"Page\.getFrameTree"/))) {`,
            "    $killed = 1;",
            "    kill 'KILL', $ARGV[1] if getppid() == $ARGV[1];",
            "    next;",
            "  }",
            "  print $message;",
            "}"
          ], marker)
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const { value: result, notBegun, started } = yield* waitsOf(() =>
            Effect.gen(function*() {
              const fetcher = yield* Fetcher.Fetcher
              return yield* fetcher.diagnose(
                yield* request({ url: `${origin}/article`, timeoutMs: 20_000, retryRules: { maxAttempts: 3 } }),
                new DiagnosticOptions({ loadTimeoutMs: 5_000, networkIdleTimeoutMs: 1_000, assertionTimeoutMs: 0 })
              )
            }).pipe(Effect.provide(
              Engine.layer({
                browser: {
                  executablePath: wrapper,
                  screen: { width: 1920, height: 1080 },
                  environment: Browser.environmentFrom(process.env)
                },
                locationDatabase: database,
                stateDirectory,
                echoEndpoint: `${origin}/trace`,
                allow: ["127.0.0.1"]
              }).pipe(Layer.fresh)
            ))
          )
          // The first loss came once its attempt had begun, so the second, before its page, is the first of its kind
          // in a row: a third browser reads the article.
          assert.deepStrictEqual([result.status, result.verdict, result.error], [200, "ok", undefined])
          assert.include(result.html, "old stone bridges")
          assert.deepStrictEqual(started.map(({ attempt }) => attempt), [1, 3])
          assert.deepStrictEqual(notBegun.map(({ attempt, reason }) => ({ attempt, reason })), [
            { attempt: 2, reason: "the browser's connection closed" }
          ])
        })))

      it.effect("notes a diagnosis whose connection closed on the driver's own defect as no failure of the browser's", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-defect-" })
          const asked = `${directory}/asked`
          // An article that adds a frame of its own a second after it loads, while the diagnosis waits for its
          // assertion.
          let articles = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/article") {
              articles++
              writeFileSync(asked, "")
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(
                `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article><script>addEventListener("load", () => setTimeout(() => { const frame = document.createElement("iframe"); frame.src = "/frame"; document.body.append(frame) }, 1000))</script>`
              ))
              return
            }
            response.writeHead(incoming.url === "/frame" ? 200 : 404, { "content-type": "text/html; charset=utf-8" })
              .end(page("<p>A frame</p>"))
          })
          const port = yield* listen(server, new Set())
          // The browser's report of that frame's commit reaches the driver with its params emptied, which the
          // document observer cannot read: its handler throws, and the connection closes on that defect of the
          // driver's.
          const wrapper = yield* browserReadingThrough(
            directory,
            ["while (my $message = <STDIN>) {", "  print $message;", "}"],
            asked,
            executablePath,
            [
              "my $broken = 0;",
              "while (my $message = <STDIN>) {",
              String
                .raw`  if (!$broken && -e $ARGV[0] && $message =~ /"method":"Page\.frameNavigated"/ && $message =~ /\/frame"/) {`,
              "    $broken = 1;",
              String.raw`    $message =~ s/"params":\{/"params":{},"withheld":{/;`,
              "  }",
              "  print $message;",
              "}"
            ]
          )
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const result = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            return yield* fetcher.diagnose(
              yield* request({ url: `http://127.0.0.1:${port}/article`, timeoutMs: 20_000 }),
              new DiagnosticOptions({
                loadTimeoutMs: 5_000,
                networkIdleTimeoutMs: 0,
                assertionTimeoutMs: 8_000,
                selector: "#never"
              })
            )
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1"]
            }).pipe(Layer.fresh)
          ))
          // The Engine's own failure, in one Session, with the document read before it, noted as no browser's.
          assert.strictEqual(result.error?.type, "Internal")
          assert.include(result.html, "Rivers of Europe")
          assert.strictEqual(articles, 1)
          assert.include(result.notes, "the page could not be read any more; retained the last observed document")
          assert.isFalse(result.notes.some((note) => note.includes("browser failed")), result.notes.join("; "))
        })))

      it.effect("tries a diagnosis whose frame's set-up the browser refused in no other Session, though its page went away", () =>
        Effect.scoped(Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const directory = yield* folderForWrapper(executablePath ?? "", { prefix: "xrio-diagnostic-set-up-" })
          const asked = `${directory}/asked`
          // An article that adds a frame of another site a second after it loads, its own target, while the
          // diagnosis waits for its assertion; and that frame.
          let articles = 0
          let port = 0
          const server = createServer((incoming, response) => {
            if (incoming.url === "/article") {
              articles++
              writeFileSync(asked, "")
              response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(
                `<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article><script>addEventListener("load", () => setTimeout(() => { const frame = document.createElement("iframe"); frame.src = "http://localhost:${port}/frame"; document.body.append(frame) }, 1000))</script>`
              ))
              return
            }
            response.writeHead(incoming.url === "/frame" ? 200 : 404, { "content-type": "text/html; charset=utf-8" })
              .end(page("<p>A frame</p>"))
          })
          port = yield* listen(server, new Set())
          // Once the article was asked for, the first command that sets up a target is renamed to one the browser
          // does not know, which it refuses: the frame's set-up fails while the frame is still there, the Engine's
          // failure, and the driver closes the page for it.
          const wrapper = yield* browserReadingThrough(directory, [
            "my $refused = 0;",
            "while (my $message = <STDIN>) {",
            String
              .raw`  if (!$refused && -e $ARGV[0] && $message =~ s/"method":"Target\.setAutoAttach"/"method":"Target.setAutoAttachRefused"/) {`,
            "    $refused = 1;",
            "  }",
            "  print $message;",
            "}"
          ], asked)
          const database = yield* temporaryFile(maxMindDb([["93.184.216.0/24", { country: { iso_code: "DE" } }]]))
          const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
          const { origin } = yield* LocalSite
          const result = yield* Effect.gen(function*() {
            const fetcher = yield* Fetcher.Fetcher
            return yield* fetcher.diagnose(
              // No rule for an error, and attempts left: only the browser's failure could take another Session.
              yield* request({
                url: `http://127.0.0.1:${port}/article`,
                timeoutMs: 20_000,
                retryRules: { maxAttempts: 2, error: [] }
              }),
              new DiagnosticOptions({
                loadTimeoutMs: 5_000,
                networkIdleTimeoutMs: 1_000,
                assertionTimeoutMs: 8_000,
                selector: "#never"
              })
            )
          }).pipe(Effect.provide(
            Engine.layer({
              browser: {
                executablePath: wrapper,
                screen: { width: 1920, height: 1080 },
                environment: Browser.environmentFrom(process.env)
              },
              locationDatabase: database,
              stateDirectory,
              echoEndpoint: `${origin}/trace`,
              allow: ["127.0.0.1", "localhost"]
            }).pipe(Layer.fresh)
          ))
          assert.deepStrictEqual(result.error, { type: "NavigationFailed", message: "TARGET_NOT_SET_UP" })
          assert.strictEqual(articles, 1)
          assert.isFalse(result.notes.some((note) => note.includes("failed in the browser")), result.notes.join("; "))
        })))

      it.effect("retains a refused page and viewport JPEG without changing the Fetch error contract", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          // No action after the refusal, so that one attempt is read at once.
          const result = yield* fetcherDiagnose(`${origin}/diagnostic-refusal`, {}, { retryRules: { blocked: [] } })
          yield* Schema.decodeUnknownEffect(DiagnosticResult)(result)
          assert.deepStrictEqual([result.status, result.verdict, result.error], [403, "blocked", undefined])
          assert.include(result.html, "Request refused")
          const screenshot = Buffer.from(result.screenshotBase64 ?? "", "base64")
          assert.deepStrictEqual([...screenshot.subarray(0, 2)], [255, 216])
          assert.isAbove(screenshot.length, 1_000)
          assert.isAbove(result.timingsMs.session, 0)
          assert.isAtLeast(result.timingsMs.page, 500)
          assert.isAtLeast(result.timingsMs.total, result.timingsMs.session + result.timingsMs.page)
          // A block is waited for until the page's time is up, which leaves the
          // tenth of the Fetch's time that reading and rendering keep. A busy
          // Mac used up 0.3 s of 3 s, and once 0.6 s of 6 s, and ended the
          // Fetch as a Timeout; it used up to 0.31 s of 1 s of 10 s.
          const error = yield* Effect.flip(fetchPath("/diagnostic-refusal", { timeoutMs: 10_000 * timeScale }))
          assert.strictEqual(error._tag, "Blocked", error.message)
        }))

      it.effect("names the library device of a Session's Persona, and none for a Session that presents the machine", () =>
        Effect.gen(function*() {
          const result = yield* diagnostic("/article")
          yield* Schema.decodeUnknownEffect(DiagnosticResult)(result)
          // Where Sessions present Personas, a request that names no
          // operating system gets a Windows one; elsewhere, the machine.
          const persona = result.session.os !== machine
          const drawn = (yield* pinnedLibrary).entries.find((entry) => entry.device.id === result.session.personaId)
          assert.strictEqual(result.session.personaId !== undefined, persona)
          assert.strictEqual(drawn?.device.operatingSystem.name, persona ? "windows" : undefined)
        }))

      it.effect("pairs a late redirected document with its own HTTP response after an assertion wait", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          // No wait of the Retry Rules, so that the assertion's wait is the one that sees the redirect.
          const result = yield* fetcherDiagnose(`${origin}/diagnostic-late-redirect`, { selector: "#finished" }, {
            retryRules: { blocked: [] }
          })
          assert.deepStrictEqual([result.url, result.status, result.verdict], [`${origin}/diagnostic-final`, 201, "ok"])
          assert.include(result.html, "Visible destination content")
          assert.notInclude(result.html, "Checking")
          assert.deepStrictEqual(result.notes, [])
        }))

      it.effect("reads the document a refused page replaces itself with once its check passes, within the network-idle budget", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (const [path, status] of [["/diagnostic-challenge", 403], ["/diagnostic-challenge-429", 429]] as const) {
            const result = yield* diagnostic(path, { networkIdleTimeoutMs: 4_000 })
            assert.deepStrictEqual([result.url, result.status, result.verdict], [
              `${origin}/diagnostic-final`,
              201,
              "ok"
            ])
            assert.include(result.html, "Visible destination content")
            assert.deepStrictEqual(result.notes, [`the page navigated itself after its ${status}`])
          }
          // The Retry Rules' wait bounds the wait for the page to replace
          // itself: with no action after it, a refusal that never navigates
          // is read once the time the request gives the page runs out.
          const timeoutMs = 6_000 * timeScale
          const refused = yield* fetcherDiagnose(`${origin}/diagnostic-refusal`, { networkIdleTimeoutMs: 1_000 }, {
            timeoutMs,
            retryRules: { maxAttempts: 1 }
          })
          assert.deepStrictEqual([refused.status, refused.verdict, refused.notes], [403, "blocked", []])
          assert.isAtLeast(refused.timingsMs.total, timeoutMs * 0.9)
          assert.isBelow(refused.timingsMs.total, timeoutMs)
        }))

      it.effect("reads the page a check in a frame of another site lets through, at the same address", () =>
        Effect.gen(function*() {
          const { origin, served } = yield* makeBlockSite
          const result = yield* fetcherDiagnose(`${origin}/passed-in-a-frame`, { networkIdleTimeoutMs: 5_000 })
          assert.deepStrictEqual([result.url, result.status, result.verdict], [
            `${origin}/passed-in-a-frame`,
            200,
            "ok"
          ])
          assert.include(result.notes, "the page navigated itself after its 403")
          assert.deepStrictEqual(
            served.filter((entry) => entry.path === "/passed-in-a-frame").map((entry) => entry.status),
            [403, 200]
          )
        }))

      it.effect("reads a page with a CAPTCHA laid over it as captcha in a diagnostic attempt too", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeBlockSite
          const result = yield* fetcherDiagnose(`${origin}/captcha-over-the-page`, { networkIdleTimeoutMs: 1_000 }, {
            timeoutMs: 6_000 * timeScale,
            retryRules: { maxAttempts: 1 }
          })
          assert.deepStrictEqual([result.status, result.verdict], [200, "captcha"])
        }))

      it.effect("reads a sign-in page a site sends its visitor to as blocked in a diagnostic attempt too, as a bot or not", () =>
        Effect.gen(function*() {
          const { origin } = yield* makeBlockSite
          const diagnosed = (path: string) =>
            fetcherDiagnose(`${origin}${path}`, { networkIdleTimeoutMs: 1_000 }, {
              timeoutMs: 6_000 * timeScale,
              retryRules: { maxAttempts: 1 }
            })
          for (const path of ["/sent-to-sign-in", "/checked-then-sent-to-sign-in"]) {
            const result = yield* diagnosed(path)
            assert.deepStrictEqual(
              [result.url, result.status, result.verdict],
              [`${origin}/accounts/sign-in?from=bot-detection`, 200, "blocked"],
              path
            )
          }
          const members = yield* diagnosed("/members")
          assert.deepStrictEqual(
            [members.url, members.status, members.verdict],
            [`${origin}/accounts/sign-in?next=%2Fmembers`, 200, "blocked"]
          )
        }))

      it.effect("reads the page a check served with 200 lets through, at the same address", () =>
        Effect.gen(function*() {
          const { origin, served } = yield* makeBlockSite
          const result = yield* fetcherDiagnose(`${origin}/served-check-passed`, { networkIdleTimeoutMs: 5_000 })
          assert.deepStrictEqual([result.url, result.status, result.verdict], [
            `${origin}/served-check-passed`,
            200,
            "ok"
          ])
          assert.include(result.notes, "the page navigated itself after its 200")
          assert.deepStrictEqual(
            served.filter((entry) => entry.path === "/served-check-passed").map((entry) => entry.status),
            [200, 200]
          )
        }))

      it.effect("waits as the Retry Rules say through each check a page replaces itself with, network-idle budget or none", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (const networkIdleTimeoutMs of [1_000, 0]) {
            const result = yield* diagnostic("/checked-twice", { networkIdleTimeoutMs })
            assert.deepStrictEqual(
              [result.url, result.status, result.verdict],
              [`${origin}/diagnostic-final`, 201, "ok"],
              String(networkIdleTimeoutMs)
            )
            assert.deepStrictEqual(result.notes, [
              "the page navigated itself after its 403",
              "the page navigated itself after its 429"
            ])
          }
          const { data, meta } = yield* fetchPath("/checked-twice")
          assert.deepStrictEqual([data.url, meta.verdict, meta.attempts], [`${origin}/diagnostic-final`, "ok", 1])
        }))

      it.effect("ends a diagnostic wait for a page that never goes quiet when the Retry Rules' wait ends", () =>
        Effect.gen(function*() {
          const stalled = yield* makeStalledSite("x")
          // A check that replaces itself with a refusal whose network never goes quiet.
          const { origin } = yield* makeTextSite({
            "/checking": html(
              403,
              page("<h1>Checking</h1><script>setTimeout(() => location.replace('/refused'), 1000)</script>")
            ),
            "/refused": html(403, refusalNeverQuiet(stalled.origin))
          })
          const timeoutMs = 20_000 * timeScale
          const result = yield* fetcherDiagnose(
            `${origin}/checking`,
            { networkIdleTimeoutMs: timeoutMs, assertionTimeoutMs: 0 },
            { timeoutMs, retryRules: { maxAttempts: 2, waitMs: 3_000 } }
          )
          // The first attempt's wait ended in time for the new Session.
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 ended blocked after \d+ ms; the Retry Rules took new-session$/
          )
        }))

      it.effect("leaves the time of a refused page's network wait to the new Session the Retry Rules take", () =>
        Effect.gen(function*() {
          const stalled = yield* makeStalledSite("x")
          const { origin, statuses } = yield* refusingFirst(refusalNeverQuiet(stalled.origin))
          const timeoutMs = 20_000 * timeScale
          const result = yield* fetcherDiagnose(
            `${origin}/`,
            { networkIdleTimeoutMs: timeoutMs, assertionTimeoutMs: 0 },
            { timeoutMs, retryRules: { maxAttempts: 2, waitMs: 2_000 } }
          )
          assert.deepStrictEqual([result.status, result.verdict, statuses], [200, "ok", [403, 200]])
        }))

      it.effect("notes how long a refused attempt took, though the wall clock steps back during it", () =>
        Effect.gen(function*() {
          const { origin, statuses } = yield* refusingFirst()
          // An Engine of its own: a step back would hold this describe's
          // Engine's Site of 127.0.0.1 an hour longer under every moment its
          // earlier pages left, such as when its last request started.
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${(yield* LocalSite).origin}/trace` }))
          const live = yield* Clock.Clock
          const took = yield* Stopwatch.start
          // The first attempt begins at once and prepares its Session before its page is refused, which
          // takes longer than 10 ms, so the step comes inside it. Before the refusal, so that the Site's
          // hold after it, a moment, is not an hour longer.
          const result = yield* fetcherDiagnose(
            `${origin}/`,
            { networkIdleTimeoutMs: 0, assertionTimeoutMs: 0 },
            { retryRules: { maxAttempts: 2, blocked: ["new-session"] } }
          ).pipe(Effect.provideService(Clock.Clock, steppingBack(live, afterMs(live, 10))), Effect.provide(engine))
          const tookMs = yield* took
          assert.deepStrictEqual([result.status, statuses], [200, [403, 200]])
          const noted = /^attempt 1 ended blocked after (\d+) ms; the Retry Rules took new-session$/.exec(
            result.notes[0] ?? ""
          )
          assert.isNotNull(noted, result.notes[0])
          assert.isAtMost(Number(noted?.[1]), tookMs)
        }))

      it.effect("leaves the time of a refused page's assertion to the new Session the Retry Rules take", () =>
        Effect.gen(function*() {
          const { origin, statuses } = yield* refusingFirst()
          const timeoutMs = 20_000 * timeScale
          const result = yield* fetcherDiagnose(
            `${origin}/`,
            { networkIdleTimeoutMs: 0, assertionTimeoutMs: timeoutMs, selector: "article" },
            { timeoutMs, retryRules: { maxAttempts: 2, waitMs: 2_000 } }
          )
          assert.deepStrictEqual([result.status, result.verdict, statuses], [200, "ok", [403, 200]])
          assert.match(
            result.notes[0] ?? "",
            /^attempt 1 ended blocked after \d+ ms; the Retry Rules took new-session$/
          )
        }))

      it.effect("does not wait for a page's own navigation unless the Verdict reads its first document as a block", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          for (
            const [path, status] of [["/diagnostic-self-replace", 200], ["/diagnostic-self-replace-403", 403]] as const
          ) {
            // It navigates within this budget, so only a wait after it would read the page it brings.
            const result = yield* diagnostic(path, { networkIdleTimeoutMs: 4_000 })
            assert.deepStrictEqual([result.url, result.status, result.verdict], [`${origin}${path}`, status, "ok"])
            assert.deepStrictEqual(result.notes, [], path)
          }
          // A page that turns its visitor away is a block, so the wait reads the page it brings.
          const refused = yield* diagnostic("/diagnostic-long-refusal", { networkIdleTimeoutMs: 4_000 })
          assert.deepStrictEqual([refused.url, refused.status, refused.verdict], [
            `${origin}/diagnostic-final`,
            201,
            "ok"
          ])
          assert.deepStrictEqual(refused.notes, ["the page navigated itself after its 403"])
        }))

      it.effect("waits for whole-page text and captures a missing assertion without failing the attempt", () =>
        Effect.gen(function*() {
          const text = yield* diagnostic("/diagnostic-text", { text: "delayed ARTICLE text" })
          assert.include(text.html, "Delayed article text</p>")
          assert.deepStrictEqual(text.notes, [])
          const missing = yield* diagnostic("/article", { selector: "#missing", assertionTimeoutMs: 250 })
          assert.deepStrictEqual([missing.status, missing.verdict, missing.error], [200, "ok", undefined])
          assert.include(missing.notes, "assertion did not appear within the wait")
        }))

      it.effect("captures a partial page when load times out and records a transport failure", () =>
        Effect.gen(function*() {
          const fetcher = yield* Fetcher.Fetcher
          const stalled = yield* makeStalledSite("<html><body><h1>Partial article</h1>" + " ".repeat(4_096))
          const options = new DiagnosticOptions({
            loadTimeoutMs: 750 * timeScale,
            networkIdleTimeoutMs: 250,
            assertionTimeoutMs: 0
          })
          const partial = yield* fetcher.diagnose(
            yield* request({ url: stalled.origin, timeoutMs: 3_000 * timeScale }),
            options
          )
          assert.include(partial.html, "Partial article")
          assert.include(partial.notes, "load event timed out")
          assert.include(partial.notes, "network idle timed out")
          const failed = yield* fetcher.diagnose(
            yield* request({ url: `http://127.0.0.1:${unusedPort}/` }),
            options
          )
          assert.strictEqual(failed.verdict, "error")
          assert.strictEqual(failed.error?.type, "NavigationFailed")
          assert.isUndefined(failed.status)
        }))

      it.effect("uses a distinct Fresh Session for every diagnostic attempt", () =>
        Effect.gen(function*() {
          const results = yield* Effect.all([diagnostic("/article"), diagnostic("/article")], { concurrency: 2 })
          assert.notStrictEqual(results[0].session.id, results[1].session.id)
          assert.deepStrictEqual(results.map((result) => String(result.session.exitCountry)), ["DE", "DE"])
        }))

      it.effect("reports how long a Fetch and a diagnosis took, though the wall clock steps back in each", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const live = yield* Clock.Clock
          // An Engine of its own, as for the refused attempt's note.
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          // Each prepares a Session and loads a page, which take longer than 50 ms, so the step comes inside it.
          const timed = <A, E>(effect: Effect.Effect<A, E, Fetcher.Fetcher | LocalSite>) =>
            Effect.gen(function*() {
              const took = yield* Stopwatch.start
              const result = yield* effect.pipe(
                Effect.provideService(Clock.Clock, steppingBack(live, afterMs(live, 50))),
                Effect.provide(engine)
              )
              return { result, tookMs: yield* took }
            })
          const fetched = yield* timed(fetchPath("/article"))
          const { total } = fetched.result.meta.timingsMs
          assert.isAtLeast(total, 50)
          assert.isAtMost(total, fetched.tookMs)
          assert.isAtMost(fetched.result.meta.cost.browserMs, total)
          const diagnosed = yield* timed(fetcherDiagnose(`${origin}/article`))
          const { page: pageMs, session: sessionMs, total: diagnosisTotal } = diagnosed.result.timingsMs
          assert.isAtLeast(diagnosisTotal, 50)
          assert.isAtMost(diagnosisTotal, diagnosed.tookMs)
          assert.isAtLeast(sessionMs, 0)
          assert.isAtLeast(pageMs, 0)
          assert.isAtMost(sessionMs + pageMs, diagnosisTotal)
        }))

      it.effect("prepares, loads and waits out its page though the wall clock steps an hour forward as its Session is prepared", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const live = yield* Clock.Clock
          // An Engine of its own, as for the timings above.
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          // Preparing the Session takes longer than 50 ms, so the step comes before the navigation, whose time left,
          // first answer's share and wait condition are all read after it.
          const fetched = yield* fetchPath("/article", {
            mode: "headless",
            timeoutMs: 20_000 * timeScale,
            waitFor: { type: "time", ms: 1_000 }
          }).pipe(Effect.provideService(Clock.Clock, steppingBy(live, hour, afterMs(live, 50))), Effect.provide(engine))
          assert.strictEqual(fetched.meta.verdict, "ok")
        }))

      it.effect("loads the page of a diagnosis though the wall clock steps an hour forward as its Session is prepared", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const live = yield* Clock.Clock
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          // A step that cut the diagnosis's budget would leave its load no time, and the page unloaded.
          const result = yield* fetcherDiagnose(`${origin}/article`).pipe(
            Effect.provideService(Clock.Clock, steppingBy(live, hour, afterMs(live, 50))),
            Effect.provide(engine)
          )
          assert.strictEqual(result.verdict, "ok")
          assert.notInclude(result.notes, "load event timed out")
        }))

      it.effect("ends a wait condition that never holds at the page's time, though the wall clock steps an hour back", () =>
        Effect.gen(function*() {
          const { origin } = yield* LocalSite
          const live = yield* Clock.Clock
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          // Ended by the page's time, not by the request's own timer, which would end it as "The fetch took longer".
          const failed = yield* Effect.flip(
            fetchPath("/article", {
              mode: "headless",
              timeoutMs: 6_000 * timeScale,
              waitFor: { type: "selector", selector: "#never-there" }
            }).pipe(
              Effect.provideService(Clock.Clock, steppingBy(live, -hour, afterMs(live, 50))),
              Effect.provide(engine)
            )
          )
          assert.strictEqual(failed._tag, "Timeout")
          assert.include(failed.message, "the wait for the element #never-there did not end within the page's time")
        }))
    }
  )
})
