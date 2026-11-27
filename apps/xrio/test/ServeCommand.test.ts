// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { usageError } from "../src/ExitCode.ts"
import { xrio } from "./Xrio.ts"

// A browser that does not exist, which these commands never reach.
const noBrowser = ["--browser", "/nonexistent/xrio-browser"]

describe("xrio serve, refusing what it can before anything starts", () => {
  it.effect("refuses an address off loopback, naming server mode, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      for (const host of ["0.0.0.0", "::", "192.168.1.10", "localhost"]) {
        for (
          const ran of [
            yield* xrio(["serve", ...noBrowser, "--host", host], { env: { XRIO_STATE_DIRECTORY: stateDirectory } }),
            yield* xrio(["serve", ...noBrowser], { env: { XRIO_HOST: host, XRIO_STATE_DIRECTORY: stateDirectory } })
          ]
        ) {
          assert.strictEqual(ran.code, usageError, host)
          assert.strictEqual(ran.stdout, "")
          assert.include(ran.stderr, `--host ${host} is not an IP address of this machine's loopback interface`)
          assert.include(ran.stderr, "server mode")
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a port that is not one", () =>
    Effect.gen(function*() {
      for (const port of ["-1", "65536", "1.5"]) {
        assert.strictEqual((yield* xrio(["serve", ...noBrowser, "--port", port])).code, usageError, port)
      }
    }))

  it.effect("refuses to start with no browser named, saying where to name one, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const ran = yield* xrio(["serve"], {
        env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: stateDirectory }
      })
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "--browser, XRIO_BROWSER_PATH or browser in xrio.yaml")
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a setting that cannot be used, naming where it came from, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const ran = yield* xrio(["serve", ...noBrowser, "--site-max-in-flight", "0"], {
        env: { XRIO_STATE_DIRECTORY: stateDirectory }
      })
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "--site-max-in-flight")
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
