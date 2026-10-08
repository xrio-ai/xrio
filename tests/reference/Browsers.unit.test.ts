// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { checkRoute, type Reading, type Route } from "./Browsers.ts"
import type { From } from "./Fixture.ts"

/** A reading with one request and one TLS connection to the fixtures, from `from`, and `proxied` to the proxy. */
const reading = (from: ReadonlyArray<From>, proxied: Reading["proxied"] = []): Reading => ({
  report: {},
  requests: from.map((one) => ({ method: "GET", target: "site/", headers: [], from: one })),
  network: {
    hellos: from.map((one) => ({
      hello: { error: "unread" },
      from: one,
      evidence: { records: "", extensionOrder: [] }
    })),
    http2: [],
    abandoned: []
  },
  proxied,
  elsewhere: []
})

const tunnel = (from: From, credentials: boolean) => ({
  method: "CONNECT",
  target: "tls-site",
  headers: [],
  from,
  credentials
})

const passes = (run: Reading, xrio: boolean, route: Route) =>
  Effect.map(Effect.exit(checkRoute("run", run, xrio, route)), Exit.isSuccess)

describe("checkRoute", () => {
  it.effect("lets the fixtures hear from the Relay or the browser Direct, and from the upstream proxy alone through it", () =>
    Effect.gen(function*() {
      for (const from of ["browser", "harness", "proxy"] as const) {
        assert.strictEqual(yield* passes(reading([from]), true, "Direct"), from === "harness", from)
        assert.strictEqual(yield* passes(reading([from]), false, "Direct"), from === "browser", from)
        assert.strictEqual(
          yield* passes(reading([from], [tunnel("harness", true)]), true, "ProxySource"),
          from === "proxy",
          from
        )
        assert.strictEqual(
          yield* passes(reading([from], [tunnel("browser", false)]), false, "ProxySource"),
          from === "proxy",
          from
        )
      }
    }))

  it.effect("fails a run through the upstream proxy with one connection straight from this process beside the proxy's", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(
        checkRoute("run", reading(["proxy", "harness"], [tunnel("harness", true)]), true, "ProxySource")
      )
      assert.include(error.message, "a TLS connection from the harness")
    }))

  it.effect("lets the upstream proxy hear from the Relay with credentials, or the browser with none, only", () =>
    Effect.gen(function*() {
      assert.isFalse(yield* passes(reading(["proxy"], [tunnel("browser", true)]), true, "ProxySource"))
      assert.isFalse(yield* passes(reading(["proxy"], [tunnel("harness", false)]), true, "ProxySource"))
      assert.isFalse(yield* passes(reading(["proxy"], [tunnel("harness", false)]), false, "ProxySource"))
      assert.isFalse(yield* passes(reading(["browser"], [tunnel("browser", false)]), false, "Direct"))
    }))
})
