// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { cachePartition, type EngineOptions } from "../src/Engine.ts"

const options = (changes: Partial<EngineOptions> = {}): EngineOptions => ({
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
const through = (url: string) => cachePartition(options({ proxySource: { url } }))

describe("cachePartition", () => {
  it("differs by browser, by route and by the private destinations allowed, in any order", () => {
    const base = cachePartition(options())
    assert.strictEqual(cachePartition(options({ allow: ["wiki.internal", "10.0.0.0/8"] })), base)
    assert.strictEqual(cachePartition(options({ maxAgeMs: 60_000, echoEndpoint: "https://echo.test/" })), base)
    // Variables that are the same for each run of a user, or differ between
    // shells and logins, without changing a page; and the display, which
    // `headless` and the driver's own X server decide.
    assert.strictEqual(
      cachePartition(options({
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
      cachePartition(options({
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
      assert.notStrictEqual(cachePartition(changed), base)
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
