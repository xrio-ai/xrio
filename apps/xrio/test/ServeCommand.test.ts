// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { usageError } from "../src/ExitCode.ts"
import { printableLine } from "../src/Output.ts"
import { keyFileProblem } from "../src/ServeCommand.ts"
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
        assert.strictEqual((yield* xrio(["serve", ...noBrowser, "--cdp-port", port])).code, usageError, port)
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

describe("xrio serve's refusals", () => {
  it("name the key file as given, which xrio escapes as it writes it", () => {
    assert.strictEqual(
      printableLine(keyFileProblem({ path: "/state/\u200Bengine.key", reason: "denied" })),
      "The key file /state/\\u200bengine.key cannot be used: denied"
    )
    assert.strictEqual(
      printableLine(keyFileProblem({ path: "/state/\\u200bengine.key", reason: "denied" })),
      "The key file /state/\\\\u200bengine.key cannot be used: denied"
    )
  })

  it.effect("name an address off loopback so that it shows apart from the text of its escapes, on one line", () =>
    Effect.gen(function*() {
      const character = yield* xrio(["serve", ...noBrowser, "--host", "local\u200Bhost"])
      const text = yield* xrio(["serve", ...noBrowser, "--host", "local\\u200bhost"])
      assert.strictEqual(character.code, usageError)
      assert.include(character.stderr, "--host local\\u200bhost is not")
      assert.include(text.stderr, "--host local\\\\u200bhost is not")
      const forged = yield* xrio([
        "serve",
        ...noBrowser,
        "--host",
        "0.0.0.0\nxrio: listening on http://127.0.0.1:4000/"
      ])
      assert.strictEqual(forged.stderr.trimEnd().split("\n").length, 1)
    }))
})
