// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Clock, Effect, Fiber, Schedule } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"
import { makeTestServer } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const launch = Browser.launch({
  executablePath: executablePath ?? "",
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

/** Waits, for up to ten seconds, until `condition` holds. */
const until = (condition: () => boolean) =>
  Effect.sync(condition).pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("10 seconds")
  )

layer(NodeServices.layer, { excludeTestServices: true })("Connection with a browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "fails at once a command waiting on a page that closes, and every later one on its channel",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const page = yield* Page.open(yield* BrowserContext.make(connection))
        yield* page.send("Page.navigate", { url: `${server.origin}/busy` })
        // Its main thread waits for an answer that never comes, so the
        // browser never answers this command either.
        yield* until(() => server.received.includes("/busy-started"))
        const waiting = yield* Effect.forkChild(Effect.flip(page.send("DOM.getDocument", { depth: 0 })))
        const closedAt = yield* Clock.currentTimeMillis
        yield* connection.send("Target.closeTarget", { targetId: page.targetId })
        const waited = yield* Fiber.join(waiting)
        const later = yield* Effect.flip(page.send("DOM.getDocument", { depth: 0 }))
        assert.deepStrictEqual([waited._tag, later._tag], ["CdpTargetGone", "CdpTargetGone"])
        // The browser answers neither: its page gone, the waiting command
        // would wait its 30 seconds, and the later one fails as sent to a
        // channel it no longer has.
        assert.isBelow((yield* Clock.currentTimeMillis) - closedAt, 5_000)
      })
  )
})
