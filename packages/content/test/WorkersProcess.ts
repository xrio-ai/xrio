// SPDX-License-Identifier: AGPL-3.0-only
// A process that reads two pages in Content's worker processes, says so, and
// waits to be killed, for the tests of what ends its workers.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Console, Effect } from "effect"
import * as Content from "../src/Content.ts"

Effect.gen(function*() {
  const content = yield* Content.Content
  const render = content.render({ html: "<p>Hello.</p>", url: "https://example.com/" }, {
    formats: ["text"],
    fullPage: true,
    mode: "headless"
  })
  // Two side by side, so that both workers start.
  yield* Effect.all([render, render], { concurrency: "unbounded" })
  yield* Console.log("ready")
  return yield* Effect.never
}).pipe(Effect.provide(Content.layerWorkers({ size: 2, smallPage: 0 })), NodeRuntime.runMain)
