// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Content } from "@xrio/content"
import { CountryCode } from "@xrio/contract"
import { Effect, Layer, Logger, Schema } from "effect"
import * as Guard from "../src/Guard.ts"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import * as Relay from "../src/Relay.ts"
import * as SessionPool from "../src/SessionPool.ts"
import { maxMindDb, temporaryFile } from "./MaxMindDb.ts"

const countryCode = Schema.decodeSync(CountryCode)
const gateway = "http://user-country-{country}-session-{session}:secret@gateway.example:8000"

describe("routeFor", () => {
  it.effect("goes Direct without a Proxy Source, which cannot choose a country", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* SessionPool.routeFor(undefined, "a1", undefined), { _tag: "Direct" })
      const error = yield* Effect.flip(SessionPool.routeFor(undefined, "a1", countryCode("DE")))
      assert.strictEqual(error._tag, "CountryUnavailable")
    }))

  it.effect("fills in the Session and the country asked for, or else the default one", () =>
    Effect.gen(function*() {
      const source = { url: gateway, defaultCountry: countryCode("US") }
      assert.deepStrictEqual(yield* SessionPool.routeFor(source, "a1", countryCode("DE")), {
        _tag: "ProxySource",
        url: "http://user-country-DE-session-a1:secret@gateway.example:8000"
      })
      assert.deepStrictEqual(yield* SessionPool.routeFor(source, "b2", undefined), {
        _tag: "ProxySource",
        url: "http://user-country-US-session-b2:secret@gateway.example:8000"
      })
    }))

  it.effect("cannot choose a country with an address that has no {country}", () =>
    Effect.gen(function*() {
      const source = { url: "http://user-{session}-x-{session}:secret@gateway.example:8000" }
      assert.deepStrictEqual(yield* SessionPool.routeFor(source, "a1", undefined), {
        _tag: "ProxySource",
        url: "http://user-a1-x-a1:secret@gateway.example:8000"
      })
      const error = yield* Effect.flip(SessionPool.routeFor(source, "a1", countryCode("DE")))
      assert.strictEqual(error._tag, "CountryUnavailable")
    }))
})

/** The pool's other services: a Relay, a location database with nothing in it, and the content package. */
const services = Effect.map(
  temporaryFile(maxMindDb([])),
  (path) =>
    Layer.mergeAll(
      Relay.layer().pipe(Layer.provide(Guard.layer({ allow: [] }))),
      LocationDatabase.layer(path),
      Content.layer
    )
)

/** Builds a pool with a browser that does not exist, which only a wrong Proxy Source stops before it starts. */
const makePool = (proxySource: SessionPool.ProxySource) =>
  Effect.flatMap(services, (provided) =>
    SessionPool.make({
      browser: {
        executablePath: "/nonexistent/xrio-browser",
        headless: true,
        screen: { width: 1, height: 1 },
        environment: {}
      },
      proxySource
    }).pipe(Effect.provide(provided)))

layer(NodeServices.layer, { excludeTestServices: true })("SessionPool.make", (it) => {
  it.effect("refuses a Proxy Source it cannot use before starting the browser", () =>
    Effect.gen(function*() {
      const noCountry = yield* Effect.flip(makePool({ url: gateway }))
      assert.strictEqual(noCountry._tag, "InvalidProxySource")
      const malformed = yield* Effect.flip(makePool({ url: "gateway.example:8000" }))
      assert.strictEqual(malformed._tag, "InvalidProxySource")
      // A usable one gets as far as starting the browser.
      const usable = yield* Effect.flip(makePool({ url: gateway, defaultCountry: countryCode("US") }))
      assert.strictEqual(usable._tag, "BrowserLaunchError")
    }))

  it.effect("warns that Sessions may share an Exit IP when the address has no {session}", () =>
    Effect.gen(function*() {
      const logged: Array<string> = []
      const collector = Logger.make((options) => {
        logged.push(JSON.stringify(options.message))
      })
      yield* Effect.flip(makePool({ url: "http://user:secret@gateway.example:8000" })).pipe(
        Effect.provide(Logger.layer([collector]))
      )
      assert.isTrue(logged.some((line) => line.includes("has no {session}")), logged.join("\n"))
    }))
})
