// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Relay } from "@xrio/engine"
import { ConfigProvider, Effect, Option, Schema } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { defaultStateDirectory, engineOptions, type Settings } from "../src/Settings.ts"

const settings = (nameResolver: Option.Option<Relay.NameResolverUrl>): Settings => ({
  browser: "/opt/xrio/chrome",
  locationDatabase: "/var/xrio/location.mmdb",
  echoEndpoint: Option.none(),
  nameResolver,
  allow: []
})

describe("engineOptions", () => {
  it("gives the Engine the name resolver the settings name, and none when they name none", () => {
    const resolver = Schema.decodeUnknownSync(Relay.NameResolverUrl)("https://resolver.test/dns-query")
    assert.strictEqual(engineOptions(settings(Option.some(resolver)), Option.none()).nameResolver, resolver)
    assert.notProperty(engineOptions(settings(Option.none()), Option.none()), "nameResolver")
  })
})

/** The default state directory on `platform`, in an environment of `env` alone. */
const stateDirectoryWith = (platform: NodeJS.Platform, env: Record<string, string>) =>
  Effect.gen(function*() {
    return yield* defaultStateDirectory(platform)
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))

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
