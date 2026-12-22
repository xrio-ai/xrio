// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Deferred, Effect, Logger, References, Schema, Tracer } from "effect"
import { gzipSync } from "node:zlib"
import { vi } from "vitest"
import {
  Blocked,
  type FetchRequest,
  type FetchResponse,
  ForbiddenTarget,
  HttpUrl,
  MapRequest,
  MapResponse,
  NavigationFailed
} from "xrio-contract"
import * as Discovery from "../src/Discovery.ts"
import type {
  FetchedFile,
  FetchError,
  FileNotRead,
  FileOptions,
  PageRedirectOptions,
  RedirectOptions
} from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as Mapper from "../src/Mapper.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import { withMonotonicTime } from "./WallClock.ts"

/**
 * The reads a sitemap's parser makes, while a case sets `buffer` to the body
 * it hands over: `Buffer.from` over that body's memory, as the parser makes
 * its buffer, gives it behind a proxy that calls `read` for each read of a
 * byte by its index. Every other `Buffer.from` is Node's own.
 */
const parsing = vi.hoisted(() => ({
  buffer: undefined as ArrayBufferLike | undefined,
  read: () => {}
}))

vi.mock("node:buffer", async (original) => {
  const actual = await original<typeof import("node:buffer")>()
  const from = (...args: Parameters<typeof actual.Buffer.from>) => {
    const made = actual.Buffer.from(...args)
    const [first]: ReadonlyArray<unknown> = args
    if (parsing.buffer === undefined || first !== parsing.buffer) return made
    return new Proxy(made, {
      get: (target, key) => {
        if (typeof key === "string" && /^\d+$/.test(key)) parsing.read()
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      }
    })
  }
  return {
    ...actual,
    Buffer: new Proxy(actual.Buffer, { get: (target, key) => key === "from" ? from : Reflect.get(target, key) })
  }
})

// A Map over a stand-in for the Fetcher, which answers from a Site written
// out in each test, as the Fetcher answers: a page with its links, a
// redirect it follows once its judge allows it, a file, or an error.

/** How the stand-in answers a URL. */
type Answer =
  /** A page, with the URLs it links to, at `at` when it goes there by itself. */
  | { readonly links: ReadonlyArray<string>; readonly at?: string }
  /** A page that goes to `goes` by itself, as by script, unjudged. */
  | { readonly goes: string }
  /** A redirect to `to`. */
  | { readonly to: string }
  /** A file, with its status and body. */
  | { readonly status: number; readonly body: string | Uint8Array }
  /** A file that comes after `delayMs`, as a slow site sends it. */
  | { readonly status: number; readonly slowBody: () => Uint8Array; readonly delayMs: number }
  /** A Fetch that fails with `error`. */
  | { readonly error: FetchError }
  /** `first` the first time it is asked for, and `later` after. */
  | { readonly first: Answer; readonly later: Answer }
  /** A Fetch that never answers. */
  | "hangs"
  /** An attempt that fails, after which the Fetch asks for its URL once more, as a retry does; failed again, it never answers. */
  | "attemptFails"

const encode = (text: string) => new TextEncoder().encode(text)

/** A page's Fetch, as the Fetcher answers one, at `url`, its links `links`. */
const answered = (url: string, links: ReadonlyArray<string>): FetchResponse => ({
  data: { url, links },
  meta: {
    requestId: "page",
    status: 200,
    verdict: "ok",
    mode: "headless",
    session: { id: "session", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: 1_000, browserMs: 10 }
  }
})

/** The `meta` a page's Fetch that a refused redirect ended carries, as the Fetcher gives it with the refusal. */
const refusedPageMeta = {
  mode: "headless",
  session: { id: "session", os: "windows" },
  attempts: 1,
  timingsMs: { total: 50 },
  cost: { bytes: 400, browserMs: 4 }
} as const

/** What each file read costs, as the stand-in tells it. */
const fileCost = { bytes: 100, browserMs: 1 }

/**
 * A stand-in for the Fetcher over `site`: each URL's answer, and 404 for any
 * other. It records each URL a page's Fetch or a file's read asks for, each
 * redirect's target only once its judge allows it, as the Fetcher sends the
 * request then, the requests each Fetch was given and the options of each
 * file's read; and tells each read's cost, whatever it ends with. A page's
 * Fetch that a refused redirect ends fails with the judge's refusal made
 * again with `refusedPageMeta`, as the Fetcher's does.
 */
const standIn = (site: Readonly<Record<string, Answer>>) => {
  const pagesAsked: Array<string> = []
  const filesAsked: Array<string> = []
  const fetchRequests: Array<FetchRequest> = []
  const fileOptions: Array<FileOptions> = []
  const times = new Map<string, number>()
  /** The answer for `url`, by how many times it was asked for before. */
  const answerOf = (url: string): Answer | undefined => {
    const count = times.get(url) ?? 0
    times.set(url, count + 1)
    const answer = site[url]
    return answer !== undefined && typeof answer !== "string" && "first" in answer
      ? count === 0 ? answer.first : answer.later
      : answer
  }
  /** Where `url` leads, its redirects followed as `judge` allows, recording each URL asked in `asked`. */
  const follow = <E>(
    url: string,
    asked: Array<string>,
    judge: RedirectOptions<E>["judgeRedirect"]
  ): Effect.Effect<{ readonly url: string; readonly answer: Answer | undefined }, E> =>
    Effect.gen(function*() {
      asked.push(url)
      const answer = answerOf(url)
      if (answer !== undefined && typeof answer !== "string" && "goes" in answer) {
        return yield* follow(new URL(answer.goes, url).href, asked, judge)
      }
      if (answer === undefined || typeof answer === "string" || !("to" in answer)) return { url, answer }
      const target = new URL(answer.to, url).href
      if (judge !== undefined) yield* judge(HttpUrl.make(target), url)
      return yield* follow(target, asked, judge)
    })
  const fetcher: Mapper.MapFetcher = {
    fetch: <E = never>(request: FetchRequest, options?: PageRedirectOptions<E>) =>
      Effect.gen(function*() {
        fetchRequests.push(request)
        const attempt = () =>
          follow(request.url, pagesAsked, options?.judgeRedirect).pipe(
            Effect.mapError((refusal) => refusal.withMeta(refusedPageMeta))
          )
        const first = yield* attempt()
        const { answer, url } = first.answer === "attemptFails" ? yield* attempt() : first
        if (answer === "hangs" || answer === "attemptFails") return yield* Effect.never
        if (answer !== undefined && "error" in answer) return yield* answer.error
        if (answer === undefined || !("links" in answer)) return answered(url, [])
        return answered(answer.at ?? url, answer.links)
      }),
    fetchFile: <E = never>(url: HttpUrl, options: FileOptions & RedirectOptions<E>) =>
      Effect.gen(function*() {
        fileOptions.push(options)
        const followed = yield* follow(url, filesAsked, options.judgeRedirect)
        const { answer } = followed
        if (answer === "hangs") return yield* Effect.never
        if (answer === undefined || typeof answer === "string" || !("status" in answer)) {
          const missing: FetchedFile = { url: followed.url, status: 404, body: new Uint8Array(0), whole: true }
          return missing
        }
        if ("slowBody" in answer) yield* Effect.sleep(answer.delayMs)
        const body = "slowBody" in answer
          ? answer.slowBody()
          : typeof answer.body === "string"
          ? encode(answer.body)
          : answer.body
        const file: FetchedFile = { url: followed.url, status: answer.status, body, whole: true }
        return file
      }).pipe(Effect.ensuring(Effect.sync(() => options.countCost?.(fileCost)))) as Effect.Effect<
        FetchedFile,
        FileNotRead | E
      >
  }
  return { fetcher, pagesAsked, filesAsked, fetchRequests, fileOptions }
}

