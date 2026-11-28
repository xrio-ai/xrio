// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Predicate } from "effect"
import {
  defaultBrowserDirectory,
  defaultLocationDatabase,
  defaultStateDirectory,
  joinedAsWritten,
  type UnusableFolder,
  userConfigFiles
} from "../src/Folders.ts"

/** What `folder` reads in an environment of `env` alone. */
const readWith = <A, E>(folder: Effect.Effect<A, E>, env: Record<string, string>) =>
  folder.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))

/** Why `folder` is refused, for a relative home folder or one that holds U+FFFD, in an environment of `env` alone. */
const reasonOf = <A, E>(folder: Effect.Effect<A, E | UnusableFolder>, env: Record<string, string>) =>
  Effect.map(
    Effect.flip(readWith(folder, env)),
    (error) =>
      Predicate.isTagged(error, "RelativeHome") || Predicate.isTagged(error, "UnreadableFolder")
        ? error.reason
        : "refused, but not for the folder it is made from"
  )

/** A home folder of the tests' own, on Linux and on macOS. */
const homes = { linux: "/home/u", darwin: "/Users/u" } as const

/** The default state directory on `platform`, for its home in `homes`, in an environment of `env` alone. */
const stateDirectoryWith = (platform: keyof typeof homes, env: Record<string, string>) =>
  readWith(defaultStateDirectory(platform, homes[platform]), env)

/** The default location database on `platform`, for its home in `homes`, in an environment of `env` alone. */
const locationDatabaseWith = (platform: keyof typeof homes, env: Record<string, string>) =>
  readWith(defaultLocationDatabase(platform, homes[platform]), env)

describe("defaultBrowserDirectory", () => {
  it.effect("is xrio/browsers in the folder for caches, beside the location database's default", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* readWith(defaultBrowserDirectory("linux", homes.linux), { XDG_CACHE_HOME: "/srv/cache" }),
        "/srv/cache/xrio/browsers"
      )
      assert.strictEqual(
        yield* readWith(defaultBrowserDirectory("linux", homes.linux), {}),
        "/home/u/.cache/xrio/browsers"
      )
      assert.strictEqual(
        yield* readWith(defaultBrowserDirectory("darwin", homes.darwin), { XDG_CACHE_HOME: "/srv/cache" }),
        "/Users/u/Library/Caches/xrio/browsers"
      )
    }))
})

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

  it.effect("is joined as written to XDG_DATA_HOME or HOME, a .. left for the Engine to read as the system does", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* stateDirectoryWith("linux", { XDG_DATA_HOME: "/work/link/.." }), "/work/link/../xrio")
      assert.strictEqual(
        yield* readWith(defaultStateDirectory("linux", "/work/link/.."), {}),
        "/work/link/../.local/share/xrio"
      )
    }))
})

describe("the defaults made from a relative home folder", () => {
  it.effect("are refused, naming HOME and the XDG variable that would be used instead on Linux", () =>
    Effect.gen(function*() {
      for (const home of ["", "relative-home"]) {
        assert.strictEqual(
          yield* reasonOf(defaultStateDirectory("linux", home), {}),
          "HOME is not an absolute path, and XDG_DATA_HOME is unset, empty or relative"
        )
        assert.strictEqual(
          yield* reasonOf(defaultLocationDatabase("linux", home), { XDG_CACHE_HOME: "cache" }),
          "HOME is not an absolute path, and XDG_CACHE_HOME is unset, empty or relative"
        )
        assert.strictEqual(yield* reasonOf(defaultStateDirectory("darwin", home), {}), "HOME is not an absolute path")
        assert.strictEqual(
          yield* readWith(defaultStateDirectory("linux", home), { XDG_DATA_HOME: "/srv" }),
          "/srv/xrio"
        )
      }
    }))
})

describe("the defaults and the user's own file made from a folder that holds U+FFFD", () => {
  const replacement = "\uFFFD"
  const meaning =
    "U+FFFD stands for bytes that could not be read as UTF-8, so it would name another file or folder than the one meant"

  it.effect("are refused, naming the variable, and the XDG variable that would be used instead on Linux", () =>
    Effect.gen(function*() {
      const home = `/home/${replacement}`
      assert.strictEqual(
        yield* reasonOf(defaultStateDirectory("linux", home), {}),
        `HOME holds U+FFFD, and XDG_DATA_HOME is unset, empty or relative: ${meaning}`
      )
      assert.strictEqual(
        yield* reasonOf(defaultLocationDatabase("linux", "/home/u"), { XDG_CACHE_HOME: `/srv/${replacement}` }),
        `XDG_CACHE_HOME holds U+FFFD: ${meaning}`
      )
      assert.strictEqual(yield* reasonOf(defaultStateDirectory("darwin", home), {}), `HOME holds U+FFFD: ${meaning}`)
      assert.strictEqual(
        yield* reasonOf(userConfigFiles("linux", "/home/u"), { XDG_CONFIG_HOME: `/srv/${replacement}/../c` }),
        `XDG_CONFIG_HOME holds U+FFFD: ${meaning}`
      )
      // An absolute XDG folder that holds none is used, whatever HOME holds.
      assert.strictEqual(yield* readWith(defaultStateDirectory("linux", home), { XDG_DATA_HOME: "/srv" }), "/srv/xrio")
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
  it.effect("refuses an empty or relative home folder, rather than reading the file from the working directory", () =>
    Effect.gen(function*() {
      for (const home of ["", "relative-home"]) {
        assert.strictEqual(
          yield* reasonOf(userConfigFiles("linux", home), {}),
          "HOME is not an absolute path, and XDG_CONFIG_HOME is unset, empty or relative"
        )
        assert.strictEqual(
          yield* reasonOf(userConfigFiles("darwin", home), { XDG_CONFIG_HOME: "/srv/settings" }),
          "HOME is not an absolute path"
        )
        // An absolute XDG_CONFIG_HOME is used on Linux, and needs no home folder.
        assert.deepStrictEqual(yield* readWith(userConfigFiles("linux", home), { XDG_CONFIG_HOME: "/srv/settings" }), [
          "/srv/settings/xrio/xrio.yaml"
        ])
      }
    }))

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
})
