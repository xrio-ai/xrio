// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { CrawlRequest, type FetchRequest, type FetchResponse } from "@xrio/contract"
import { Console, Effect, Layer, Schema } from "effect"
import * as Crawler from "../src/Crawler.ts"
import type { FetchedFile } from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import * as Storage from "../src/Storage.ts"
import * as WebhookOutbox from "../src/WebhookOutbox.ts"
import * as WebhookPost from "../src/WebhookPost.ts"
import * as WebhookSender from "../src/WebhookSender.ts"
import { startProgram } from "./TestProcess.ts"

/** The secret this program's Crawls' webhooks are signed with. */
export const secretText = `whsec_${Buffer.alloc(32, 11).toString("base64")}`

/** The stand-in site's pages: its start, `/`, links to `/a` and `/b`, which link nowhere. */
const linksOf: Readonly<Record<string, ReadonlyArray<string>>> = {
  "https://example.com/": ["https://example.com/a", "https://example.com/b"]
}

/** A Fetcher of the stand-in site, which loads each page at once, and finds no robots.txt. */
const fetcher: Crawler.CrawlFetcher = {
  fetchUnlessHeld: (request: FetchRequest) =>
    Effect.succeed<FetchResponse>({
      data: { url: request.url, markdown: "page", links: [...(linksOf[request.url] ?? [])] },
      meta: {
        requestId: "page",
        status: 200,
        verdict: "ok",
        mode: "headless",
        session: { id: "session", os: "windows" },
        cached: false,
        attempts: 1,
        timingsMs: { total: 1 },
        cost: { bytes: 1, browserMs: 1 }
      }
    }),
  fetchFile: (url) => Effect.succeed<FetchedFile>({ url, status: 404, body: new Uint8Array(0), whole: true })
}

/**
 * An Engine's job queue, Crawler and webhooks' sender on the state directory
 * in its first argument, whose outbox leases a delivery for a second and lets
 * a try take half of it, so that the next Engine takes up a delivery a killed
 * one held soon, and whose webhooks' list opens 127.0.0.1. With `submit` and
 * a webhook's URL, it submits a Crawl of the stand-in site with that webhook,
 * of every kind of event, signed with `secretText`, and prints `crawl <id>`;
 * with `resume`, it submits nothing. Either way, it then sends what the
 * outbox has, until it is stopped.
 */
const main = Effect.gen(function*() {
  const [, , , command, url] = process.argv
  if (command === "submit") {
    const crawler = yield* Crawler.Crawler
    const crawl = yield* crawler.submit(
      Schema.decodeUnknownSync(CrawlRequest)({
        url: "https://example.com/",
        webhook: { url, secret: secretText }
      })
    )
    yield* Console.log(`crawl ${crawl}`)
  }
  return yield* Effect.never
})

/** Starts that process with `args` after the state directory, and gives the lines it prints, as it prints them, and its handle. */
export const start = (directory: string, args: ReadonlyArray<string>) =>
  startProgram(import.meta.url, [directory, ...args])

if (import.meta.main) {
  const directory = process.argv[2] ?? ""
  const queue = Layer.unwrap(Effect.gen(function*() {
    const handler = Crawler.makeHandler(fetcher, yield* Guard.make({ allow: [] }), yield* RobotsTxts.make(fetcher), {
      maxSiteWaitMs: 0
    })
    return JobQueue.layer({
      handlers: [handler],
      concurrency: 1,
      jobTables: WebhookOutbox.jobTables,
      removalHold: WebhookOutbox.removalHold
    })
  }))
  NodeRuntime.runMain(
    main.pipe(
      Effect.provide(
        WebhookSender.sending.pipe(
          Layer.provideMerge(WebhookSender.layer),
          Layer.provideMerge(Crawler.layer),
          Layer.provideMerge(Layer.merge(
            WebhookOutbox.layer({ lease: "1 second", longestTry: "500 millis" }),
            WebhookPost.layer({ allow: ["127.0.0.1"] })
          )),
          Layer.provideMerge(queue),
          Layer.provide(Storage.layer(directory)),
          Layer.provide(NodeServices.layer)
        )
      ),
      Effect.scoped
    )
  )
}
