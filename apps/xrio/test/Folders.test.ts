// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Option, Predicate, Result } from "effect"
import { readFileSync } from "node:fs"
import { parse, sep, win32 } from "node:path"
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

/** A case of the contract's table of the default state directory, `StateDirectory.cases.json`, as this test reads it. */
interface StateDirectoryCase {
  readonly name: string
  readonly platform: NodeJS.Platform
  readonly home: string
  readonly dataHome: string | null
  readonly localAppData: string | null
  readonly path?: string
  readonly refused?: { readonly _tag: string; readonly variable: string; readonly insteadOf: string | null }
}

/** The contract's table, which its own test holds to its shapes, read whole. */
const stateDirectoryCases = (): ReadonlyArray<StateDirectoryCase> =>
  JSON.parse(
    readFileSync(new URL("../../../packages/contract/test/StateDirectory.cases.json", import.meta.url), "utf8")
  ).cases

describe("defaultStateDirectory, by the contract's table", () => {
  it.effect("is made from each place's environment as the table says, or refused as it says, on each system", () =>
    Effect.gen(function*() {
      const cases = stateDirectoryCases()
      assert.isAbove(cases.length, 40)
      for (const each of cases) {
        const env: Record<string, string> = {}
        if (each.dataHome !== null) env.XDG_DATA_HOME = each.dataHome
        if (each.localAppData !== null) env.LOCALAPPDATA = each.localAppData
        const made = yield* Effect.result(readWith(defaultStateDirectory(each.platform, each.home), env))
        if (each.path !== undefined) {
          assert.deepStrictEqual(made, Result.succeed(each.path), each.name)
        } else if (made._tag === "Failure" && made.failure._tag !== "ConfigError") {
          const { _tag, variable, insteadOf } = made.failure
          assert.deepStrictEqual({ _tag, variable, insteadOf: Option.getOrNull(insteadOf) }, each.refused, each.name)
        } else {
          assert.fail(`${each.name}: ${JSON.stringify(made)}`)
        }
      }
    }))
})

describe("on Windows", () => {
  const home = "C:\\Users\\u"
  const local = "C:\\Users\\u\\AppData\\Local"

  it.effect("the state directory is xrio\\State, the builds xrio\\Browsers and the caches xrio\\Cache, all in LOCALAPPDATA", () =>
    Effect.gen(function*() {
      const env = { LOCALAPPDATA: "D:\\Local", XDG_DATA_HOME: "E:\\data", XDG_CACHE_HOME: "E:\\cache" }
      assert.strictEqual(yield* readWith(defaultStateDirectory("win32", home), env), "D:\\Local\\xrio\\State")
      assert.strictEqual(
        yield* readWith(defaultBrowserDirectory("win32", home), env),
        "D:\\Local\\xrio\\Browsers"
      )
      assert.strictEqual(
        yield* readWith(defaultLocationDatabase("win32", home), env),
        "D:\\Local\\xrio\\Cache\\dbip-city-lite.mmdb"
      )
    }))

  it.effect("they are in AppData\\Local in the home folder when LOCALAPPDATA is unset, empty or not fully qualified", () =>
    Effect.gen(function*() {
      for (
        const env of [{}, { LOCALAPPDATA: "" }, { LOCALAPPDATA: "Local" }, { LOCALAPPDATA: "D:Local" }, {
          LOCALAPPDATA: "\\Local"
        }]
      ) {
        const name = JSON.stringify(env)
        assert.strictEqual(yield* readWith(defaultStateDirectory("win32", home), env), `${local}\\xrio\\State`, name)
        assert.strictEqual(
          yield* readWith(defaultBrowserDirectory("win32", home), env),
          `${local}\\xrio\\Browsers`,
          name
        )
        assert.strictEqual(
          yield* readWith(defaultLocationDatabase("win32", home), env),
          `${local}\\xrio\\Cache\\dbip-city-lite.mmdb`,
          name
        )
      }
    }))

  it.effect("they are refused from a home folder that is not fully qualified, naming USERPROFILE", () =>
    Effect.gen(function*() {
      const reason =
        "USERPROFILE is not a fully qualified path, with a drive or a share, and LOCALAPPDATA is unset, empty or not fully qualified"
      for (const relative of ["", "Users\\u", "\\Users\\u", "C:Users\\u"]) {
        assert.strictEqual(yield* reasonOf(defaultStateDirectory("win32", relative), {}), reason, relative)
        assert.strictEqual(yield* reasonOf(defaultBrowserDirectory("win32", relative), {}), reason, relative)
        assert.strictEqual(yield* reasonOf(defaultLocationDatabase("win32", relative), {}), reason, relative)
      }
      assert.strictEqual(
        yield* reasonOf(defaultBrowserDirectory("win32", home), { LOCALAPPDATA: "D:\\\uFFFD" }),
        "LOCALAPPDATA holds U+FFFD: U+FFFD stands for bytes that could not be read as UTF-8, so it would name "
          + "another file or folder than the one meant"
      )
    }))

  it.effect("LOCALAPPDATA is read whatever the case of its name, as Windows reads it, and in its own case first", () =>
    Effect.gen(function*() {
      const env = { LocalAppData: "D:\\Local" }
      assert.strictEqual(yield* readWith(defaultStateDirectory("win32", home), env), "D:\\Local\\xrio\\State")
      assert.strictEqual(
        yield* readWith(defaultBrowserDirectory("win32", home), env),
        "D:\\Local\\xrio\\Browsers"
      )
      assert.strictEqual(
        yield* readWith(defaultStateDirectory("win32", home), { localappdata: "E:\\Other", LOCALAPPDATA: "D:\\Local" }),
        "D:\\Local\\xrio\\State"
      )
      // Elsewhere a name is read in its own case alone.
      assert.strictEqual(
        yield* readWith(defaultStateDirectory("linux", homes.linux), { xdg_data_home: "/srv/data" }),
        "/home/u/.local/share/xrio"
      )
    }))

  it.effect("the caches are outside the state directory, so that removing the Engine's state keeps them", () =>
    Effect.gen(function*() {
      // Windows reads a name whatever its case: the Engine's own cache, State\cache, is not xrio\Cache.
      const state = (yield* readWith(defaultStateDirectory("win32", home), {})).toLowerCase()
      const browsers = (yield* readWith(defaultBrowserDirectory("win32", home), {})).toLowerCase()
      assert.isFalse(browsers.startsWith(`${state}\\`))
    }))

  it.effect("the builds and the location database's folder are beside each other, neither within the other", () =>
    Effect.gen(function*() {
      // Each is opened private, and a private folder there holds nothing with an access list of its own.
      const browsers = (yield* readWith(defaultBrowserDirectory("win32", home), {})).toLowerCase()
      const database = (yield* readWith(defaultLocationDatabase("win32", home), {})).toLowerCase()
      const cache = win32.dirname(database)
      assert.strictEqual(win32.dirname(browsers), win32.dirname(cache))
      assert.notStrictEqual(browsers, cache)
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
    // Each part after the first by this system's separator, and a root and a folder ending in a separator written as
    // this system writes them, this process's own drive's root on Windows.
    assert.strictEqual(
      joinedAsWritten("/work/link/..", "xrio", "xrio.yaml"),
      ["/work/link/..", "xrio", "xrio.yaml"].join(sep)
    )
    const root = parse(process.cwd()).root
    assert.strictEqual(joinedAsWritten(root, "xrio.yaml"), `${root}xrio.yaml`)
    assert.strictEqual(joinedAsWritten(`${root}srv${sep}`, "xrio"), `${root}srv${sep}xrio`)
  })
})
