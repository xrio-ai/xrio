// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { Page } from "@xrio-dev/driver"
import { Context, Effect, Exit, Fiber, Layer, Option, Scheduler, Schema, Tracer } from "effect"
import { type Cost, HttpUrl } from "xrio-contract"
import * as Fetcher from "../src/Fetcher.ts"
import * as RobotsTxt from "../src/RobotsTxt.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import { browserWith } from "./Browsers.ts"
import { engineLayer, executablePath, fetcherLayer, LocalSite, request, unlimited } from "./Fetchers.ts"
import {
  makeStalledSite,
  makeTextSite,
  makeTlsTextSite,
  type Received,
  type TextAnswer,
  unusedPort
} from "./Servers.ts"

// Reading and keeping each origin's robots.txt through the Fetcher, against
// local sites, each of which is an origin of its own on the Site 127.0.0.1.

const url = Schema.decodeSync(HttpUrl)

class OutOfRules extends Schema.TaggedError<OutOfRules>()("OutOfRules", { target: Schema.String }) {}

/** How many of `received`'s requests asked for `path`. */
const asked = (received: ReadonlyArray<Received>, path: string) =>
  received.filter(({ line }) => line.startsWith(`GET ${path} `)).length

const rules = "User-agent: *\nDisallow: /private\n"
const file = (status: number, body = rules): TextAnswer => ({ status, body })
const redirect = (location: string): TextAnswer => ({ status: 302, body: "", headers: { location } })

/** A site whose robots.txt disallows `/private`. */
const obeyedSite = () => makeTextSite({ "/robots.txt": file(200) })

/** Memory for two of `obeyedSite`'s files kept, and not three, whatever their ports. */
const roomForTwo = 2.5 * RobotsTxts.keptBytesOf(
  "http://127.0.0.1:65535",
  RobotsTxts.readingOf({ status: 200, body: new TextEncoder().encode(rules), whole: true })
)

/** `count` redirects in a row from `/robots.txt`, through `/hop1` and on, to `/final`, which answers `rules`. */
const chain = (count: number) => {
  const answers: Record<string, TextAnswer> = { "/final": file(200) }
  for (let hop = 0; hop < count; hop++) {
    answers[hop === 0 ? "/robots.txt" : `/hop${hop}`] = redirect(hop === count - 1 ? "/final" : `/hop${hop + 1}`)
  }
  return answers
}

/** `User-agent: *` and a comment, to fill all but `tail`, the last line, with no line break, to the bytes a read takes. */
const filled = (tail: string) => {
  const head = "User-agent: *\n"
  const room = RobotsTxt.maxBytes - head.length - "Disallow: /last".length - 1
  return `${head}${"#".repeat(room)}\n${tail}`
}

/** A 200 of `text` with its `Content-Length`, and no content encoding, so that its length is known. */
const knownLength = (text: string): TextAnswer => ({
  status: 200,
  body: text,
  headers: { "content-length": `${Buffer.byteLength(text)}` }
})

const echo = (origin: string) => Effect.succeed(`${origin}/trace`)

/** Whether `robots` lets a discovery load `path` of `origin`. */
const allows = (robots: RobotsTxts.RobotsTxts, origin: string, path: string) => robots.allows(url(`${origin}${path}`))

