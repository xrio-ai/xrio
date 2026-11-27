// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { type Config, ConfigProvider, Effect } from "effect"
import { defaultLocationDatabase, defaultStateDirectory, joinedAsWritten, userConfigFiles } from "../src/Folders.ts"

/** What `config` reads in an environment of `env` alone. */
const readWith = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.gen(function*() {
    return yield* config
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))

/** A home folder of the tests' own, on Linux and on macOS. */
const homes = { linux: "/home/u", darwin: "/Users/u" } as const

/** The default state directory on `platform`, for its home in `homes`, in an environment of `env` alone. */
const stateDirectoryWith = (platform: keyof typeof homes, env: Record<string, string>) =>
  readWith(defaultStateDirectory(platform, homes[platform]), env)

/** The default location database on `platform`, for its home in `homes`, in an environment of `env` alone. */
const locationDatabaseWith = (platform: keyof typeof homes, env: Record<string, string>) =>
  readWith(defaultLocationDatabase(platform, homes[platform]), env)

describe("defaultStateDirectory", () => {
  it.effect("is xrio in XDG_DATA_HOME on Linux, or in ~/.local/share when that is unset, empty or relative", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "/srv/data" }), "/srv/data/xrio")
      const fallback = "/home/u/.local/share/xrio"
      assert.strictEqual(yield* stateDirectoryWith("linux", {}), fallback)
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "" }), fallback)
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "data" }), fallback)
    }))

  it.effect("is xrio in ~/Library/Application Support on macOS, whatever XDG_DATA_HOME says", () =>
    Effect.gen(function*() {
      const expected = "/Users/u/Library/Application Support/xrio"
      assert.strictEqual(yield* stateDirectoryWith("darwin", {}), expected)
      assert.strictEqual(yield* stateDirectoryWith("darwin", { XDG_DATA_HOME: "/srv/data" }), expected)
    }))

  it.effect("is joined as the Engine joins the files inside it, normalized, from XDG_DATA_HOME or HOME", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "/work/link/.." }), "/work/xrio")
      assert.strictEqual(
        yield* readWith(defaultStateDirectory("linux", "/work/link/.."), {}),
        "/work/.local/share/xrio"
      )
    }))
})

describe("defaultLocationDatabase", () => {
  it.effect("is under xrio in XDG_CACHE_HOME on Linux, or in ~/.cache when that is unset, empty or relative", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "/srv/cache" }),
        "/srv/cache/xrio/dbip-city-lite.mmdb"
      )
      const fallback = "/home/u/.cache/xrio/dbip-city-lite.mmdb"
      assert.strictEqual(yield* locationDatabaseWith("linux", {}), fallback)
      assert.strictEqual(yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "" }), fallback)
      assert.strictEqual(yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "cache" }), fallback)
    }))

  it.effect("is joined as written, one file read by its path, from XDG_CACHE_HOME or HOME", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* locationDatabaseWith("linux", { XDG_CACHE_HOME: "/work/link/.." }),
        "/work/link/../xrio/dbip-city-lite.mmdb"
      )
      assert.strictEqual(
        yield* readWith(defaultLocationDatabase("linux", "/work/link/.."), {}),
        "/work/link/../.cache/xrio/dbip-city-lite.mmdb"
      )
    }))

  it.effect("is under xrio in ~/Library/Caches on macOS, whatever XDG_CACHE_HOME says", () =>
    Effect.gen(function*() {
      const expected = "/Users/u/Library/Caches/xrio/dbip-city-lite.mmdb"
      assert.strictEqual(yield* locationDatabaseWith("darwin", {}), expected)
      assert.strictEqual(yield* locationDatabaseWith("darwin", { XDG_CACHE_HOME: "/srv/cache" }), expected)
    }))
})

describe("userConfigFiles", () => {
  it.effect("is joined as written, a .. after a link in XDG_CONFIG_HOME kept for the system to read", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* readWith(userConfigFiles("linux", "/home/u"), { XDG_CONFIG_HOME: "/work/link/.." }),
        [
          "/work/link/../xrio/xrio.yaml"
        ]
      )
    }))

  it.effect("is xrio/xrio.yaml in XDG_CONFIG_HOME, or in ~/.config when that is unset, empty or relative", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* readWith(userConfigFiles("linux", "/home/u"), { XDG_CONFIG_HOME: "/srv/settings" }),
        ["/srv/settings/xrio/xrio.yaml"]
      )
      for (const env of [{}, { XDG_CONFIG_HOME: "" }, { XDG_CONFIG_HOME: "settings" }]) {
        assert.deepStrictEqual(yield* readWith(userConfigFiles("linux", "/home/u"), env), [
          "/home/u/.config/xrio/xrio.yaml"
        ])
      }
    }))

  it.effect("is on macOS ~/.config/xrio/xrio.yaml, and then xrio/xrio.yaml in ~/Library/Preferences, whatever XDG says", () =>
    Effect.gen(function*() {
      // Neither is in the default state directory, ~/Library/Application Support/xrio.
      const expected = ["/Users/u/.config/xrio/xrio.yaml", "/Users/u/Library/Preferences/xrio/xrio.yaml"]
      assert.deepStrictEqual(yield* readWith(userConfigFiles("darwin", "/Users/u"), {}), expected)
      assert.deepStrictEqual(
        yield* readWith(userConfigFiles("darwin", "/Users/u"), { XDG_CONFIG_HOME: "/srv/settings" }),
        expected
      )
    }))
})

describe("joinedAsWritten", () => {
  it("joins as written, keeping a .. for the system to read after a link, and adds no second separator at the root", () => {
    assert.strictEqual(joinedAsWritten("/work/link/..", "xrio", "xrio.yaml"), "/work/link/../xrio/xrio.yaml")
    assert.strictEqual(joinedAsWritten("/", "xrio.yaml"), "/xrio.yaml")
    assert.strictEqual(joinedAsWritten("/srv/", "xrio"), "/srv/xrio")
  })

  it.effect("builds the user's own file from the root for an empty home folder, as a shell reads ~/", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* readWith(userConfigFiles("linux", ""), {}), ["/.config/xrio/xrio.yaml"])
    }))
})
