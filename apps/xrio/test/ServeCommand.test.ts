// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { engineKeyForm, makeEngineKey } from "@xrio/contract"
import { Effect, FileSystem, Redacted } from "effect"
import { usageError } from "../src/ExitCode.ts"
import { printableLine } from "../src/Output.ts"
import { keyFileProblem } from "../src/ServeCommand.ts"
import { xrio } from "./Xrio.ts"

// A browser that does not exist, which these commands never reach.
const noBrowser = ["--browser", "/nonexistent/xrio-browser"]

describe("xrio serve, refusing what it can before anything starts", () => {
  it.effect("refuses an address off loopback with no server's key, naming where to give one, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
        for (const unset of [undefined, ""]) {
          const env = { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: unset }
          for (
            const ran of [
              yield* xrio(["serve", ...noBrowser, "--host", host], { env }),
              yield* xrio(["serve", ...noBrowser], { env: { ...env, XRIO_HOST: host } })
            ]
          ) {
            assert.strictEqual(ran.code, usageError, host)
            assert.strictEqual(ran.stdout, "")
            assert.include(ran.stderr, `--host ${host} is not an IP address of this machine's loopback interface`)
            assert.include(ran.stderr, "in the variable XRIO_API_KEY, never a flag")
          }
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a host that is no IP address, with a server's key or without one, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const key = Redacted.value(makeEngineKey())
      for (const host of ["localhost", "rebound.example", "0.0.0.0.example", "[::1]"]) {
        for (
          const env of [
            { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key },
            { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: undefined }
          ]
        ) {
          for (
            const ran of [
              yield* xrio(["serve", ...noBrowser, "--host", host], { env }),
              yield* xrio(["serve", ...noBrowser], { env: { ...env, XRIO_HOST: host } })
            ]
          ) {
            assert.strictEqual(ran.code, usageError, host)
            assert.strictEqual(ran.stdout, "")
            assert.include(ran.stderr, `--host ${host} is not an IP address: the Engine listens on an IP address`)
            assert.notInclude(ran.stderr, "XRIO_API_KEY")
            assert.notInclude(ran.stderr, key)
          }
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a server's key outside the key's form, writing none of it, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const outside = "SERVERKEYSECRET4471-not-in-the-form"
      for (const host of ["127.0.0.1", "0.0.0.0"]) {
        for (
          const ran of [
            yield* xrio(["serve", ...noBrowser, "--host", host], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: outside }
            }),
            yield* xrio(["serve", ...noBrowser], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: outside, XRIO_HOST: host }
            })
          ]
        ) {
          assert.strictEqual(ran.code, usageError, host)
          assert.include(
            ran.stderr,
            `XRIO_API_KEY cannot be used: it is not in the form of an Engine's key, ${engineKeyForm}`
          )
          assert.notInclude(`${ran.stdout}${ran.stderr}`, outside)
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses the key off on an address off loopback, or with a server's key, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const key = Redacted.value(makeEngineKey())
      for (const host of ["0.0.0.0", "192.168.1.10"]) {
        for (
          const ran of [
            yield* xrio(["serve", ...noBrowser, "--host", host, "--no-authentication"], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: undefined }
            }),
            yield* xrio(["serve", ...noBrowser, "--host", host], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_NO_AUTHENTICATION: "true", XRIO_API_KEY: key }
            }),
            yield* xrio(["serve", ...noBrowser, "--no-authentication"], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: undefined, XRIO_HOST: host }
            })
          ]
        ) {
          assert.strictEqual(ran.code, usageError, host)
          assert.include(ran.stderr, `--no-authentication cannot be used with --host ${host}`)
          assert.notInclude(`${ran.stdout}${ran.stderr}`, key)
        }
      }
      // On loopback, the default, given by the flag and by the variable.
      for (
        const both of [
          yield* xrio(["serve", ...noBrowser, "--no-authentication"], {
            env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key }
          }),
          yield* xrio(["serve", ...noBrowser, "--no-authentication", "--host", "127.0.0.1"], {
            env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key }
          }),
          yield* xrio(["serve", ...noBrowser, "--no-authentication"], {
            env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key, XRIO_HOST: "127.0.0.1" }
          })
        ]
      ) {
        assert.strictEqual(both.code, usageError)
        assert.include(both.stderr, "--no-authentication and XRIO_API_KEY cannot both be given")
        assert.notInclude(`${both.stdout}${both.stderr}`, key)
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
