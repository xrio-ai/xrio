// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { longestHold } from "@xrio-dev/content/test/Holds"
import { Effect, Schema } from "effect"
import { type FetchData, FetchUrlsRequest } from "xrio-contract"
import { Fetcher } from "../src/Fetcher.ts"
import { ArticleSite, engineLayer } from "./ArticleSite.ts"
import { pageRendersOf } from "./Renders.ts"
import { timeScale } from "./TimeScale.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

/** Ten Fetches side by side, in one request, of the local site's article of about a megabyte. */
const fetchTenLongPages = Effect.gen(function*() {
  const fetcher = yield* Fetcher
  const site = yield* ArticleSite
  const urls = Array.from({ length: 10 }, (_, index) => site.url("127.0.0.1", `/long?copy=${index}`))
  const request = new FetchUrlsRequest({
    urls: Schema.decodeUnknownSync(FetchUrlsRequest.fields.urls)(urls),
    formats: ["markdown", "text", "html", "links", "metadata"],
    timeoutMs: 60_000 * timeScale
  })
  // Each render records whether it parsed its page itself.
  const { parsedAgain, value: { longest, value } } = yield* pageRendersOf(longestHold(fetcher.fetchUrls(request)))
  // What each page gave, without what differs from one Fetch to the next,
  // with the site's own address, which differs from one Engine's to the next,
  // as one.
  const origin = new URL(site.url("127.0.0.1", "/")).origin
  const results: Array<FetchData | string> = JSON.parse(
    JSON.stringify(value.data.pages.map((page) => page.status === "succeeded" ? page.data : page.error.type))
      .replaceAll(origin, "http://site.test")
  )
  return { longest, results, parsedAgain }
})

describe.skipIf(executablePath === undefined)("The Engine's Content workers", () => {
  it.live(
    "leave the Engine's thread free while ten Fetches of a large page are read side by side, each parsed once, with the same results",
    () =>
      Effect.gen(function*() {
        const onItsThread = yield* fetchTenLongPages.pipe(Effect.provide(engineLayer({ contentWorkers: 0 })))
        const inWorkers = yield* fetchTenLongPages.pipe(Effect.provide(engineLayer({ contentWorkers: 4 })))
        assert.deepStrictEqual(inWorkers.results, onItsThread.results)
        // Each page parsed once, for its Verdict and its Formats, either way.
        assert.deepStrictEqual(onItsThread.parsedAgain, Array.from({ length: 10 }, () => false))
        assert.deepStrictEqual(inWorkers.parsedAgain, Array.from({ length: 10 }, () => false))
        assert.strictEqual(inWorkers.results.length, 10)
        for (const result of inWorkers.results) {
          assert.include(typeof result === "string" ? result : result.markdown, "Reach 1799")
        }
        // Read on the Engine's thread, each page holds it for hundreds of
        // milliseconds; in workers, reading its document from the browser,
        // handing it over and taking its Formats back hold it far less.
        assert.isBelow(
          inWorkers.longest,
          onItsThread.longest / 2,
          `held ${inWorkers.longest} ms in workers, and ${onItsThread.longest} ms on the Engine's thread`
        )
      }),
    300_000
  )
})
