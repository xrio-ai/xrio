// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio/driver"
import { Effect, FileSystem } from "effect"
import * as Engine from "../src/Engine.ts"

/**
 * Starts the Engine with `jobs` and gives why it could not: its job settings,
 * which it reads first, or else its state directory, which is a file, and
 * which it opens before the browser starts.
 */
const startWith = (jobs: Engine.JobSettingsInput) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
    yield* fileSystem.writeFileString(stateDirectory, "")
    return yield* Effect.flip(Effect.provide(
      Effect.void,
      Engine.layer({
        browser: {
          executablePath: "/nonexistent/browser",
          headless: true,
          screen: { width: 1, height: 1 },
          environment: Browser.environmentFrom(process.env)
        },
        locationDatabase: "/nonexistent/location.mmdb",
        stateDirectory,
        allow: [],
        jobs
      })
    ))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("Engine.layer", () => {
  it.effect("refuses job settings it cannot use before it starts anything", () =>
    Effect.gen(function*() {
      for (
        const jobs of [
          { concurrency: -1 },
          { concurrency: 2.5 },
          { concurrency: Infinity },
          { concurrency: 1_001 },
          { concurrency: 2 ** 32 },
          { leaseMs: 0 },
          { leaseMs: 86_400_001 },
          { keepEndedForMs: Infinity },
          { keepEndedForMs: Number.NaN },
          { keepEndedForMs: 100 * 365 * 24 * 60 * 60 * 1_000 + 1 },
          { keepEndedForMs: Number.MAX_SAFE_INTEGER }
        ]
      ) {
        const error = yield* startWith(jobs)
        assert.strictEqual(error._tag, "InvalidJobSettings", JSON.stringify(jobs))
      }
    }))

  it.effect("takes job settings at each end of their ranges", () =>
    Effect.gen(function*() {
      for (
        const jobs of [
          { concurrency: 0 },
          { concurrency: 1_000 },
          { leaseMs: 1_000 },
          { leaseMs: 86_400_000 },
          { keepEndedForMs: 0 },
          { keepEndedForMs: 100 * 365 * 24 * 60 * 60 * 1_000 }
        ]
      ) {
        // Past the settings, the state directory, a file, stops it.
        const error = yield* startWith(jobs)
        assert.strictEqual(error._tag, "StorageUnavailable", JSON.stringify(jobs))
      }
    }))
})

const options = (changes: Partial<Engine.EngineOptions> = {}): Engine.EngineOptions => ({
  browser: {
    executablePath: "/opt/xrio/chrome",
    headless: true,
    screen: { width: 1920, height: 1080 },
    environment: {}
  },
  locationDatabase: "/var/xrio/location.mmdb",
  stateDirectory: "/var/xrio/state",
  allow: ["10.0.0.0/8", "wiki.internal"],
  ...changes
})

/** The partition of an Engine whose Sessions leave through the Proxy Source `url`. */
const through = (url: string) => Engine.cachePartition(options({ proxySource: { url } }))

describe("cachePartition", () => {
  it("differs by browser, by route and by the private destinations allowed, in any order", () => {
    const base = Engine.cachePartition(options())
    assert.strictEqual(Engine.cachePartition(options({ allow: ["wiki.internal", "10.0.0.0/8"] })), base)
    assert.strictEqual(Engine.cachePartition(options({ maxAgeMs: 60_000, echoEndpoint: "https://echo.test/" })), base)
    // Variables that are the same for each run of a user, or differ between
    // shells and logins, without changing a page; and the display, which
    // `headless` and the driver's own X server decide.
    assert.strictEqual(
      Engine.cachePartition(options({
        browser: {
          ...options().browser,
          environment: {
            PATH: "/usr/bin",
            HOME: "/home/a",
            XDG_SESSION_ID: "7",
            TMPDIR: "/tmp/a",
            DISPLAY: "localhost:10.0",
            WAYLAND_DISPLAY: "wayland-1"
          }
        }
      })),
      base
    )
    assert.strictEqual(
      Engine.cachePartition(options({
        browser: { ...options().browser, startTimeout: "30 seconds", stderrFile: "/tmp/stderr" }
      })),
      base
    )
    for (
      const changed of [
        options({ allow: ["10.0.0.0/8"] }),
        options({ allow: [] }),
        options({ browser: { ...options().browser, executablePath: "/opt/google/chrome" } }),
        options({ browser: { ...options().browser, headless: false } }),
        options({ browser: { ...options().browser, screen: { width: 1280, height: 720 } } }),
        options({ browser: { ...options().browser, environment: { TZ: "Europe/Berlin" } } }),
        options({ browser: { ...options().browser, environment: { LC_ALL: "de_DE.UTF-8" } } }),
        options({ browser: { ...options().browser, environment: { FONTCONFIG_FILE: "/etc/fonts/other.conf" } } }),
        options({ locationDatabase: "/var/xrio/other.mmdb" }),
        options({ proxySource: { url: "http://user-session-a:secret@proxy.test:8000" } })
      ]
    ) {
      assert.notStrictEqual(Engine.cachePartition(changed), base)
    }
  })

  it("keeps a Proxy Source's password out, and tells sources apart by everything else", () => {
    const partition = through("http://user-session-a:secret@proxy.test:8000")
    assert.notInclude(partition, "secret")
    assert.strictEqual(through("http://user-session-a:other@proxy.test:8000"), partition)
    for (
      const other of [
        "socks5://user-session-a:secret@proxy.test:8000",
        "http://user-country-us-session-a:secret@proxy.test:8000",
        "http://user-session-a:secret@proxy.test:8001"
      ]
    ) {
      assert.notStrictEqual(through(other), partition, other)
    }
  })
})
