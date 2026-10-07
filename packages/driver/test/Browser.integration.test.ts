// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Duration, Effect, Exit, Schedule, Scope } from "effect"
import * as Browser from "../src/Browser.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const options = (path: string): Browser.LaunchOptions => ({
  executablePath: path,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

layer(NodeServices.layer, { excludeTestServices: true })("Browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "starts, answers, and closes itself with its scope",
    () =>
      Effect.gen(function*() {
        const scope = yield* Scope.make()
        const browser = yield* Browser.launch(options(executablePath ?? "")).pipe(Scope.provide(scope))
        assert.match(browser.version.product, /^Chrome\/\d+\./)
        assert.strictEqual(browser.version.protocolVersion, "1.3")

        // A browser that ignored Browser.close would be waited for 5 seconds
        // and then killed, so a quick close shows that it closed itself.
        const [closing] = yield* Effect.timed(Scope.close(scope, Exit.void))
        assert.isBelow(Duration.toMillis(closing), 4_000)
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "receives the request settings in its command line",
    () =>
      Effect.gen(function*() {
        const { connection } = yield* Browser.launch(options(executablePath ?? ""))
        // The driver's pages load only http and https, so this opens the
        // browser's own version page directly and waits for its command line.
        const { targetId } = yield* connection.send("Target.createTarget", { url: "chrome://version" })
        const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
        const readCommandLine = connection.attached(sessionId).send("Runtime.evaluate", {
          expression: "document.getElementById('command_line')?.textContent ?? null",
          returnByValue: true
        }).pipe(
          Effect.flatMap(({ result }) =>
            typeof result.value === "string" ? Effect.succeed(result.value) : Effect.fail("not loaded yet")
          ),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 })
        )
        const commandLine = (yield* readCommandLine).split(" ")
        for (const expected of Browser.requestSwitches(Browser.requestSettings)) {
          assert.strictEqual(commandLine.filter((value) => value === expected).length, 1, expected)
        }
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "presents the configured screen and the browser's own automation state",
    () =>
      Effect.gen(function*() {
        const { connection, version } = yield* Browser.launch(options(executablePath ?? ""))
        const { targetId } = yield* connection.send("Target.createTarget", { url: "about:blank" })
        const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
        const { result } = yield* connection.attached(sessionId).send("Runtime.evaluate", {
          expression: "JSON.stringify([screen.width, screen.height, navigator.webdriver])",
          returnByValue: true
        })
        // Official headless Chrome reports automation under pipe control;
        // Xrio Browser's patches remove the token and that automation state.
        const webdriver = version.userAgent.includes("HeadlessChrome")
        assert.strictEqual(result.value, JSON.stringify([1920, 1080, webdriver]))
      })
  )
})
