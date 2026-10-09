// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, FileSystem, Stream } from "effect"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import type * as Connection from "../src/Connection.ts"
import * as Page from "../src/Page.ts"
import { type CheckResult, passesForBuild } from "./LogCheck.ts"

const executablePath = process.env["XRIO_BROWSER_PATH"]
// The build's variant, which CI's dcheck job and the ASan run name. Only the
// DCHECK build runs the intentional DCHECK: an ASan run counts every native
// assertion it did not expect.
const variant = process.env["XRIO_BROWSER_VARIANT"]
const dcheckBuild = variant === "dcheck"
const checker = fileURLToPath(new URL("../../../infra/ci-runner/check-browser-logs.sh", import.meta.url))

/**
 * Has a page's renderer act on one of Chromium's debug URLs, which only a
 * browser-initiated navigation reaches, and waits until the renderer is gone.
 */
const endRenderer = (connection: Connection.Connection, url: string) =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    const crashed = yield* page.listen("Inspector.targetCrashed")
    // The renderer ends before the navigation could answer.
    yield* page.send("Page.navigate", { url }, { timeout: "10 seconds" }).pipe(Effect.ignore, Effect.forkScoped)
    yield* crashed.pipe(Stream.runHead, Effect.timeout("10 seconds"))
  }))

/**
 * What a browser wrote to its stderr file while `act` ran, in a directory of
 * its own, read once the browser has closed and its processes' last lines
 * have arrived; and the browser's version, asked after `act`.
 */
const stderrAfter = (act: (connection: Connection.Connection) => Effect.Effect<unknown, unknown>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-browser-log-" })
    const product = yield* Effect.scoped(Effect.gen(function*() {
      const { connection } = yield* Browser.launch({
        executablePath: executablePath ?? "",
        headless: true,
        screen: { width: 1920, height: 1080 },
        webRtcPolicy: "default",
        environment: Browser.environmentFrom(process.env),
        stderrFile: `${directory}/driver-test.log`
      })
      yield* act(connection)
      return (yield* connection.send("Browser.getVersion", {})).product
    }))
    return { directory, product, stderr: yield* fileSystem.readFileString(`${directory}/driver-test.log`) }
  })

/** What `check-browser-logs.sh` says of `directory`, and whether it passes. */
const check = (directory: string): CheckResult => {
  const run = spawnSync("bash", [checker, directory, "driver"], { encoding: "utf8" })
  return { passed: run.status === 0, output: `${run.stdout}${run.stderr}` }
}

describe.skipIf(executablePath === undefined)("A browser's stderr file", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("with a renderer that ends", (it) => {
    it.effect("keeps the renderer's own log lines, which the check lets pass", () =>
      Effect.gen(function*() {
        const { directory, product, stderr } = yield* stderrAfter((connection) =>
          endRenderer(connection, "chrome://kill/")
        )
        assert.match(product, /Chrome\//)
        assert.include(stderr, "Intentionally terminating current process")
        const result = check(directory)
        // On an ASan build, the check can still fail, on the recorded shutdown baseline alone.
        assert.isTrue(passesForBuild(result, variant), result.output)
      }))

    it.effect.skipIf(!dcheckBuild)(
      "keeps its failed DCHECK, which fails the check though nothing else failed",
      () =>
        Effect.gen(function*() {
          const { directory, product, stderr } = yield* stderrAfter((connection) =>
            endRenderer(connection, "chrome://crash/dcheck")
          )
          // The browser still answers: a test that used it would pass.
          assert.match(product, /Chrome\//)
          assert.include(stderr, "Intentional DCHECK")
          const result = check(directory)
          assert.isFalse(result.passed, result.output)
          assert.include(result.output, "Intentional DCHECK")
        })
    )
  })
})
