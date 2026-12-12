// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, BrowserContext, Connection, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Stream } from "effect"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { browserEventBound, launch } from "./Launch.ts"
import { hostedWindows } from "./Scheduling.ts"

const variant = process.env["XRIO_BROWSER_VARIANT"]
const checker = fileURLToPath(new URL("../../infra/ci-runner/check-browser-logs.sh", import.meta.url))

/**
 * Has a page's renderer act on one of Chromium's debug URLs, which only a
 * browser-initiated navigation reaches, and waits until the renderer is gone.
 * This deliberately mirrors the driver test because the tests project's
 * rootDir stops it from importing the driver test helper.
 */
const endRenderer = (connection: Connection.Connection, url: string) =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    const crashed = yield* page.listen("Inspector.targetCrashed")
    yield* page.send("Page.navigate", { url }, { timeout: browserEventBound }).pipe(Effect.ignore, Effect.forkScoped)
    yield* crashed.pipe(Stream.runHead, Effect.timeout(browserEventBound))
  }))

/**
 * Runs one browser through the parity launcher with a stderr directory of its
 * own, then returns that launcher's complete log and what the CI checker says.
 */
const stderrAfter = (url: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-log-" })

    const product = yield* Effect.scoped(Effect.gen(function*() {
      const connection = yield* launch([], undefined, {}, Browser.requestSettings, undefined, true, directory)
      yield* endRenderer(connection, url)
      return (yield* connection.send("Browser.getVersion", {})).product
    }))
    const files = (yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("parity-"))
    assert.lengthOf(files, 1, "the parity launcher writes one stderr file")
    const stderr = yield* fileSystem.readFileString(`${directory}/${files[0]}`)
    const run = spawnSync("bash", [checker, directory, "parity"], { encoding: "utf8" })
    return { output: `${run.stdout}${run.stderr}`, passed: run.status === 0, product, stderr }
  })

describe("The parity launcher's browser stderr", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("with a renderer that ends", (it) => {
    // On a hosted Windows runner the ended renderer's line did not reach the
    // browser's stderr file.
    it.effect.skipIf(variant === "asan" || hostedWindows)(
      "is kept in full, so the native-assertion check can read it",
      () =>
        Effect.gen(function*() {
          const { output, passed, product, stderr } = yield* stderrAfter("chrome://kill/")
          assert.match(product, /Chrome\//)
          assert.include(stderr, "Intentionally terminating current process")
          assert.isTrue(stderr.endsWith(`${Browser.stderrKeptInFull}\n`), stderr)
          // The ASan run keeps its build-specific exception in the driver test.
          // This strict launcher regression runs on release and DCHECK builds.
          assert.isTrue(passed, output)
        })
    )
  })
})
