// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { BatchRequest, HttpUrl, JobId } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import { Console, Effect, Layer, Schema, Stream } from "effect"
import { Batcher } from "../src/Batcher.ts"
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
 * which fetches one page of a job at a time. With `submit` and URLs, it
 * submits a Batch of them and prints `batch <id>`; with `resume` and a
 * Batch's id, it goes on with that Batch. Either way, it prints
 * `ended <position> <status>` as each page ends, and ends once the Batch has.
 */
const main = Effect.gen(function*() {
  const [, , , , command, ...rest] = process.argv
  const batcher = yield* Batcher
  const batch = command === "submit"
    ? yield* batcher.submit(new BatchRequest({ urls: Schema.decodeUnknownSync(Schema.NonEmptyArray(HttpUrl))(rest) }))
    : JobId.make(rest[0] ?? "")
  yield* Console.log(`batch ${batch}`)
  yield* Stream.runForEach(
    batcher.events(batch),
    (event) => event.type === "pageEnded" ? Console.log(`ended ${event.position} ${event.page.status}`) : Effect.void
  )
})

const engine = (stateDirectory: string, echoEndpoint: string) =>
  Layer.unwrap(Effect.gen(function*() {
    return Engine.layer({
      browser: {
        executablePath: process.env["XRIO_BROWSER_PATH"] ?? "",
        headless: true,
        screen: { width: 1920, height: 1080 },
        environment: Browser.environmentFrom(process.env)
      },
      locationDatabase: yield* temporaryFile(maxMindDb([])),
      stateDirectory,
      echoEndpoint,
      allow: ["127.0.0.1"],
      // No request in auto probes http, so that each loads in headless, as these tests read it.
      playbooks: { probeShare: 0 },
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
