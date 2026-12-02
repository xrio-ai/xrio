// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, layer } from "@effect/vitest"
import { HttpUrl } from "@xrio/contract"
import { Effect, Schema } from "effect"
import * as Discovery from "../src/Discovery.ts"
import * as Fetcher from "../src/Fetcher.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import { executablePath, fetcherLayer } from "./Fetchers.ts"
import { makeTextSite, type Received, type TextAnswer } from "./Servers.ts"

// A discovery's judgments with robots.txt read through the Fetcher, against
// local sites, each of which is an origin of its own on the Site 127.0.0.1.

const url = Schema.decodeSync(HttpUrl)

/** How many of `received`'s requests asked for the robots.txt. */
const askedForRobotsTxt = (received: ReadonlyArray<Received>) =>
  received.filter(({ line }) => line.startsWith("GET /robots.txt ")).length

const disallowsPrivate: TextAnswer = { status: 200, body: "User-agent: *\nDisallow: /private\n" }

const echo = (origin: string) => Effect.succeed(`${origin}/trace`)

/** A discovery from `origin`'s root, as `options` ask, with robots.txt read through the Fetcher. */
const discoveryFrom = (origin: string, options: Discovery.Options) =>
  Effect.gen(function*() {
    const rules = yield* Discovery.rulesOf(url(`${origin}/`), options)
    return Discovery.make(rules, yield* RobotsTxts.make(yield* Fetcher.Fetcher))
  })

describe.skipIf(executablePath === undefined)("Discovery with a browser", () => {
  layer(fetcherLayer(echo), { excludeTestServices: true })("and Site limits that hold nothing", (it) => {
    it.effect("obeys the origin's robots.txt, and reads none for a URL the other rules refuse", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": disallowsPrivate })
        const other = yield* makeTextSite({ "/robots.txt": disallowsPrivate })
        const discovery = yield* discoveryFrom(site.origin, { scope: "host", exclude: ["/excluded"] })
        const judgments: Array<Discovery.Judgment> = []
        const tooLong = `${site.origin}/${"a".repeat(Discovery.maxUrlLength)}`
        for (const found of [`${other.origin}/page`, `${site.origin}/excluded`, tooLong]) {
          judgments.push(yield* discovery.judge(url(found), 1))
        }
        assert.deepStrictEqual(judgments, ["OutOfScope", "Excluded", "TooLong"])
        assert.strictEqual(askedForRobotsTxt(other.received), 0)
        assert.strictEqual(askedForRobotsTxt(site.received), 0)
        for (const path of ["/private/page", "/public"]) {
          judgments.push(yield* discovery.judge(url(`${site.origin}${path}`), 1))
        }
        assert.deepStrictEqual(judgments.slice(3), ["Disallowed", "Load"])
        assert.strictEqual(askedForRobotsTxt(site.received), 1)
      })))

    it.effect("holds the start URL to robots.txt alone, whatever the include and exclude rules say", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": disallowsPrivate })
        const other = yield* makeTextSite({ "/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /\n" } })
        const allowed = yield* discoveryFrom(site.origin, { include: ["/blog/"], exclude: ["/"] })
        assert.strictEqual(yield* allowed.judgeStart(), "Load")
        const disallowed = yield* discoveryFrom(other.origin, {})
        assert.strictEqual(yield* disallowed.judgeStart(), "Disallowed")
      })))

    it.effect("holds the start page's redirects to its Site and robots.txt alone, whatever the other rules say", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": disallowsPrivate })
        const other = yield* makeTextSite({ "/robots.txt": disallowsPrivate })
        const options: Discovery.Options = { scope: "host", include: ["/blog/"], exclude: ["/"], maxDepth: 0 }
        const discovery = yield* discoveryFrom(site.origin, options)
        // Another origin of the Site, which the other rules refuse; then another Site, `localhost`, on the same port.
        assert.strictEqual(yield* discovery.judge(url(`${other.origin}/en/`), 0), "OutOfScope")
        const judgments: Array<Discovery.StartRedirectJudgment> = []
        const otherSite = `http://localhost:${new URL(other.origin).port}`
        for (const target of [`${other.origin}/en/`, `${other.origin}/private/en/`, `${otherSite}/en/`]) {
          judgments.push(yield* discovery.judgeStartRedirect(url(target)))
        }
        assert.deepStrictEqual(judgments, ["Load", "Disallowed", "OutOfScope"])
        assert.strictEqual(askedForRobotsTxt(other.received), 1)
        assert.strictEqual(askedForRobotsTxt(site.received), 0)
      })))

    it.effect("loads what robots.txt disallows when the request overrides it, and reads no robots.txt", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /\n" } })
        const discovery = yield* discoveryFrom(site.origin, { ignoreRobotsTxt: true })
        assert.strictEqual(yield* discovery.judgeStart(), "Load")
        assert.strictEqual(yield* discovery.judge(url(`${site.origin}/private`), 1), "Load")
        assert.strictEqual(askedForRobotsTxt(site.received), 0)
      })))

    it.effect("fails while the origin's robots.txt is unreachable, so that its caller asks again later", () =>
      Effect.scoped(Effect.gen(function*() {
        const site = yield* makeTextSite({ "/robots.txt": { status: 503, body: "" } })
        const discovery = yield* discoveryFrom(site.origin, {})
        const error = yield* Effect.flip(discovery.judge(url(`${site.origin}/page`), 1))
        assert.instanceOf(error, RobotsTxts.RobotsTxtUnreachable)
        assert.strictEqual(error.origin, site.origin)
      })))
  })
})
