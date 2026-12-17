// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"
import { compileCacheFolder, enable } from "../src/CompileCache.ts"

/** A home folder that fails the test should it be asked. */
const notAsked = (): string => assert.fail("the home folder was asked")

describe("compileCacheFolder", () => {
  it("is xrio's in the user's folder for caches on macOS and Linux, from fully qualified folders alone", () => {
    assert.strictEqual(
      compileCacheFolder("darwin", { XDG_CACHE_HOME: "/elsewhere" }, () => "/Users/someone"),
      "/Users/someone/Library/Caches/xrio/node-compile-cache"
    )
    assert.strictEqual(
      compileCacheFolder("linux", { XDG_CACHE_HOME: "/var/cache/someone" }, notAsked),
      "/var/cache/someone/xrio/node-compile-cache"
    )
    for (const cache of [undefined, "", "relative/cache"]) {
      assert.strictEqual(
        compileCacheFolder("linux", { XDG_CACHE_HOME: cache }, () => "/home/someone"),
        "/home/someone/.cache/xrio/node-compile-cache",
        String(cache)
      )
    }
    // A home that is empty or relative would put the cache in the working directory; one Node cannot read, nowhere.
    for (const home of ["", "relative-home", undefined]) {
      assert.isUndefined(compileCacheFolder("linux", { XDG_CACHE_HOME: "" }, () => home), String(home))
      assert.isUndefined(compileCacheFolder("darwin", {}, () => home), String(home))
    }
  })

  it("is beside xrio's folder for caches on Windows, and none where LOCALAPPDATA is not fully qualified", () => {
    assert.strictEqual(
      compileCacheFolder("win32", { LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" }, notAsked),
      "C:\\Users\\someone\\AppData\\Local\\xrio\\NodeCompileCache"
    )
    // From the current drive's root, from the drive's own working directory, relative, or not there.
    for (const local of ["\\Local", "C:Local", "AppData\\Local", "", undefined]) {
      assert.isUndefined(compileCacheFolder("win32", { LOCALAPPDATA: local }, notAsked), String(local))
    }
  })
})

describe("enable", () => {
  it("asks no home folder where Node reads the user's own NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE", () => {
    for (const env of [{ NODE_COMPILE_CACHE: "/var/cache/node" }, { NODE_DISABLE_COMPILE_CACHE: "" }]) {
      let asked = false
      enable(env, () => {
        asked = true
        return "/home/someone"
      })
      assert.isFalse(asked, JSON.stringify(env))
    }
  })

  it("leaves the cache off where the home folder cannot be read", () => {
    assert.doesNotThrow(() =>
      enable({}, () => {
        throw new Error("no home folder for this account")
      })
    )
  })
})

/**
 * The time `xrio --version` has before it is killed: 30 s, or 120 s on
 * Windows. There, a run that compiles `xrio` into a fresh compile cache
 * mostly took 4 to 8.5 s on a hosted runner, but at times stalled for
 * several times that, in runs whose other tests were not slow: 21 s and 22 s
 * passed, and two were killed, at 30 s and at 45 s. 120 s is over twice the
 * longest of those.
 */
const versionLimit = process.platform === "win32" ? 120_000 : 30_000

/** The time a case has that runs `xrio --version` `runs` times: each run's limit, and 30 s more. */
const caseLimit = (runs: number) => runs * versionLimit + 30_000

/** Runs `xrio --version` as a person does, with `env` over its environment, the compile cache's variables left out. */
const version = (env: Record<string, string>) => {
  const cacheVariables = new Set(["NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE"])
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("XRIO_") && !cacheVariables.has(name))
  )
  return spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--version"], {
    encoding: "utf8",
    timeout: versionLimit,
    env: { ...inherited, ...env }
  })
}

describe("xrio's compile cache", () => {
  const folder = mkdtempSync(join(tmpdir(), "xrio-compile-cache-"))
  afterAll(() => rmSync(folder, { recursive: true, force: true }))

  /** A home and a folder for caches of their own, as each system reads them. */
  const places = (name: string) => {
    const home = join(folder, name)
    return { home, env: { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: join(home, "cache"), LOCALAPPDATA: home } }
  }

  /** The cache's folder for `place`, as `xrio` makes it on this system. */
  const cacheOf = (place: ReturnType<typeof places>) =>
    compileCacheFolder(process.platform, place.env, () => place.home) ?? assert.fail("no cache folder")

  it("is written in xrio's folder for caches, with a folder for the Node release that wrote it", () => {
    const own = places("own")
    const ran = version(own.env)
    assert.strictEqual(ran.status, 0, ran.stderr)
    const releases = readdirSync(cacheOf(own))
    assert.lengthOf(releases, 1)
    assert.isNotEmpty(readdirSync(join(cacheOf(own), releases[0] ?? "")))
  }, caseLimit(1))

  it(
    "is written where the user's NODE_COMPILE_CACHE names, and nowhere else, and not at all with NODE_DISABLE_COMPILE_CACHE",
    () => {
      const named = places("named")
      const given = join(folder, "given")
      assert.strictEqual(version({ ...named.env, NODE_COMPILE_CACHE: given }).status, 0)
      assert.isNotEmpty(readdirSync(given))
      assert.isFalse(existsSync(cacheOf(named)))
      const disabled = places("disabled")
      assert.strictEqual(version({ ...disabled.env, NODE_DISABLE_COMPILE_CACHE: "1" }).status, 0)
      assert.isFalse(existsSync(cacheOf(disabled)))
    },
    caseLimit(2)
  )

  it("is written nowhere where the user's NODE_COMPILE_CACHE names a folder Node cannot use, as a file", () => {
    const unusable = places("unusable")
    const file = join(folder, "a-file")
    writeFileSync(file, "")
    const ran = version({ ...unusable.env, NODE_COMPILE_CACHE: file })
    assert.strictEqual(ran.status, 0, ran.stderr)
    assert.isFalse(existsSync(cacheOf(unusable)))
  }, caseLimit(1))
})