/**
 * A clock for a Map's case, made from `live`, whose monotonic time stands
 * still until `handOver` is called, as a stand-in hands a file over, and from
 * then on moves 1 ms at each reading until it is 1 ms past `timeoutMs`, where
 * it stays: past it, since the time limit's own start is read to the
 * microsecond, so the time it counts can be a fraction over the Map's time,
 * which a clock stopped at `timeoutMs` would never reach. A sleep on it that
 * ends after the hand-over waits for it to move, so that the Map's timer,
 * which reads it as it wakes, cannot read it first. `readings` gives how many
 * readings have come since the hand-over, up to `timeoutMs + 1`, and
 * `readPastTime` how many came once the time was over.
 */
const readingClock = (live: Clock.Clock, timeoutMs: number) => {
  const heldAt = live.monotonicTimeNanosUnsafe()
  const running = Deferred.makeUnsafe<void>()
  let handedOver = false
  let readings: number | undefined
  let readPastTime = 0
  const monotonic = () => {
    if (readings === undefined) {
      if (!handedOver) return heldAt
      readings = 0
      Deferred.doneUnsafe(running, Effect.void)
    }
    if (readings === timeoutMs + 1) readPastTime++
    readings = Math.min(readings + 1, timeoutMs + 1)
    return heldAt + BigInt(readings) * 1_000_000n
  }
  const sleep: Clock.Clock["sleep"] = (duration) =>
    Effect.andThen(
      live.sleep(duration),
      Effect.suspend(() => handedOver ? Deferred.await(running) : Effect.void)
    )
  return {
    clock: Object.assign(withMonotonicTime(live, monotonic), { sleep }) satisfies Clock.Clock,
    handOver: () => {
      handedOver = true
    },
    readings: () => readings,
    readPastTime: () => readPastTime
  }
}

/** A Map of `fields` through `fetcher`, by a Mapper made for it in the test's scope. */
const mapWith = (
  fetcher: Mapper.MapFetcher,
  fields: Partial<ConstructorParameters<typeof MapRequest>[0]>,
  options?: Mapper.MapOptions
) =>
  Effect.flatMap(
    Effect.flatMap(Guard.make({ allow: [] }), (guard) => Mapper.make(fetcher, guard)),
    (mapper) => mapper.map(new MapRequest({ url: HttpUrl.make(`${origin}/`), ...fields }), options)
  )

const origin = "https://example.com"
const at = (path: string) => `${origin}${path}`

const robots = (text: string): Answer => ({ status: 200, body: text })
const urlsetText = (...entries: ReadonlyArray<string>) =>
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.join("")}</urlset>`
const urlset = (...entries: ReadonlyArray<string>): Answer => ({ status: 200, body: urlsetText(...entries) })
const index = (...sitemaps: ReadonlyArray<string>): Answer => ({
  status: 200,
  body: `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
    sitemaps.map((sitemap) => `<sitemap><loc>${sitemap}</loc></sitemap>`).join("")
  }</sitemapindex>`
})
const entry = (loc: string, lastmod?: string) =>
  `<url><loc>${loc}</loc>${lastmod === undefined ? "" : `<lastmod>${lastmod}</lastmod>`}</url>`

/** The URLs a Map listed, each with how it was found. */
const listed = (response: MapResponse): Array<readonly [string, string, string | null]> =>
  response.data.urls.map(({ foundBy, foundIn, url }) => [url, foundBy, foundIn ?? null])

/**
 * A Site whose start page redirects to /en/, then goes elsewhere by itself, through a redirect to each of three other
 * origins of the Site whose files let go of the start URL's once kept, as in the tests of a file read again below,
 * so that its origin's file is let go of during the Fetch, and read again, as `later`, when the page where the Fetch
 * ended is judged: the last of them goes back to `back` by itself, which answers then with a link to /found.
 */
const readAgainDuringStart = (later: string, back: string) => {
  const others = ["b", "c", "d"].map((name) => `https://${name}.example.com`)
  const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
  const returned: Answer = { links: [at("/found")] }
  const site: Record<string, Answer> = {
    [at("/robots.txt")]: { first: robots("User-agent: *\nAllow: /\n"), later: robots(`User-agent: *\n${later}\n`) },
    [at("/")]: { first: { to: at("/en/") }, later: returned },
    [at("/en/")]: { first: { goes: at("/away") }, later: returned },
    [at("/away")]: { to: `${others[0]}/x` },
    [`${others[0]}/x`]: { to: `${others[1]}/x` },
    [`${others[1]}/x`]: { to: `${others[2]}/x` },
    [`${others[2]}/x`]: { goes: at(back) }
  }
  for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
  return standIn(site)
}

