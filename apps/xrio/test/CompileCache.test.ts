// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"
import { compileCacheFolder } from "../src/CompileCache.ts"

describe("compileCacheFolder", () => {
  it.skipIf(process.platform === "win32")("is xrio's in the user's folder for caches on macOS and Linux", () => {
    assert.strictEqual(
      compileCacheFolder("darwin", { XDG_CACHE_HOME: "/elsewhere" }, "/Users/someone"),
      "/Users/someone/Library/Caches/xrio/node-compile-cache"
    )
    assert.strictEqual(
      compileCacheFolder("linux", { XDG_CACHE_HOME: "/var/cache/someone" }, "/home/someone"),
      "/var/cache/someone/xrio/node-compile-cache"
    )
    for (const cache of [undefined, "", "relative/cache"]) {
      assert.strictEqual(
        compileCacheFolder("linux", { XDG_CACHE_HOME: cache }, "/home/someone"),
        "/home/someone/.cache/xrio/node-compile-cache",
        String(cache)
      )
    }
  })

  it.skipIf(process.platform !== "win32")(
    "is beside xrio's folder for caches on Windows, and none where LOCALAPPDATA is no full path",
    () => {
      assert.strictEqual(
        compileCacheFolder("win32", { LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" }, "C:\\Users\\someone"),
        "C:\\Users\\someone\\AppData\\Local\\xrio\\NodeCompileCache"
      )
      for (const local of [undefined, "", "AppData\\Local"]) {
        assert.isUndefined(compileCacheFolder("win32", { LOCALAPPDATA: local }, "C:\\Users\\someone"), String(local))
      }
    }
  )
})

/** Runs `xrio --version` as a person does, with `env` over its environment, the compile cache's variables left out. */
const version = (env: Record<string, string>) => {
  const cacheVariables = new Set(["NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE"])
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("XRIO_") && !cacheVariables.has(name))
  )
  return spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--version"], {
    encoding: "utf8",
    timeout: 30_000,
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

  it("is written in xrio's folder for caches, with a folder for the Node release that wrote it", () => {
    const { home, env } = places("own")
    const ran = version(env)
    assert.strictEqual(ran.status, 0, ran.stderr)
    const cache = compileCacheFolder(process.platform, env, home)
    assert.isDefined(cache)
    const releases = readdirSync(cache ?? "")
    assert.lengthOf(releases, 1)
    assert.isNotEmpty(readdirSync(join(cache ?? "", releases[0] ?? "")))
  }, 60_000)

  it(
    "is written where the user's NODE_COMPILE_CACHE names, and nowhere else, and not at all with NODE_DISABLE_COMPILE_CACHE",
    () => {
      const named = places("named")
      const given = join(folder, "given")
      assert.strictEqual(version({ ...named.env, NODE_COMPILE_CACHE: given }).status, 0)
      assert.isNotEmpty(readdirSync(given))
      assert.isFalse(existsSync(compileCacheFolder(process.platform, named.env, named.home) ?? ""))
      const disabled = places("disabled")
      assert.strictEqual(version({ ...disabled.env, NODE_DISABLE_COMPILE_CACHE: "1" }).status, 0)
      assert.isFalse(existsSync(compileCacheFolder(process.platform, disabled.env, disabled.home) ?? ""))
    },
    60_000
  )
})
