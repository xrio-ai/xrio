// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Relay } from "@xrio/engine"
import { type Config, ConfigProvider, Effect, Option, Schema } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { defaultLocationDatabase, defaultStateDirectory, engineOptions, type Settings } from "../src/Settings.ts"

const settings = (nameResolver: Option.Option<Relay.NameResolverUrl>): Settings => ({
  browser: "/opt/xrio/chrome",
  locationDatabase: "/var/xrio/location.mmdb",
  stateDirectory: "/var/xrio/state",
  maxAge: 0,
  contentWorkers: Option.none(),
  maxBodyMiB: Option.none(),
  echoEndpoint: Option.none(),
  nameResolver,
  allow: [],
  pricePerGigabyte: Option.none(),
  pricePerBrowserHour: Option.none(),
  otlpEndpoint: Option.none()
})

describe("engineOptions", () => {
  it("gives the Engine the name resolver the settings name, and none when they name none", () => {
    const resolver = Schema.decodeUnknownSync(Relay.NameResolverUrl)("https://resolver.test/dns-query")
    assert.strictEqual(engineOptions(settings(Option.some(resolver)), Option.none()).nameResolver, resolver)
    assert.notProperty(engineOptions(settings(Option.none()), Option.none()), "nameResolver")
  })

  it("gives the Engine the state directory and the maximum age in milliseconds, and fetches no page of a job", () => {
    const options = engineOptions({ ...settings(Option.none()), maxAge: 90 }, Option.none())
    assert.strictEqual(options.stateDirectory, "/var/xrio/state")
    assert.strictEqual(options.maxAgeMs, 90_000)
    assert.strictEqual(options.jobs?.concurrency, 0)
  })

  it("gives the Engine the number of Content workers the settings name, and leaves it to its default otherwise", () => {
    assert.strictEqual(
      engineOptions({ ...settings(Option.none()), contentWorkers: Option.some(0) }, Option.none()).contentWorkers,
      0
    )
    assert.notProperty(engineOptions(settings(Option.none()), Option.none()), "contentWorkers")
  })

  it("gives the Engine the longest body the settings name, and leaves it to its default otherwise", () => {
    assert.strictEqual(
      engineOptions({ ...settings(Option.none()), maxBodyMiB: Option.some(8) }, Option.none()).maxBodyMiB,
      8
    )
    assert.notProperty(engineOptions(settings(Option.none()), Option.none()), "maxBodyMiB")
  })

  it("gives the Engine each rate the settings set, and none they leave out", () => {
    const both = {
      ...settings(Option.none()),
      pricePerGigabyte: Option.some(4.5),
      pricePerBrowserHour: Option.some(0.02)
    }
    assert.deepStrictEqual(engineOptions(both, Option.none()).rates, { perGigabyte: 4.5, perBrowserHour: 0.02 })
    const one = { ...settings(Option.none()), pricePerBrowserHour: Option.some(0) }
    assert.deepStrictEqual(engineOptions(one, Option.none()).rates, { perBrowserHour: 0 })
    assert.deepStrictEqual(engineOptions(settings(Option.none()), Option.none()).rates, {})
  })
})

/** What `config` reads in an environment of `env` alone. */
const readWith = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.gen(function*() {
    return yield* config
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))

/** The default state directory on `platform`, in an environment of `env` alone. */
const stateDirectoryWith = (platform: NodeJS.Platform, env: Record<string, string>) =>
  readWith(defaultStateDirectory(platform), env)

/** The default location database on `platform`, in an environment of `env` alone. */
const locationDatabaseWith = (platform: NodeJS.Platform, env: Record<string, string>) =>
  readWith(defaultLocationDatabase(platform), env)

describe("defaultStateDirectory", () => {
  it.effect("is xrio in XDG_DATA_HOME on Linux, or in ~/.local/share when that is unset, empty or relative", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "/srv/data" }), "/srv/data/xrio")
      const fallback = join(homedir(), ".local", "share", "xrio")
      assert.strictEqual(yield* stateDirectoryWith("linux", {}), fallback)
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "" }), fallback)
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "data" }), fallback)
    }))

  it.effect("is xrio in ~/Library/Application Support on macOS, whatever XDG_DATA_HOME says", () =>
    Effect.gen(function*() {
      const expected = join(homedir(), "Library", "Application Support", "xrio")
      assert.strictEqual(yield* stateDirectoryWith("darwin", {}), expected)
      assert.strictEqual(yield* stateDirectoryWith("darwin", { XDG_DATA_HOME: "/srv/data" }), expected)
    }))
})

describe("defaultLocationDatabase", () => {
  it.effect("is under xrio in XDG_CACHE_HOME on Linux, or in ~/.cache when that is unset, empty or relative", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "/srv/cache" }),
        "/srv/cache/xrio/dbip-city-lite.mmdb"
      )
      const fallback = join(homedir(), ".cache", "xrio", "dbip-city-lite.mmdb")
      assert.strictEqual(yield* locationDatabaseWith("linux", {}), fallback)
      assert.strictEqual(yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "" }), fallback)
      assert.strictEqual(yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "cache" }), fallback)
    }))

  it.effect("is under xrio in ~/Library/Caches on macOS, whatever XDG_CACHE_HOME says", () =>
    Effect.gen(function*() {
      const expected = join(homedir(), "Library", "Caches", "xrio", "dbip-city-lite.mmdb")
      assert.strictEqual(yield* locationDatabaseWith("darwin", {}), expected)
      assert.strictEqual(yield* locationDatabaseWith("darwin", { XDG_CACHE_HOME: "/srv/cache" }), expected)
    }))
})