describe.skipIf(executablePath === undefined)("RobotsTxts with a browser", () => {
  layer(fetcherLayer(echo), { excludeTestServices: true })("and Site limits that hold nothing", (it) => {
    it.effect("reads an origin's robots.txt once, however many of its URLs ask at once, and obeys it", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": file(200) })
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        const paths = ["/", "/private", "/private/page", "/public", "/privately"]
        const allowed = yield* Effect.forEach(paths, (path) => allows(robots, site.origin, path), {
          concurrency: "unbounded"
        })
        assert.deepStrictEqual(allowed, [true, false, false, true, false])
        assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.strictEqual(asked(site.received, "/robots.txt"), 1)
        // Asked for as a crawler asks for it, from no page.
        const headers = site.received.find(({ line }) => line.startsWith("GET /robots.txt "))?.headers ?? []
        assert.isFalse(headers.some((header) => header.toLowerCase().startsWith("referer:")), headers.join("\n"))
      })))

    it.effect("reads an origin's robots.txt once while its URLs ask at once, though each yields at every step", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* obeyedSite()
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        // Each asking fiber hands the thread on after every step, so that
        // another can look for the origin's file between any two of its own.
        const asks = Array.from(
          { length: 20 },
          () => allows(robots, site.origin, "/private").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
        )
        assert.deepStrictEqual(yield* Effect.all(asks, { concurrency: "unbounded" }), Array(20).fill(false))
        assert.strictEqual(asked(site.received, "/robots.txt"), 1)
      })))

    it.effect("reads an origin's robots.txt for those who wait, whenever the first to ask is stopped", () =>
      Effect.gen(function*() {
        const site = yield* obeyedSite()
        const fetcher = yield* Fetcher.Fetcher
        // The first ask stopped after each number of the steps it takes, as
        // its fiber yields after every one, up to past its read's start.
        for (let steps = 0; steps < 40; steps++) {
          yield* Effect.scoped(Effect.gen(function*() {
            const robots = yield* RobotsTxts.make(fetcher)
            const first = yield* Effect.forkChild(
              allows(robots, site.origin, "/private").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
              { startImmediately: true }
            )
            for (let step = 0; step < steps; step++) yield* Effect.yieldNow
            yield* Fiber.interrupt(first)
            const next = yield* allows(robots, site.origin, "/private").pipe(Effect.timeoutOption("10 seconds"))
            assert.deepStrictEqual(next, Option.some(false), `stopped after ${steps} steps`)
          }))
        }
      }))

    it.effect("allows every path of an origin that answers its robots.txt with a 4xx, however its body comes", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        for (const status of [403, 404]) {
          const site = yield* makeTextSite({ "/robots.txt": file(status) })
          assert.isTrue(yield* allows(robots, site.origin, "/private"), `${status}`)
          assert.strictEqual(asked(site.received, "/robots.txt"), 1, `${status}`)
        }
        // A 401 that asks for Basic credentials, which the browser answers itself.
        const basic = yield* makeTextSite({
          "/robots.txt": { status: 401, body: "", headers: { "www-authenticate": "Basic realm=\"Members\"" } }
        })
        assert.isTrue(yield* allows(robots, basic.origin, "/private"))
        // A 404 whose body never ends, as HTML, as text past the 1,024 bytes
        // the browser sniffs, and as text short of them, which the hold
        // never gets: its status is the answer as its headers arrive.
        const stalled = [
          yield* makeStalledSite("<p>Not found</p>", { status: 404, headers: { "content-type": "text/html" } }),
          yield* makeStalledSite("Not found\n".repeat(205), { status: 404 }),
          yield* makeStalledSite("Not found", { status: 404 })
        ]
        const answered = yield* Effect.forEach(
          stalled,
          (site) => allows(robots, site.origin, "private").pipe(Effect.timeoutOption("10 seconds"))
        )
        assert.deepStrictEqual(answered, [Option.some(true), Option.some(true), Option.some(true)])
      })))

    it.effect("obeys a file whose site sends all the bytes a read takes, then holds its connection open", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        const comment = "# a line of the file's own\n"
        const padding = comment.repeat(Math.ceil(RobotsTxt.maxBytes / comment.length))
        const site = yield* makeStalledSite(`${rules}${padding}`.slice(0, RobotsTxt.maxBytes))
        const answered = yield* allows(robots, site.origin, "private").pipe(Effect.timeoutOption("10 seconds"))
        assert.deepStrictEqual(answered, Option.some(false))
      })))

    it.effect("obeys the last line of a whole file of exactly the bytes a read takes, its length declared, not of one a byte longer", () =>
      Effect.scoped(Effect.gen(function*() {
        // A body at the bound is known whole only when it is sent with its
        // `Content-Length` and no content encoding, as here; one shorter than
        // the bound is known whole however it is sent, as the read meets its
        // end. One at the bound sent in chunks or encoded is not: its last
        // line, with no line break, is not read as a rule, a stated limit,
        // since telling it whole would take one more read, which a site that
        // holds its connection open never answers.
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        const atBound = filled("Disallow: /last")
        const pastBound = filled("Disallow: /last2")
        assert.deepStrictEqual([atBound.length, pastBound.length], [RobotsTxt.maxBytes, RobotsTxt.maxBytes + 1])
        const whole = yield* makeTextSite({ "/robots.txt": knownLength(atBound) })
        assert.isFalse(yield* allows(robots, whole.origin, "/last"))
        // Its last line is cut at the bound, and might have named any path: left out.
        const longer = yield* makeTextSite({ "/robots.txt": knownLength(pastBound) })
        assert.deepStrictEqual(
          [yield* allows(robots, longer.origin, "/last"), yield* allows(robots, longer.origin, "/last2")],
          [true, true]
        )
      })))

    it.effect("allows nothing of an origin whose robots.txt answers a 5xx until it is read, read again once its time has passed", () =>
      Effect.scoped(Effect.gen(function*() {
        const answers: Record<string, TextAnswer> = { "/robots.txt": file(503) }
        const site = yield* makeTextSite(answers)
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher, { unreachableKeptMs: 1_000 })
        for (let ask = 0; ask < 2; ask++) {
          const error = yield* Effect.flip(allows(robots, site.origin, "/public"))
          assert.instanceOf(error, RobotsTxts.RobotsTxtUnreachable)
          assert.deepStrictEqual([error.origin, error.reason], [site.origin, "its server answered 503"])
        }
        // Asked again before its time has passed, it is not read again.
        assert.strictEqual(asked(site.received, "/robots.txt"), 1)
        answers["/robots.txt"] = file(200)
        yield* Effect.sleep("1100 millis")
        assert.isTrue(yield* allows(robots, site.origin, "/public"))
        assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.strictEqual(asked(site.received, "/robots.txt"), 2)
      })))

    it.effect("allows nothing of an origin that gives no answer, or whose host the Guard refuses", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        const refused = yield* Effect.flip(robots.allows(url(`http://127.0.0.1:${unusedPort}/page`)))
        assert.strictEqual(refused._tag, "RobotsTxtUnreachable")
        assert.include(refused.reason, "the browser could not load it: ")
        const guarded = yield* Effect.flip(robots.allows(url("http://10.0.0.1/page")))
        assert.strictEqual(guarded._tag, "RobotsTxtUnreachable")
        assert.include(guarded.reason, "the Guard refuses its host")
      })))

    it.effect("follows five redirects to an origin's robots.txt, and takes a sixth as no file", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        const five = yield* makeTextSite(chain(5))
        assert.isFalse(yield* allows(robots, five.origin, "/private"))
        assert.strictEqual(asked(five.received, "/final"), 1)
        const six = yield* makeTextSite(chain(6))
        assert.isTrue(yield* allows(robots, six.origin, "/private"))
        assert.deepStrictEqual([asked(six.received, "/hop5"), asked(six.received, "/final")], [1, 0])
        // Six where a redirect leads back to the first URL, which then
        // redirects on elsewhere: still six in a row, so the sixth target is
        // never asked for.
        let firstVisits = 0
        const loop: Record<string, TextAnswer> = { ...chain(0), "/one": redirect("/robots.txt") }
        Object.defineProperty(loop, "/robots.txt", {
          enumerable: true,
          get: () => redirect(firstVisits++ === 0 ? "/one" : "/three")
        })
        loop["/three"] = redirect("/four")
        loop["/four"] = redirect("/five")
        loop["/five"] = redirect("/final")
        const looping = yield* makeTextSite(loop)
        assert.isTrue(yield* allows(robots, looping.origin, "/private"))
        assert.deepStrictEqual([asked(looping.received, "/five"), asked(looping.received, "/final")], [1, 0])
        // The same where the way back names a fragment, which the browser
        // does not send: the request is the first URL's, and still counts on.
        let fragmentVisits = 0
        const fragment: Record<string, TextAnswer> = { ...loop, "/one": redirect("/robots.txt#again") }
        Object.defineProperty(fragment, "/robots.txt", {
          enumerable: true,
          get: () => redirect(fragmentVisits++ === 0 ? "/one" : "/three")
        })
        const backWithFragment = yield* makeTextSite(fragment)
        assert.isTrue(yield* allows(robots, backWithFragment.origin, "/private"))
        assert.deepStrictEqual(
          [asked(backWithFragment.received, "/five"), asked(backWithFragment.received, "/final")],
          [1, 0]
        )
      })))

    it.effect("takes the sixth redirect of a loop through two URLs, the first among them, as no file", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        // `/one` leads back to the first URL, with a fragment the browser
        // does not send, and the loop never ends: three asks of each.
        const site = yield* makeTextSite({ "/robots.txt": redirect("/one"), "/one": redirect("/robots.txt#again") })
        assert.isTrue(yield* allows(robots, site.origin, "/private"))
        assert.deepStrictEqual([asked(site.received, "/robots.txt"), asked(site.received, "/one")], [3, 3])
      })))

    it.effect("reads an origin's robots.txt again once the time to keep it has passed", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": file(200) })
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher, { keptForMs: 1_000 })
        for (let ask = 0; ask < 2; ask++) assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.strictEqual(asked(site.received, "/robots.txt"), 1)
        yield* Effect.sleep("1100 millis")
        assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.strictEqual(asked(site.received, "/robots.txt"), 2)
      })))

    it.effect("reads each of many origins' small files once, however often each is asked", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher)
        const sites = yield* Effect.all(Array.from({ length: 40 }, obeyedSite))
        for (let ask = 0; ask < 2; ask++) {
          const allowed = yield* Effect.forEach(sites, (site) => allows(robots, site.origin, "/private"), {
            concurrency: 10
          })
          assert.deepStrictEqual(allowed, Array(40).fill(false))
        }
        assert.deepStrictEqual(sites.map((site) => asked(site.received, "/robots.txt")), Array(40).fill(1))
      })))

    it.effect("lets go of the file read longest ago past the memory it keeps, and reads it again when met", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher, { maxKeptBytes: roomForTwo })
        const [a, b, c] = yield* Effect.all([obeyedSite(), obeyedSite(), obeyedSite()])
        // Asked again, `a` is still the file read longest ago, so it is let go
        // once `c` is read; read again, it lets `b` go, which `b` then does to `c`'s.
        for (const site of [a, b, a, c, a, b]) assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.deepStrictEqual([a, b, c].map((site) => asked(site.received, "/robots.txt")), [2, 2, 1])
      })))

    it.effect("keeps no more than its memory once reads begun together have ended", () =>
      Effect.scoped(Effect.gen(function*() {
        const robots = yield* RobotsTxts.make(yield* Fetcher.Fetcher, { maxKeptBytes: roomForTwo })
        const sites = yield* Effect.all([obeyedSite(), obeyedSite(), obeyedSite()])
        const askAll = Effect.forEach(sites, (site) => allows(robots, site.origin, "/private"), {
          concurrency: "unbounded"
        })
        // Three reads at once, then all three asked again: two at most were
        // kept, so at least one is read again.
        assert.deepStrictEqual(yield* askAll, [false, false, false])
        assert.deepStrictEqual(yield* askAll, [false, false, false])
        const reads = sites.map((site) => asked(site.received, "/robots.txt"))
        assert.isAtLeast(reads.reduce((sum, count) => sum + count, 0), 4, reads.join(", "))
      })))

    it.effect("counts five redirects in a row from where the browser sends them again for a critical client hint", () =>
      Effect.scoped(Effect.gen(function*() {
        // Over HTTPS, where a site's client hints apply; the third request
        // asks for a critical hint, so the browser sends the first three
        // again, and then the rest of the five redirects to the file.
        const answers = chain(5)
        answers["/hop2"] = {
          status: 302,
          body: "",
          headers: {
            location: "/hop3",
            "accept-ch": "Sec-CH-UA-Full-Version-List",
            "critical-ch": "Sec-CH-UA-Full-Version-List"
          }
        }
        const site = yield* makeTlsTextSite(answers)
        const { origin } = yield* LocalSite
        const engine = yield* Layer.build(engineLayer({
          browser: yield* browserWith(executablePath ?? "", [`--ignore-certificate-errors-spki-list=${site.pin}`]),
          echoEndpoint: `${origin}/trace`
        }))
        const robots = yield* RobotsTxts.make(Context.get(engine, Fetcher.Fetcher))
        assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.deepStrictEqual([asked(site.received, "/robots.txt"), asked(site.received, "/final")], [2, 1])
      })))

    it.effect("reads a file through a judge of its redirects, refused ones never asked for nor failed in its span, telling its cost", () =>
      Effect.scoped(Effect.gen(function*() {
        const target = yield* makeTextSite({ "/out": { status: 200, body: "out of the rules" } })
        const site = yield* makeTextSite({
          "/moved": redirect("/next"),
          "/next": redirect(`${target.origin}/out`),
          "/elsewhere": redirect("ftp://127.0.0.1/file"),
          "/file": { status: 200, body: "the file" }
        })
        const fetcher = yield* Fetcher.Fetcher
        const costs: Array<Cost> = []
        const options = {
          maxBytes: Page.BodyBytes.make(1_024),
          maxRedirects: 5,
          timeoutMs: 30_000,
          countCost: (cost: Cost) => void costs.push(cost)
        }
        const judged: Array<readonly [string, string]> = []
        const judge = (to: HttpUrl, from: string) =>
          Effect.suspend(() => {
            judged.push([to, from])
            return to.endsWith("/out") ? Effect.fail(new OutOfRules({ target: to })) : Effect.void
          })
        // The read's own span, which ends as the refusal is given it as a value, not as a failure holding its URLs.
        const spans: Array<Tracer.Span> = []
        const tracer = Tracer.make({
          span(spanOptions) {
            const span = Tracer.nativeTracer.span(spanOptions)
            spans.push(span)
            return span
          }
        })
        const error = yield* Effect.flip(
          fetcher.fetchFile(url(`${site.origin}/moved`), { ...options, judgeRedirect: judge }).pipe(
            Effect.provideService(Tracer.Tracer, tracer)
          )
        )
        assert.deepInclude(error, { _tag: "OutOfRules", target: `${target.origin}/out` })
        const read = spans.find((span) => span.name === "Fetcher.readFile")
        assert.isTrue(read?.status._tag === "Ended" && Exit.isSuccess(read.status.exit))
        assert.deepStrictEqual(judged, [
          [`${site.origin}/next`, `${site.origin}/moved`],
          [`${target.origin}/out`, `${site.origin}/next`]
        ])
        // A redirect to no http or https URL is not followed, nor its judge asked.
        const unjudged = yield* Effect.flip(
          fetcher.fetchFile(url(`${site.origin}/elsewhere`), { ...options, judgeRedirect: judge })
        )
        assert.deepInclude(unjudged, {
          _tag: "FileNotRead",
          reason: "it redirected to no http or https URL without a user name or password"
        })
        assert.lengthOf(judged, 2)
        // Long enough for a request the browser would have sent to arrive.
        yield* Effect.sleep("1 second")
        assert.isEmpty(target.received)
        // Unjudged, it follows them.
        const followed = yield* fetcher.fetchFile(url(`${site.origin}/moved`), options)
        assert.deepStrictEqual([followed.url, followed.status], [`${target.origin}/out`, 200])
        const theFile = yield* fetcher.fetchFile(url(`${site.origin}/file`), options)
        assert.strictEqual(new TextDecoder().decode(theFile.body), "the file")
        // Each read told its cost once, the two its judge refused among them.
        assert.lengthOf(costs, 4)
        for (const cost of costs) assert.isAbove(cost.browserMs, 0)
        assert.isAbove(costs.at(-1)?.bytes ?? 0, 0)
      })))
  })

  layer(fetcherLayer(echo, { maxBodyMiB: 1 }), { excludeTestServices: true })("and bodies of at most 1 MiB", (it) => {
    it.effect("reads no more of a robots.txt than its first 500 KiB, however long it is", () =>
      Effect.scoped(Effect.gen(function*() {
        const padding = "# a line of the file's own, which says nothing\n"
        const body = `${rules}${padding.repeat(Math.ceil((2 * 1024 * 1024) / padding.length))}Disallow: /late\n`
        const site = yield* makeTextSite({ "/robots.txt": file(200, body) })
        const fetcher = yield* Fetcher.Fetcher
        const read = yield* fetcher.fetchFile(url(`${site.origin}/robots.txt`), {
          maxBytes: Page.BodyBytes.make(RobotsTxt.maxBytes),
          maxRedirects: RobotsTxts.maxRedirects,
          timeoutMs: RobotsTxts.readTimeoutMs
        })
        // Not refused for a length past the Fetcher's bound for a page: the rest was never read.
        assert.deepStrictEqual([read.status, read.body.byteLength], [200, RobotsTxt.maxBytes])
        const robots = yield* RobotsTxts.make(fetcher)
        assert.isFalse(yield* allows(robots, site.origin, "/private"))
        assert.isTrue(yield* allows(robots, site.origin, "/late"))
      })))
  })

  layer(fetcherLayer(echo, { siteLimits: { ...unlimited, intervalMs: 10_000 } }), { excludeTestServices: true })(
    "and a Site's requests 10 seconds apart",
    (it) => {
      it.effect("reads a robots.txt as one of its Site's requests, whose start the next one waits for", () =>
        Effect.scoped(Effect.gen(function*() {
          const site = yield* makeTextSite({ "/robots.txt": file(200) })
          const fetcher = yield* Fetcher.Fetcher
          const robots = yield* RobotsTxts.make(fetcher)
          assert.isTrue(yield* allows(robots, site.origin, "/public"))
          const error = yield* Effect.flip(
            fetcher.fetch(yield* request({ url: `${site.origin}/public`, timeoutMs: 2_000 }))
          )
          assert.strictEqual(error._tag, "Timeout")
          assert.include(error.message, "its requests start 10000 ms apart")
        })))
    }
  )

  layer(
    fetcherLayer(echo, {
      siteLimits: { maxInFlight: 1_000, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, honorRetryAfter: true }
    }),
    { excludeTestServices: true }
  )("and a Site's Retry-After honored in full", (it) => {
    it.effect("holds the Site by a robots.txt's Retry-After, as by any answer of its", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({
          "/robots.txt": { status: 429, body: "", headers: { "retry-after": "60" } }
        })
        const fetcher = yield* Fetcher.Fetcher
        const robots = yield* RobotsTxts.make(fetcher)
        // A 4xx: no file, so every path is allowed, and the Site is held all the same.
        assert.isTrue(yield* allows(robots, site.origin, "/private"))
        const error = yield* Effect.flip(
          fetcher.fetch(yield* request({ url: `${site.origin}/public`, timeoutMs: 2_000 }))
        )
        assert.strictEqual(error._tag, "Timeout")
        assert.include(error.message, "its errors or its Retry-After hold it until")
      })))
  })

  layer(
    fetcherLayer(echo, { siteLimits: { maxInFlight: 1_000, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0 } }),
    { excludeTestServices: true }
  )("and a Site's Retry-After not honored, as by default", (it) => {
    it.effect("holds the Site by no robots.txt's Retry-After", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({
          "/robots.txt": { status: 429, body: "", headers: { "retry-after": "60" } },
          "/public": { status: 200, body: "public" }
        })
        const fetcher = yield* Fetcher.Fetcher
        const robots = yield* RobotsTxts.make(fetcher)
        assert.isTrue(yield* allows(robots, site.origin, "/private"))
        // The 429 is an error all the same, whose backoff of 0 holds the Site for none.
        const fetched = yield* fetcher.fetch(yield* request({ url: `${site.origin}/public`, timeoutMs: 2_000 }))
        assert.strictEqual(fetched.meta.status, 200)
      })))
  })
})