describe("Mapper", () => {
  it("reads a key's origin from its text, as the URL parser writes the origin", () => {
    const written = [
      "https://Example.COM:443/a?b=1#c",
      "http://example.com:8080/",
      "http://[::1]:81/x//y",
      "https://b\u00fccher.example/p",
      "http://127.0.0.1/a/b",
      "https://example.com?query",
      "https://example.com/a:b//c"
    ]
    for (const text of written) {
      const key = Discovery.keyOf(HttpUrl.make(new URL(text).href))
      assert.isDefined(key)
      assert.strictEqual(Mapper.originOf(HttpUrl.make(key ?? "")), new URL(text).origin)
    }
  })

  it.effect("lists the start URL, the URLs its sitemaps list and those its pages link to, each once, in their order", () =>
    Effect.gen(function*() {
      const { fetcher, filesAsked } = standIn({
        [at("/robots.txt")]: robots(`User-agent: *\nAllow: /\nSitemap: ${at("/maps/pages.xml.gz")}\n`),
        [at("/maps/pages.xml.gz")]: {
          status: 200,
          body: gzipSync(encode(urlsetText(entry(at("/b"), "2026-11-30"), entry("/c#part"))))
        },
        [at("/sitemap.xml")]: urlset(entry(at("/a")), entry(at("/b"))),
        [at("/")]: { links: [at("/a"), at("/d?x=1#top"), at("/D?x=1")] },
        [at("/a")]: { links: [at("/"), at("/e")] }
      })
      const response = yield* mapWith(fetcher, {}, { requestId: "map-1" })
      assert.deepStrictEqual(listed(response), [
        [at("/"), "start", null],
        [at("/D?x=1"), "link", at("/")],
        [at("/a"), "link", at("/")],
        [at("/b"), "sitemap", at("/sitemap.xml")],
        [at("/c"), "sitemap", at("/maps/pages.xml.gz")],
        [at("/d?x=1"), "link", at("/")],
        [at("/e"), "link", at("/a")]
      ])
      assert.strictEqual(response.data.urls.find(({ url }) => url === at("/b"))?.lastModified, "2026-11-30")
      assert.strictEqual(response.data.ended, "complete")
      // The robots.txt once, then /sitemap.xml, then the sitemap it names, whose date reaches a URL listed already.
      assert.deepStrictEqual(filesAsked, [at("/robots.txt"), at("/sitemap.xml"), at("/maps/pages.xml.gz")])
      assert.deepStrictEqual(
        [response.meta.requestId, response.meta.sitemaps, response.meta.pages],
        ["map-1", 2, 7]
      )
      // Seven pages and three files.
      assert.deepStrictEqual(response.meta.cost, { bytes: 7_300, browserMs: 73 })
      // The answer is one the contract takes.
      assert.isTrue(Schema.is(MapResponse)(response))
    }))

  it.effect("gives a sitemap's date to a URL a page linked to first, which keeps how it was found first", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/sitemap.xml")]: urlset(entry(at("/a"), "2026-11-30"), entry(at("/b"))),
        [at("/")]: { links: [at("/a"), at("/b")] }
      })
      const response = yield* mapWith(fetcher, {})
      assert.deepStrictEqual(response.data.urls, [
        { url: HttpUrl.make(at("/")), foundBy: "start" },
        { url: HttpUrl.make(at("/a")), foundBy: "link", foundIn: HttpUrl.make(at("/")), lastModified: "2026-11-30" },
        { url: HttpUrl.make(at("/b")), foundBy: "link", foundIn: HttpUrl.make(at("/")) }
      ])
    }))

  it.effect("loads every page once, the start page first, and each for its links alone", () =>
    Effect.gen(function*() {
      const { fetchRequests, fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/a"), at("/b")] },
        [at("/a")]: { links: [at("/b"), at("/")] },
        [at("/b")]: { links: [at("/a")] }
      })
      yield* mapWith(fetcher, { sources: "links" })
      assert.deepStrictEqual(pagesAsked, [at("/"), at("/a"), at("/b")])
      for (const request of fetchRequests) assert.deepStrictEqual(request.formats, ["links"])
      // Without the page a site refused, which a Fetch carries by default and a Map does not give.
      assert.deepStrictEqual(fetchRequests.map((request) => request.blockedPage), [false, false, false])
    }))

  it.effect("lists no URL out of scope, excluded, not included or that robots.txt disallows, and loads none", () =>
    Effect.gen(function*() {
      const site = {
        [at("/robots.txt")]: robots("User-agent: *\nDisallow: /private\n"),
        [at("/sitemap.xml")]: urlset(entry("https://other.example/x"), entry(at("/private/s")), entry(at("/docs/s"))),
        [at("/docs/")]: {
          links: [at("/docs/a"), at("/docs/old/a"), at("/private/a"), "https://www.example.com/docs/w", at("/blog")]
        }
      }
      const { fetcher, pagesAsked } = standIn(site)
      const response = yield* mapWith(fetcher, { url: HttpUrl.make(at("/docs/")), exclude: ["/docs/old"] })
      assert.deepStrictEqual(listed(response), [
        [at("/blog"), "link", at("/docs/")],
        [at("/docs/"), "start", null],
        [at("/docs/a"), "link", at("/docs/")],
        [at("/docs/s"), "sitemap", at("/sitemap.xml")],
        ["https://www.example.com/docs/w", "link", at("/docs/")]
      ])
      for (const path of ["/private/a", "/private/s", "/docs/old/a"]) assert.notInclude(pagesAsked, at(path))
      assert.notInclude(pagesAsked, "https://other.example/x")
      // The host alone, and the path alone, with an include rule.
      const host = yield* mapWith(standIn(site).fetcher, { url: HttpUrl.make(at("/docs/")), scope: "host" })
      assert.notInclude(host.data.urls.map(({ url }): string => url), "https://www.example.com/docs/w")
      const path = yield* mapWith(standIn(site).fetcher, {
        url: HttpUrl.make(at("/docs/")),
        scope: "path",
        include: ["/docs/a"]
      })
      // The start URL is not included, though its page is read for its links.
      assert.deepStrictEqual(listed(path), [[at("/docs/a"), "link", at("/docs/")]])
    }))

  it.effect("lists and loads what robots.txt disallows when the request ignores it", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/robots.txt")]: robots("User-agent: *\nDisallow: /\n"),
        [at("/")]: { links: [at("/private")] },
        [at("/private")]: { links: [] }
      })
      const obeyed = yield* mapWith(fetcher, {})
      assert.deepStrictEqual(listed(obeyed), [])
      assert.deepStrictEqual(pagesAsked, [])
      const ignored = yield* mapWith(fetcher, { ignoreRobotsTxt: true })
      assert.deepStrictEqual(listed(ignored), [[at("/"), "start", null], [at("/private"), "link", at("/")]])
      assert.deepStrictEqual(pagesAsked, [at("/"), at("/private")])
    }))

  it.effect("stops at its limit, and says so", () =>
    Effect.gen(function*() {
      const links = Array.from({ length: 20 }, (_, page) => at(`/${page}`))
      const { fetcher } = standIn({ [at("/")]: { links } })
      const response = yield* mapWith(fetcher, { limit: 5 })
      assert.strictEqual(response.data.urls.length, 5)
      assert.strictEqual(response.data.ended, "limit")
      // A limit the Site's URLs reach ends it, and one they do not leaves it complete.
      const reached = yield* mapWith(fetcher, { limit: 21 })
      assert.deepStrictEqual([reached.data.urls.length, reached.data.ended], [21, "limit"])
      const all = yield* mapWith(fetcher, { limit: 22 })
      assert.deepStrictEqual([all.data.urls.length, all.data.ended], [21, "complete"])
    }))

  it.effect("takes a sitemap's URLs as one link from the start URL, and goes no deeper than its depth", () =>
    Effect.gen(function*() {
      const site = {
        [at("/sitemap.xml")]: urlset(entry(at("/s"))),
        [at("/")]: { to: at("/home") },
        [at("/home")]: { links: [at("/a")] },
        [at("/a")]: { links: [at("/b")] },
        [at("/s")]: { links: [at("/t")] }
      }
      const zero = yield* mapWith(standIn(site).fetcher, { maxDepth: 0 })
      assert.deepStrictEqual(listed(zero), [[at("/"), "start", null], [at("/home"), "redirect", at("/")]])
      const one = standIn(site)
      const response = yield* mapWith(one.fetcher, { maxDepth: 1 })
      assert.deepStrictEqual(listed(response), [
        [at("/"), "start", null],
        [at("/a"), "link", at("/home")],
        [at("/home"), "redirect", at("/")],
        [at("/s"), "sitemap", at("/sitemap.xml")]
      ])
      // Pages 1 link from the start URL are not loaded, since none of their links would be taken.
      assert.deepStrictEqual(one.pagesAsked, [at("/"), at("/home")])
    }))

  it.effect("reads sitemaps alone, loading no page, or links alone, reading no sitemap", () =>
    Effect.gen(function*() {
      const site = {
        [at("/sitemap.xml")]: urlset(entry(at("/s"))),
        [at("/")]: { links: [at("/a")] }
      }
      const sitemaps = standIn(site)
      const fromSitemaps = yield* mapWith(sitemaps.fetcher, { sources: "sitemaps" })
      assert.deepStrictEqual(listed(fromSitemaps), [[at("/"), "start", null], [
        at("/s"),
        "sitemap",
        at("/sitemap.xml")
      ]])
      assert.deepStrictEqual(sitemaps.pagesAsked, [])
      const links = standIn(site)
      const fromLinks = yield* mapWith(links.fetcher, { sources: "links" })
      assert.deepStrictEqual(listed(fromLinks), [[at("/"), "start", null], [at("/a"), "link", at("/")]])
      assert.deepStrictEqual(links.filesAsked, [at("/robots.txt")])
    }))

  it.effect("never asks for a redirect's target the rules refuse, and leaves that page's links unread", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/away"), at("/moved"), at("/hidden")] },
        [at("/robots.txt")]: robots("User-agent: *\nDisallow: /private\n"),
        [at("/away")]: { to: "https://other.example/" },
        [at("/hidden")]: { to: at("/private/page") },
        [at("/moved")]: { to: at("/hop") },
        [at("/hop")]: { to: at("/new") },
        [at("/new")]: { links: [at("/from-new")] },
        "https://other.example/": { links: [at("/never")] },
        [at("/private/page")]: { links: [at("/never")] }
      })
      const response = yield* mapWith(fetcher, {})
      assert.notInclude(pagesAsked, "https://other.example/")
      assert.notInclude(pagesAsked, at("/private/page"))
      assert.deepStrictEqual(listed(response), [
        [at("/"), "start", null],
        [at("/away"), "link", at("/")],
        [at("/from-new"), "link", at("/new")],
        [at("/hidden"), "link", at("/")],
        [at("/moved"), "link", at("/")],
        // Where the redirect to it came from: the URL before it in the chain.
        [at("/new"), "redirect", at("/hop")]
      ])
    }))

  it.effect("judges a page that went elsewhere by itself at its final URL", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/script"), at("/leaves")] },
        [at("/script")]: { links: [at("/after")], at: at("/landed") },
        [at("/leaves")]: { links: [at("/never")], at: "https://other.example/" }
      })
      const response = yield* mapWith(fetcher, {})
      assert.deepStrictEqual(listed(response), [
        [at("/"), "start", null],
        [at("/after"), "link", at("/landed")],
        [at("/landed"), "redirect", at("/script")],
        [at("/leaves"), "link", at("/")],
        [at("/script"), "link", at("/")]
      ])
    }))

  it.effect("follows its start page's redirects on its Site whatever the include rules say, and reads its links there", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { to: at("/en/") },
        [at("/en/")]: { links: [at("/blog/post"), at("/about")] },
        [at("/blog/post")]: { links: [] }
      })
      const response = yield* mapWith(fetcher, { include: ["/blog"], sources: "links" })
      // Neither the start URL nor where it led is listed, as the include rules take neither; the page there is read.
      assert.deepStrictEqual(listed(response), [[at("/blog/post"), "link", at("/en/")]])
      assert.deepStrictEqual(pagesAsked, [at("/"), at("/en/"), at("/blog/post")])
    }))

  it.effect("goes on as a Map that starts where its start page's redirects led, its scope and sitemaps read there", () =>
    Effect.gen(function*() {
      const www = "https://www.example.com"
      const { fetcher, filesAsked } = standIn({
        [at("/")]: { to: `${www}/` },
        [`${www}/`]: { links: [`${www}/docs`, at("/bare")] },
        [`${www}/sitemap.xml`]: urlset(entry(`${www}/listed`), entry(at("/bare-listed"))),
        [`${www}/docs`]: { links: [] },
        [`${www}/listed`]: { links: [] }
      })
      const response = yield* mapWith(fetcher, { scope: "host" })
      assert.deepStrictEqual(listed(response), [
        [at("/"), "start", null],
        [`${www}/`, "redirect", at("/")],
        [`${www}/docs`, "link", `${www}/`],
        [`${www}/listed`, "sitemap", `${www}/sitemap.xml`]
      ])
      assert.include(filesAsked, `${www}/sitemap.xml`)
      assert.notInclude(filesAsked, at("/sitemap.xml"))
    }))

  it.effect("judges the redirects of a page its start page went to by itself as a found URL's", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { goes: at("/landing") },
        [at("/landing")]: { to: at("/en/") },
        [at("/en/")]: { links: [at("/blog/post")] }
      })
      const response = yield* mapWith(fetcher, { include: ["/blog"], sources: "links" })
      assert.deepStrictEqual(listed(response), [])
      assert.notInclude(pagesAsked, at("/en/"))
    }))

  it.effect("takes a reload's redirect of the start URL as the start URL's own", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        // The start URL's page reloads itself, and its second answer redirects, as its first could have.
        [at("/")]: { first: { goes: at("/") }, later: { to: at("/en/") } },
        [at("/en/")]: { links: [at("/blog/post")] },
        [at("/blog/post")]: { links: [] }
      })
      const response = yield* mapWith(fetcher, { include: ["/blog"], sources: "links" })
      assert.deepStrictEqual(listed(response), [[at("/blog/post"), "link", at("/en/")]])
      assert.include(pagesAsked, at("/en/"))
    }))

  it.effect("judges its start page that went elsewhere by itself by the rules from where its redirects led", () =>
    Effect.gen(function*() {
      const www = "https://www.example.com"
      const { fetcher } = standIn({
        [at("/")]: { to: `${www}/en/` },
        // The page there goes elsewhere by itself, and that page redirects on `www`.
        [`${www}/en/`]: { goes: `${www}/landing` },
        [`${www}/landing`]: { to: `${www}/blog` },
        [`${www}/blog`]: { links: [`${www}/found`] }
      })
      const response = yield* mapWith(fetcher, { scope: "host", sources: "links" })
      assert.deepStrictEqual(listed(response), [
        [at("/"), "start", null],
        [`${www}/blog`, "redirect", `${www}/landing`],
        [`${www}/found`, "link", `${www}/blog`]
      ])
    }))

  it.effect("parses no URL a redirect comes from that is past the discovery's length, its redirect refused or taken", () =>
    Effect.gen(function*() {
      const long = at(`/${"a".repeat(Discovery.maxUrlLength + 1 - at("/").length)}`)
      const site = () =>
        standIn({
          [at("/")]: { goes: long },
          [long]: { to: at("/en/") },
          [at("/en/")]: { links: [at("/blog/post")] }
        })
      const refusing = site()
      const taking = site()
      const parse = vi.spyOn(URL, "parse")
      // Counted before the spy is restored, which clears what it recorded.
      let parsedLong = 0
      const [refused, taken] = yield* Effect.all([
        mapWith(refusing.fetcher, { include: ["/blog"], sources: "links" }),
        mapWith(taking.fetcher, { maxDepth: 0, sources: "links" })
      ]).pipe(
        Effect.ensuring(Effect.sync(() => {
          parsedLong = parse.mock.calls.filter(([text]) => text.length > Discovery.maxUrlLength).length
          parse.mockRestore()
        }))
      )
      assert.strictEqual(parsedLong, 0)
      // Of no chain, its redirect is a found URL's, which the include rules refuse.
      assert.deepStrictEqual(listed(refused), [])
      assert.notInclude(refusing.pagesAsked, at("/en/"))
      // With no include rules it is taken, and where it led is listed as found in the start URL, its source having no key.
      assert.deepStrictEqual(listed(taken), [[at("/"), "start", null], [at("/en/"), "redirect", at("/")]])
      assert.include(taking.pagesAsked, at("/en/"))
    }))

  it.effect(
    "reads no links where its start page's Fetch ended in its chain once robots.txt, let go of and read again, disallows it",
    () =>
      Effect.gen(function*() {
        const { fetcher, filesAsked } = readAgainDuringStart("Disallow: /en/", "/en/")
        const response = yield* mapWith(fetcher, { sources: "links" })
        assert.strictEqual(filesAsked.filter((asked) => asked === at("/robots.txt")).length, 2)
        assert.deepStrictEqual(listed(response), [[at("/"), "start", null]])
      }),
    { timeout: 30_000 }
  )

  it.effect(
    "judges its start page's Fetch that ended back at the start URL by that URL's robots.txt, let go of and read again",
    () =>
      Effect.gen(function*() {
        // Where its redirects led, /en/, is still allowed; the start URL, where its Fetch ended, no longer is.
        const { fetcher, filesAsked } = readAgainDuringStart("Disallow: /$", "/")
        const response = yield* mapWith(fetcher, { sources: "links" })
        assert.strictEqual(filesAsked.filter((asked) => asked === at("/robots.txt")).length, 2)
        assert.deepStrictEqual(listed(response), [])
      }),
    { timeout: 30_000 }
  )

  it.effect("goes on from its start URL, by the request's scope, when its start page's Fetch ends back there", () =>
    Effect.gen(function*() {
      const www = "https://www.example.com"
      const { fetcher, filesAsked } = standIn({
        // Its redirect leads to `www`, whose page goes back to the start URL by itself.
        [at("/")]: { first: { to: `${www}/en/` }, later: { links: [at("/bare"), `${www}/docs`] } },
        [`${www}/en/`]: { goes: at("/") },
        [at("/bare")]: { links: [] }
      })
      const response = yield* mapWith(fetcher, { scope: "host" })
      assert.deepStrictEqual(listed(response), [[at("/"), "start", null], [at("/bare"), "link", at("/")]])
      assert.include(filesAsked, at("/sitemap.xml"))
      assert.notInclude(filesAsked, `${www}/sitemap.xml`)
    }))

  it.effect("goes on from its start URL when a retry's answer there follows a failed attempt that was redirected", () =>
    Effect.gen(function*() {
      const www = "https://www.example.com"
      const { fetcher, filesAsked, pagesAsked } = standIn({
        // The first attempt is redirected to `www` and fails there; the retry's answer comes from the start URL.
        [at("/")]: { first: { to: `${www}/en/` }, later: { links: [at("/bare"), `${www}/docs`] } },
        [`${www}/en/`]: "attemptFails",
        [at("/bare")]: { links: [] }
      })
      const response = yield* mapWith(fetcher, { scope: "host" })
      assert.deepStrictEqual(pagesAsked.slice(0, 3), [at("/"), `${www}/en/`, at("/")])
      assert.deepStrictEqual(listed(response), [[at("/"), "start", null], [at("/bare"), "link", at("/")]])
      assert.include(filesAsked, at("/sitemap.xml"))
      assert.notInclude(filesAsked, `${www}/sitemap.xml`)
    }))

  it.effect("follows sitemap indexes two in a row, reads only sitemaps of its Site, and each once", () =>
    Effect.gen(function*() {
      const { fetcher, filesAsked } = standIn({
        [at("/robots.txt")]: robots(
          `Sitemap: https://other.example/sitemap.xml\nSitemap: ${at("/index.xml")}\nSitemap: ${at("/index.xml")}\n`
        ),
        [at("/index.xml")]: index(at("/inner.xml"), at("/one.xml"), at("/moved.xml"), at("/private/s.xml")),
        [at("/inner.xml")]: index(at("/two.xml"), at("/deepest.xml")),
        [at("/two.xml")]: index(at("/three.xml")),
        [at("/one.xml")]: urlset(entry(at("/1"))),
        [at("/deepest.xml")]: urlset(entry(at("/2"))),
        [at("/three.xml")]: urlset(entry(at("/3"))),
        [at("/moved.xml")]: { to: "https://other.example/moved.xml" },
        [at("/private/s.xml")]: urlset(entry(at("/private/p"))),
        "https://other.example/sitemap.xml": urlset(entry(at("/o"))),
        "https://other.example/moved.xml": urlset(entry(at("/o"))),
        [at("/sitemap.xml")]: index(at("/one.xml"))
      })
      const response = yield* mapWith(fetcher, { sources: "sitemaps", exclude: ["/private"] })
      assert.deepStrictEqual(response.data.urls.map(({ url }) => url), [at("/"), at("/1"), at("/2")])
      // /sitemap.xml and what it names first; then neither the other Site's sitemaps, nor a redirect to one, nor a
      // sitemap past two indexes in a row; and a sitemap the exclude rules do not keep from being read, though they
      // keep out the URLs it lists.
      assert.deepStrictEqual(filesAsked, [
        at("/robots.txt"),
        at("/sitemap.xml"),
        at("/one.xml"),
        at("/index.xml"),
        at("/inner.xml"),
        at("/moved.xml"),
        at("/private/s.xml"),
        at("/two.xml"),
        at("/deepest.xml")
      ])
    }))

  it.effect("reads no sitemap robots.txt disallows, unless the request ignores it", () =>
    Effect.gen(function*() {
      const site = {
        [at("/robots.txt")]: robots("User-agent: *\nDisallow: /sitemap\n"),
        [at("/sitemap.xml")]: urlset(entry(at("/s")))
      }
      const obeyed = standIn(site)
      yield* mapWith(obeyed.fetcher, { sources: "sitemaps" })
      assert.deepStrictEqual(obeyed.filesAsked, [at("/robots.txt")])
      const ignored = standIn(site)
      const response = yield* mapWith(ignored.fetcher, { sources: "sitemaps", ignoreRobotsTxt: true })
      assert.deepStrictEqual(response.data.urls.map(({ url }) => url), [at("/"), at("/s")])
    }))

  it.effect("fails while the start URL's robots.txt cannot be read, and loads nothing", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({ [at("/robots.txt")]: { status: 503, body: "" } })
      const error = yield* Effect.flip(mapWith(fetcher, {}))
      assert.instanceOf(error, RobotsTxts.RobotsTxtUnreachable)
      assert.deepStrictEqual(pagesAsked, [])
    }))

  it.effect("fails with its start page's error, and leaves any other page's failure to that page", () =>
    Effect.gen(function*() {
      const blocked = new Blocked({
        message: "The site refused the page",
        verdict: "captcha",
        status: 403,
        attempts: 1
      })
      const failing = { error: new NavigationFailed({ message: "No answer", reason: "ERR_CONNECTION_RESET" }) }
      const refused = yield* Effect.flip(mapWith(standIn({ [at("/")]: { error: blocked } }).fetcher, {}))
      assert.strictEqual(refused, blocked)
      const { fetcher } = standIn({ [at("/")]: { links: [at("/a"), at("/b")] }, [at("/a")]: failing })
      const response = yield* mapWith(fetcher, {})
      assert.deepStrictEqual(response.data.urls.map(({ url }) => url), [at("/"), at("/a"), at("/b")])
    }))

  it.effect("refuses a start URL whose host the Guard refuses with ForbiddenTarget, reading nothing, robots.txt ignored or not", () =>
    Effect.gen(function*() {
      for (const ignoreRobotsTxt of [false, true]) {
        const { fetcher, filesAsked, pagesAsked } = standIn({})
        const url = HttpUrl.make("http://10.0.0.1/private?token=secret")
        const error = yield* Effect.flip(mapWith(fetcher, { url, ignoreRobotsTxt }))
        assert.instanceOf(error, ForbiddenTarget)
        assert.notInclude(error.message, "secret")
        assert.deepStrictEqual([filesAsked, pagesAsked], [[], []])
      }
    }))

  it.effect("refuses a start URL past the discovery's length with InvalidRequest, which does not quote it", () =>
    Effect.gen(function*() {
      const path = `/${"x".repeat(Discovery.maxUrlLength)}`
      const { fetcher, filesAsked } = standIn({})
      const error = yield* Effect.flip(mapWith(fetcher, { url: HttpUrl.make(at(path)) }))
      assert.strictEqual(error._tag, "InvalidRequest")
      assert.notInclude(error.message, "xxx")
      assert.deepStrictEqual(filesAsked, [])
    }))

  it.live("answers when its time ends, with the URLs found by then, and says so", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({ [at("/")]: { links: [at("/a"), at("/b")] }, [at("/a")]: "hangs" })
      const started = performance.now()
      const response = yield* mapWith(fetcher, { timeoutMs: 1_000 })
      assert.isBelow(performance.now() - started, 3_000)
      assert.strictEqual(response.data.ended, "timeout")
      assert.deepStrictEqual(response.data.urls.map(({ url }) => url), [at("/"), at("/a"), at("/b")])
      assert.isBelow(response.meta.timingsMs.total, 3_000)
    }))

  it.effect("lists no more than its limit while several pages list their links at once", () =>
    Effect.gen(function*() {
      const pages = Array.from({ length: 4 }, (_, page) => at(`/page${page}`))
      const site: Record<string, Answer> = { [at("/")]: { links: pages } }
      for (const [page, url] of pages.entries()) {
        site[url] = { links: Array.from({ length: 300 }, (_, link) => at(`/page${page}/${link}`)) }
      }
      for (const limit of [86, 300, 1_000]) {
        const response = yield* mapWith(standIn(site).fetcher, { sources: "links", limit })
        assert.deepStrictEqual([response.data.urls.length, response.data.ended], [limit, "limit"], `${limit}`)
      }
    }))

  it.effect(
    "loads no page its origin's robots.txt disallows when read again, and lists it no longer",
    () =>
      Effect.gen(function*() {
        // Other origins of the Site whose files, of distinct rules, are large enough together that keeping them
        // lets go of the start URL's: each is estimated past 5 MiB, and three past `RobotsTxts.maxKeptBytes`.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: {
            first: robots("User-agent: *\nAllow: /\n"),
            later: robots("User-agent: *\nDisallow: /private\n")
          },
          [at("/")]: { links: [at("/private"), ...others.map((other) => `${other}/x`)] },
          [at("/private")]: { links: [at("/never")] }
        }
        for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
        const allowing = RobotsTxts.readingOf({ status: 200, body: encode(`User-agent: *\n${rules}\n`), whole: true })
        assert.isAbove(3 * RobotsTxts.keptBytesOf(others[0] ?? "", allowing), RobotsTxts.maxKeptBytes)
        const { fetcher, pagesAsked } = standIn(site)
        const response = yield* mapWith(fetcher, { sources: "links" })
        assert.notInclude(pagesAsked, at("/private"))
        assert.deepStrictEqual(response.data.urls.map(({ url }): string => url), [
          ...others.map((other) => `${other}/x`),
          at("/")
        ])
      }),
    { timeout: 30_000 }
  )

  it.effect(
    "reads no links of a page whose origin's robots.txt, read again while it was fetched, disallows it",
    () =>
      Effect.gen(function*() {
        // As above, three other origins whose files let go of the start URL's once kept. /sib links to them and then
        // to /q, whose judgment reads the start URL's file again, while /private, judged allowed before its Fetch,
        // waits for that read to be under way.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: {
            first: robots("User-agent: *\nAllow: /\n"),
            later: robots("User-agent: *\nDisallow: /private\n")
          },
          [at("/")]: { links: [at("/private"), at("/sib")] },
          [at("/private")]: { links: [at("/never")] },
          [at("/sib")]: { links: [...others.map((other) => `${other}/x`), at("/q")] }
        }
        for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
        const { fetcher, filesAsked } = standIn(site)
        const readAgain = yield* Deferred.make<void>()
        const gated: Mapper.MapFetcher = {
          fetch: <E = never>(request: FetchRequest, options?: PageRedirectOptions<E>) =>
            request.url === at("/private")
              ? Effect.andThen(Deferred.await(readAgain), fetcher.fetch(request, options))
              : fetcher.fetch(request, options),
          fetchFile: <E = never>(url: HttpUrl, options: FileOptions & RedirectOptions<E>) =>
            fetcher.fetchFile(url, options).pipe(Effect.ensuring(Effect.suspend(() =>
              filesAsked.filter((asked) => asked === at("/robots.txt")).length === 2
                ? Deferred.succeed(readAgain, undefined)
                : Effect.void
            )))
        }
        const response = yield* mapWith(gated, { sources: "links" })
        assert.deepStrictEqual(
          response.data.urls.map(({ url }): string =>
            url
          ),
          [
            ...others.map((other) => `${other}/x`),
            at("/"),
            at("/q"),
            at("/sib")
          ]
        )
      }),
    { timeout: 30_000 }
  )

  it.effect(
    "keeps a URL listed, and loads it not, while its origin's robots.txt, read again, cannot be read",
    () =>
      Effect.gen(function*() {
        // As above, three other origins whose files let go of the start URL's once kept; read again, it answers 503.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: { first: robots("User-agent: *\nAllow: /\n"), later: { status: 503, body: "" } },
          [at("/")]: { links: [at("/private"), ...others.map((other) => `${other}/x`)] },
          [at("/private")]: { links: [at("/never")] }
        }
        for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
        const { fetcher, pagesAsked } = standIn(site)
        const response = yield* mapWith(fetcher, { sources: "links" })
        assert.notInclude(pagesAsked, at("/private"))
        assert.deepStrictEqual(response.data.urls.map(({ url }): string => url), [
          ...others.map((other) => `${other}/x`),
          at("/"),
          at("/private")
        ])
      }),
    { timeout: 30_000 }
  )

  it.live(
    "ends its time in the middle of matching a robots.txt read again near its end, matches nothing past it, and gives no URL that file disallows, however many it lists",
    () =>
      Effect.gen(function*() {
        // As above, three other origins whose files let go of the start URL's once kept. Read again, as /again is
        // judged, its file allows the 4,000 long URLs listed by then and disallows /private, listed after them.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const many = Array.from({ length: 4_000 }, (_, url) => at(`/${url}/${"p".repeat(2_000)}`))
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: {
            first: robots("User-agent: *\nAllow: /\n"),
            later: robots("User-agent: *\nDisallow: /private\n")
          },
          [at("/sitemap.xml")]: urlset(
            ...many.map((url) => entry(url)),
            entry(at("/private")),
            ...others.map((other) => entry(`${other}/x`)),
            entry(at("/again"))
          )
        }
        for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
        const { fetcher } = standIn(site)
        // The Map's monotonic clock stands still until the start URL's file, read again, is kept, and from then on
        // moves 1 ms at each reading until it is past the Map's 2,000 ms (`readingClock`). Its first reading once
        // the stand-in has handed that file over is the robots.txt store's as it keeps the file, in the one step
        // that then asks the time before each listed URL it matches, so the time ends after the same URLs on every
        // machine, however long the machine took to get there; nothing sleeps between the hand-over and the
        // keeping. What this gives up: the case reads no time on the machine's clock, so it does not check that
        // this Map answers promptly in real time while it matches a file read near its end. It asserts what that
        // rests on instead: the time asked before each URL, and the rest unlisted without being matched once it is
        // over.
        const timeoutMs = 2_000
        const { clock, handOver, readings } = readingClock(yield* Clock.Clock, timeoutMs)
        let robotsTxtAsked = 0
        const holding: Mapper.MapFetcher = {
          fetch: fetcher.fetch,
          fetchFile: <E = never>(url: HttpUrl, options: FileOptions & RedirectOptions<E>) =>
            Effect.suspend(() =>
              url === at("/robots.txt") && ++robotsTxtAsked === 2
                ? Effect.tap(fetcher.fetchFile(url, options), () => Effect.sync(handOver))
                : fetcher.fetchFile(url, options)
            )
        }
        // The handler that unlists on a read builds a URL of a key only to match it, so a long URL built once the
        // time is over is one matched past it. This rests on that: a handler that matched on a key's text, building
        // no URL, would count none here, and the case would not see it match past the time.
        const longUrls = new Set(many)
        let builtPastTime = 0
        const Native = globalThis.URL
        class Counted extends Native {
          constructor(url: string | URL, base?: string | URL) {
            super(url, base)
            if (readings() === timeoutMs + 1 && longUrls.has(this.href)) builtPastTime++
          }
        }
        const response = yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            globalThis.URL = Counted
          }),
          () =>
            mapWith(holding, { sources: "sitemaps", limit: 10_000, timeoutMs }).pipe(
              Effect.provideService(Clock.Clock, clock)
            ),
          () =>
            Effect.sync(() => {
              globalThis.URL = Native
            })
        )
        assert.strictEqual(builtPastTime, 0)
        const urls = new Set(response.data.urls.map(({ url }): string => url))
        assert.strictEqual(response.data.ended, "timeout")
        assert.isFalse(urls.has(at("/private")))
        // The long URLs still listed are the first ones, matched before the time ended; the file allows every one of
        // them, so those after were unlisted without being matched.
        const matched = many.filter((url) => urls.has(url))
        assert.isAbove(matched.length, 0)
        assert.isBelow(matched.length, many.length)
        assert.deepStrictEqual(matched, many.slice(0, matched.length))
      }),
    { timeout: 120_000 }
  )

  it.live("stops reading a sitemap once its time is over, and answers then", () =>
    Effect.gen(function*() {
      // A sitemap whose reading takes seconds: millions of elements inside an entry, each a step of its own.
      const slowBody = () => encode(urlsetText(`<url><loc>${at("/a")}</loc>${"<x></x>".repeat(6_000_000)}</url>`))
      const { fetcher } = standIn({ [at("/sitemap.xml")]: { status: 200, slowBody, delayMs: 700 } })
      const started = performance.now()
      const response = yield* mapWith(fetcher, { sources: "sitemaps", timeoutMs: 1_000 })
      assert.strictEqual(response.data.ended, "timeout")
      assert.isBelow(performance.now() - started, 1_500)
    }), { timeout: 30_000 })

  it.effect("reads /sitemap.xml however many sitemaps of other Sites robots.txt names", () =>
    Effect.gen(function*() {
      const lines = Array.from({ length: 1_500 }, (_, other) => `Sitemap: https://other${other}.example/s.xml`)
      const { fetcher, filesAsked } = standIn({
        [at("/robots.txt")]: robots(`User-agent: *\n${lines.join("\n")}\n`),
        [at("/sitemap.xml")]: urlset(entry(at("/s")))
      })
      const response = yield* mapWith(fetcher, { sources: "sitemaps" })
      assert.deepStrictEqual(response.data.urls.map(({ url }): string => url), [at("/"), at("/s")])
      assert.deepStrictEqual(filesAsked, [at("/robots.txt"), at("/sitemap.xml")])
    }))

  it.effect("reads its pages live, and its sitemaps as requests in flight", () =>
    Effect.gen(function*() {
      const { fetchRequests, fetcher, fileOptions } = standIn({
        [at("/sitemap.xml")]: urlset(entry(at("/s"))),
        [at("/")]: { links: [at("/a")] }
      })
      yield* mapWith(fetcher, {})
      assert.deepStrictEqual(fetchRequests.map((request) => request.maxAgeMs), [0, 0, 0])
      // The robots.txt beside the Site's places, and the sitemap in one.
      assert.deepStrictEqual(fileOptions.map((options) => options.place), [undefined, "InFlight"])
    }))

  it.effect("reads its sitemaps when its start page fails, and fails with that page's error when they give none", () =>
    Effect.gen(function*() {
      const failing = { error: new NavigationFailed({ message: "No answer", reason: "ERR_CONNECTION_RESET" }) }
      const withSitemap = standIn({ [at("/")]: failing, [at("/sitemap.xml")]: urlset(entry(at("/s"))) })
      const response = yield* mapWith(withSitemap.fetcher, {})
      assert.deepStrictEqual(response.data.urls.map(({ url }): string => url), [at("/"), at("/s")])
      const without = yield* Effect.flip(mapWith(standIn({ [at("/")]: failing }).fetcher, {}))
      assert.strictEqual(without, failing.error)
    }))

  it.effect("reads a page's links where a redirect leads, though an earlier Fetch of that page failed", () =>
    Effect.gen(function*() {
      const failing = { error: new NavigationFailed({ message: "No answer", reason: "ERR_CONNECTION_RESET" }) }
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/target"), at("/via")] },
        [at("/target")]: { first: failing, later: { links: [at("/found")] } },
        [at("/via")]: { to: at("/target") }
      })
      const response = yield* mapWith(fetcher, { sources: "links" })
      assert.include(response.data.urls.map(({ url }): string => url), at("/found"))
    }))

  it.effect("names the URL that redirected as where a URL was found, after a page went elsewhere by itself", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({
        [at("/")]: { links: [at("/start")] },
        [at("/start")]: { goes: at("/middle") },
        [at("/middle")]: { to: at("/final") },
        [at("/final")]: { links: [] }
      })
      const response = yield* mapWith(fetcher, { sources: "links" })
      assert.deepInclude(listed(response), [at("/final"), "redirect", at("/middle")])
    }))

  it.effect("counts only what parses as a sitemap or an index, and reads one where two redirects lead once", () =>
    Effect.gen(function*() {
      const html = standIn({ [at("/sitemap.xml")]: { status: 200, body: "<!doctype html><title>Home</title>" } })
      assert.strictEqual((yield* mapWith(html.fetcher, { sources: "sitemaps" })).meta.sitemaps, 0)
      const { fetcher, filesAsked } = standIn({
        [at("/robots.txt")]: robots(`Sitemap: ${at("/old.xml")}\n`),
        [at("/old.xml")]: { to: at("/sitemap.xml") },
        [at("/sitemap.xml")]: urlset(entry(at("/s")))
      })
      const response = yield* mapWith(fetcher, { sources: "sitemaps" })
      assert.strictEqual(response.meta.sitemaps, 1)
      assert.deepStrictEqual(filesAsked, [at("/robots.txt"), at("/sitemap.xml"), at("/old.xml"), at("/sitemap.xml")])
    }))

  it.effect("counts the cost of a page's Fetch whose redirect it refused", () =>
    Effect.gen(function*() {
      const { fetcher, pagesAsked } = standIn({
        [at("/")]: { links: [at("/moved")] },
        [at("/moved")]: { to: "https://other.example/page" }
      })
      const response = yield* mapWith(fetcher, { sources: "links" })
      assert.deepStrictEqual(pagesAsked, [at("/"), at("/moved")])
      // The robots.txt, the start page, and the page whose redirect was refused, by the meta its refusal carries.
      assert.deepStrictEqual(response.meta.cost, { bytes: 1_500, browserMs: 15 })
    }))

  it.effect("counts the cost of a sitemap's read whose redirect it refused", () =>
    Effect.gen(function*() {
      const { fetcher } = standIn({ [at("/sitemap.xml")]: { to: "https://other.example/sitemap.xml" } })
      const response = yield* mapWith(fetcher, { sources: "sitemaps" })
      // The robots.txt and the sitemap's read.
      assert.deepStrictEqual(response.meta.cost, { bytes: 200, browserMs: 2 })
    }))

  it.effect(
    "unlists a URL its origin's robots.txt disallows once read again, in a Map of sitemaps alone",
    () =>
      Effect.gen(function*() {
        // As in the test above, three other origins whose files let go of the start URL's once kept.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: {
            first: robots("User-agent: *\nAllow: /\n"),
            later: robots(`User-agent: *\nDisallow: /private\nSitemap: ${at("/more.xml")}\n`)
          },
          [at("/sitemap.xml")]: urlset(entry(at("/private")), ...others.map((other) => entry(`${other}/x`))),
          [at("/more.xml")]: urlset(entry(at("/more")))
        }
        for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
        const response = yield* mapWith(standIn(site).fetcher, { sources: "sitemaps" })
        assert.deepStrictEqual(response.data.urls.map(({ url }): string => url), [
          ...others.map((other) => `${other}/x`),
          at("/"),
          at("/more")
        ])
      }),
    { timeout: 30_000 }
  )

  it.live("stops reading one long document type declaration once its time is over", () =>
    Effect.gen(function*() {
      // A sitemap whose one document type declaration, of 45 MiB, is read a byte at a time, and the entry after it.
      const body = encode(`<!DOCTYPE urlset [${"x".repeat(45 * 1024 * 1024)}]>${urlsetText(entry(at("/a")))}`)
      const { fetcher } = standIn({ [at("/sitemap.xml")]: { status: 200, slowBody: () => body, delayMs: 0 } })
      // The Map's monotonic clock stands still until the sitemap is handed over, and from then on moves 1 ms at
      // each reading until it is past the Map's time (`readingClock`): the parser asks the time once every 1,024
      // bytes of the declaration, so the time ends about 1 MiB into it on every machine, however long the machine
      // takes to read that far. Once it is over, the parser asks no more, so what it reads after is counted
      // where it reads: the buffer it makes over the body with `Buffer.from` is given to it behind a proxy that
      // counts each read of a byte by its index once the time is over (`parsing`). What this gives up: the case
      // does not check that the Map answers within its time in real time, which a busy machine's stalls between
      // two of the parser's steps move.
      const timeoutMs = 1_000
      const { clock, handOver, readPastTime, readings } = readingClock(yield* Clock.Clock, timeoutMs)
      let readsPastTime = 0
      const holding: Mapper.MapFetcher = {
        fetch: fetcher.fetch,
        fetchFile: <E = never>(url: HttpUrl, options: FileOptions & RedirectOptions<E>) =>
          Effect.tap(fetcher.fetchFile(url, options), () =>
            Effect.sync(() => {
              if (url === at("/sitemap.xml")) handOver()
            }))
      }
      const response = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          parsing.buffer = body.buffer
          parsing.read = () => {
            if (readings() === timeoutMs + 1) readsPastTime++
          }
        }),
        () => mapWith(holding, { sources: "sitemaps", timeoutMs }).pipe(Effect.provideService(Clock.Clock, clock)),
        () =>
          Effect.sync(() => {
            parsing.buffer = undefined
          })
      )
      assert.strictEqual(response.data.ended, "timeout")
      assert.notInclude(response.data.urls.map(({ url }): string => url), at("/a"))
      // The time ran out within the declaration, and was read past it only by the Map's own last steps, at most
      // 10 times (3 in the runs): a reading that kept asking through the rest of the declaration would ask about
      // 45,000 times.
      assert.strictEqual(readings(), timeoutMs + 1)
      assert.isAtMost(readPastTime(), 10)
      // And the parser read no byte of the declaration once told that the time was over, where one that read on
      // without asking would read the 44 MiB left.
      assert.strictEqual(readsPastTime, 0)
    }), { timeout: 60_000 })

  it.effect("takes no sitemap's entry past its depth as the sitemaps' finding, nor its date", () =>
    Effect.gen(function*() {
      const failing = new NavigationFailed({ message: "No answer", reason: "ERR_CONNECTION_RESET" })
      const sitemap = urlset(entry(at("/"), "2026-11-30"))
      const failed = standIn({ [at("/")]: { error: failing }, [at("/sitemap.xml")]: sitemap })
      assert.strictEqual(yield* Effect.flip(mapWith(failed.fetcher, { maxDepth: 0 })), failing)
      const loaded = standIn({ [at("/")]: { links: [] }, [at("/sitemap.xml")]: sitemap })
      const response = yield* mapWith(loaded.fetcher, { maxDepth: 0 })
      assert.deepStrictEqual(response.data.urls, [{ url: HttpUrl.make(at("/")), foundBy: "start" }])
    }))

  it.effect("recovers a failed start page by a sitemap that lists the start URL alone", () =>
    Effect.gen(function*() {
      const failing = { error: new NavigationFailed({ message: "No answer", reason: "ERR_CONNECTION_RESET" }) }
      const { fetcher } = standIn({ [at("/")]: failing, [at("/sitemap.xml")]: urlset(entry(at("/"))) })
      const response = yield* mapWith(fetcher, {})
      assert.deepStrictEqual(listed(response), [[at("/"), "start", null]])
    }))

  it.live(
    "says its limit ended it, though its time ran out while it stopped a page's Fetch",
    () =>
      Effect.gen(function*() {
        // A page whose Fetch, stopped, takes past the Map's time to finish stopping.
        const slowToStop = {
          fetch: <E = never>(request: FetchRequest, options?: PageRedirectOptions<E>) =>
            request.url === at("/slow")
              ? Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep("1500 millis")))
              : standIn({ [at("/")]: { links: [at("/slow"), at("/a")] }, [at("/a")]: { links: [at("/b"), at("/c")] } })
                .fetcher.fetch(request, options),
          fetchFile: standIn({}).fetcher.fetchFile
        }
        const response = yield* mapWith(slowToStop, { sources: "links", limit: 4, timeoutMs: 1_000 })
        assert.deepStrictEqual([response.data.urls.length, response.data.ended], [4, "limit"])
      }),
    { timeout: 30_000 }
  )

  it.live(
    "gives no URL a robots.txt read again after its limit disallows, and still says its limit ended it",
    () =>
      Effect.gen(function*() {
        // As above, three other origins whose files let go of the start URL's once kept. /p2 links to them and then
        // to /q, whose judgment reads the start URL's file again; that read is held until the limit is reached, by
        // the links of a.example.com's /hub, fetched once the read is asked for, and is let go as /slow's Fetch,
        // stopped then, finishes stopping, before the Map answers. Read again, the file disallows /private.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const [a = "", b = ""] = others
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: {
            first: robots("User-agent: *\nAllow: /\n"),
            later: robots("User-agent: *\nDisallow: /private\n")
          },
          [at("/")]: { links: [at("/private"), at("/slow"), at("/p2"), `${a}/hub`] },
          [at("/p2")]: { links: [...others.map((other) => `${other}/x`), at("/q")] },
          [`${a}/hub`]: { links: [`${a}/y`, `${b}/y`] }
        }
        for (const other of others) site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
        const { fetcher, filesAsked } = standIn(site)
        const askedAgain = yield* Deferred.make<void>()
        const letGo = yield* Deferred.make<void>()
        const held: Mapper.MapFetcher = {
          fetch: <E = never>(request: FetchRequest, options?: PageRedirectOptions<E>) =>
            request.url === at("/slow")
              ? Effect.never.pipe(
                Effect.onInterrupt(() => Effect.andThen(Deferred.succeed(letGo, undefined), Effect.sleep("500 millis")))
              )
              : request.url === `${a}/hub`
              ? Effect.andThen(Deferred.await(askedAgain), fetcher.fetch(request, options))
              : fetcher.fetch(request, options),
          fetchFile: <E = never>(url: HttpUrl, options: FileOptions & RedirectOptions<E>) =>
            url === at("/robots.txt") && filesAsked.filter((asked) => asked === url).length === 1
              ? Deferred.succeed(askedAgain, undefined).pipe(
                Effect.andThen(Deferred.await(letGo)),
                Effect.andThen(fetcher.fetchFile(url, options))
              )
              : fetcher.fetchFile(url, options)
        }
        // Ten listed once /hub's second link is: the start URL, its four links, /p2's first three, and /hub's two.
        const response = yield* mapWith(held, { sources: "links", limit: 10, timeoutMs: 10_000 })
        assert.strictEqual(response.data.ended, "limit")
        assert.notInclude(response.data.urls.map(({ url }): string => url), at("/private"))
      }),
    { timeout: 30_000 }
  )

  it.effect(
    "counts a URL it unlisted toward its limit, so that what it keeps stays within it",
    () =>
      Effect.gen(function*() {
        // As above, three other origins whose files let go of the start URL's, which, read again, unlists /p1 and /p2.
        const others = ["a", "b", "c"].map((name) => `https://${name}.example.com`)
        const rules = Array.from({ length: 36_000 }, (_, rule) => `Allow:/${rule}*`).join("\n")
        const site: Record<string, Answer> = {
          [at("/robots.txt")]: {
            first: robots("User-agent: *\nAllow: /\n"),
            later: robots("User-agent: *\nDisallow: /p\n")
          },
          [at("/")]: { links: [at("/p1"), at("/p2"), ...others.map((other) => `${other}/x`)] }
        }
        for (const other of others) {
          site[`${other}/robots.txt`] = robots(`User-agent: *\n${rules}\n`)
          site[`${other}/x`] = { links: [`${other}/y`] }
        }
        // Eight listed in all: the start URL, its five links, and two of the three pages they link to.
        const response = yield* mapWith(standIn(site).fetcher, { sources: "links", limit: 8 })
        assert.strictEqual(response.data.ended, "limit")
        assert.isAtMost(response.data.urls.length, 8)
      }),
    { timeout: 30_000 }
  )

  it.effect("reads no sitemap robots.txt names past the discovery's length as written", () =>
    Effect.gen(function*() {
      const long = `${at("/")}${"./".repeat(Discovery.maxUrlLength / 2)}maps.xml`
      const { fetcher, filesAsked } = standIn({ [at("/robots.txt")]: robots(`Sitemap: ${long}\n`) })
      yield* mapWith(fetcher, { sources: "sitemaps" })
      assert.notInclude(filesAsked, at("/maps.xml"))
    }))

  it.live(
    "reads /sitemap.xml before a robots.txt slow to come, which a request that ignores it waits for alone",
    () =>
      Effect.gen(function*() {
        const { fetcher } = standIn({ [at("/robots.txt")]: "hangs", [at("/sitemap.xml")]: urlset(entry(at("/s"))) })
        const response = yield* mapWith(fetcher, { sources: "sitemaps", ignoreRobotsTxt: true, timeoutMs: 1_000 })
        assert.deepStrictEqual(response.data.urls.map(({ url }): string => url), [at("/"), at("/s")])
        assert.strictEqual(response.data.ended, "timeout")
      }),
    { timeout: 30_000 }
  )

  it.effect("puts no URL's query, fragment or user info, and no rule, on a log line or span of its own", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const logger = Logger.make((options) => {
        lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
      })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      const { fetcher } = standIn({
        [at("/?secretquery=1")]: {
          links: [at("/a?secretlink=2#secretfragment"), "https://user:secretpass@example.com/"]
        },
        [at("/a?secretlink=2")]: { to: "https://other.example/?secretredirect=3" }
      })
      yield* mapWith(fetcher, {
        url: HttpUrl.make(at("/?secretquery=1#secretstart")),
        include: ["/secretrule", "/"]
      }).pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Tracer.Tracer, tracer)
      )
      assert.isAbove(lines.length, 0)
      const recorded = JSON.stringify([lines, spans.map((span) => [span.name, [...span.attributes]])])
      assert.notInclude(recorded, "secret")
    }))
})
