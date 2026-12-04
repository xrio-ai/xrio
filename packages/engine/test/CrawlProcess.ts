// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser } from "@xrio-dev/driver"
import { Console, Effect, Layer, Schema, Stream } from "effect"
import { CrawlRequest, HttpUrl, JobId } from "xrio-contract"
import { Crawler } from "../src/Crawler.ts"
import * as Engine from "../src/Engine.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"
import { startProgram } from "./TestProcess.ts"

/**
 * How long a page's lease lasts in this Engine: short, so that the next
 * Engine takes up the page a killed one was fetching soon.
 */
const leaseMs = 2_000

/**
 * An Engine on the browser `XRIO_BROWSER_PATH` names, with the state
 * directory in its first argument and the IP echo endpoint in its second,
 * which fetches one page of a job at a time. With `submit` and a URL, it
 * submits a Crawl from it and prints `crawl <id>`; with `resume` and a
 * Crawl's id, it goes on with that Crawl. Either way, it prints
 * `ended <position> <status> <url>` as each page ends, and ends once the
 * Crawl has.
 */
const main = Effect.gen(function*() {
  const [, , , , command, argument] = process.argv
  const crawler = yield* Crawler
  const crawl = command === "submit"
    ? yield* crawler.submit(new CrawlRequest({ url: Schema.decodeUnknownSync(HttpUrl)(argument) }))
    : JobId.make(argument ?? "")
  yield* Console.log(`crawl ${crawl}`)
  yield* Stream.runForEach(
    crawler.events(crawl),
    (event) =>
      event.type === "crawlPageEnded"
        ? Console.log(`ended ${event.position} ${event.page.status} ${new URL(event.page.url).pathname}`)
        : Effect.void
  )
})

const engine = (stateDirectory: string, echoEndpoint: string) =>
  Layer.unwrap(Effect.gen(function*() {
    return Engine.layer({
      browser: {
        executablePath: process.env["XRIO_BROWSER_PATH"] ?? "",
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env)
      },
      locationDatabase: yield* temporaryFile(maxMindDb([])),
      stateDirectory,
      echoEndpoint,
      allow: ["127.0.0.1"],
      // No request in auto probes http, so that each loads in headless, as these tests read it.
      playbooks: { probeShare: 0 },
      // No interval between a Site's requests, so that the pages after the kill come soon.
      siteLimits: { maxInFlight: 1, intervalMs: 0, backoffMs: 0, maxBackoffMs: 0, maxRetryAfterMs: 0 },
      jobs: { concurrency: 1, leaseMs }
    })
  }))

/**
 * Starts that process with `args` after the state directory and the IP echo
 * endpoint, and gives the lines it prints, as it prints them, and its handle.
 */
export const start = (stateDirectory: string, echoEndpoint: string, args: ReadonlyArray<string>) =>
  startProgram(import.meta.url, [stateDirectory, echoEndpoint, ...args])

if (import.meta.main) {
  NodeRuntime.runMain(
    main.pipe(
      Effect.provide(engine(process.argv[2] ?? "", process.argv[3] ?? "").pipe(Layer.provide(NodeServices.layer)))
    )
  )
}
