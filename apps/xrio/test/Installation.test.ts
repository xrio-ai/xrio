// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { find, launcherOf, scriptOf } from "../src/Installation.ts"

const scratch = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped())

/**
 * An install script's folder in `folder`, as the script for `platform` lays
 * it out: the npm prefix `npm`, holding `xrio-ai` where npm puts a global
 * package on that platform, and in `bin` the files `commands` names. With
 * tools whose npm does not exist, so that an install that is not a script's
 * is one npm cannot be asked of, and no real npm runs.
 */
const scriptFolder = (folder: string, platform: NodeJS.Platform, commands: ReadonlyArray<string>) => {
  const home = join(realpathSync.native(folder), "xrio home")
  const prefix = join(home, "npm")
  const packageRoot = join(prefix, ...(platform === "win32" ? ["node_modules"] : ["lib", "node_modules"]), "xrio-ai")
  mkdirSync(packageRoot, { recursive: true })
  mkdirSync(join(home, "bin"), { recursive: true })
  for (const command of commands) writeFileSync(join(home, "bin", command), "")
  return {
    home,
    prefix,
    tools: { packageRoot, node: process.execPath, npm: join(home, "no-npm-cli.js") }
  }
}

describe("Installation.find", () => {
  it.effect("tells the Windows install script's install by its launcher, xrio.exe, and names that launcher", () =>
    Effect.gen(function*() {
      const at = scriptFolder(yield* scratch, "win32", ["xrio.exe"])
      const installation = yield* find(at.tools, "win32")
      assert.deepStrictEqual(installation, {
        _tag: "Script",
        launcher: join(at.home, "bin", "xrio.exe"),
        prefix: at.prefix
      })
      assert.strictEqual(launcherOf(installation, "win32"), join(at.home, "bin", "xrio.exe"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("tells it by a xrio.cmd too, and takes xrio.exe where both are there", () =>
    Effect.gen(function*() {
      const cmd = scriptFolder(yield* scratch, "win32", ["xrio.cmd"])
      assert.strictEqual(launcherOf(yield* find(cmd.tools, "win32"), "win32"), join(cmd.home, "bin", "xrio.cmd"))
      const both = scriptFolder(yield* scratch, "win32", ["xrio.cmd", "xrio.exe"])
      assert.strictEqual(launcherOf(yield* find(both.tools, "win32"), "win32"), join(both.home, "bin", "xrio.exe"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("does not take install.sh's shell script for a script's command on Windows", () =>
    Effect.gen(function*() {
      const at = scriptFolder(yield* scratch, "win32", ["xrio"])
      const installation = yield* find(at.tools, "win32")
      assert.strictEqual(installation._tag, "Unknown")
      assert.strictEqual(launcherOf(installation, "win32"), "xrio")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("tells install.sh's install by its bin/xrio on Linux, and not by a Windows launcher on macOS", () =>
    Effect.gen(function*() {
      const sh = scriptFolder(yield* scratch, "linux", ["xrio"])
      const installation = yield* find(sh.tools, "linux")
      assert.deepStrictEqual(installation, {
        _tag: "Script",
        launcher: join(sh.home, "bin", "xrio"),
        prefix: sh.prefix
      })
      const exe = scriptFolder(yield* scratch, "darwin", ["xrio.exe", "xrio.cmd"])
      assert.strictEqual((yield* find(exe.tools, "darwin"))._tag, "Unknown")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("Installation.scriptOf", () => {
  it.effect("tells an install script's install from its folders alone, as find does", () =>
    Effect.gen(function*() {
      const windows = scriptFolder(yield* scratch, "win32", ["xrio.exe"])
      assert.deepStrictEqual(yield* scriptOf(windows.tools.packageRoot, "win32"), {
        _tag: "Script",
        launcher: join(windows.home, "bin", "xrio.exe"),
        prefix: windows.prefix
      })
      const sh = scriptFolder(yield* scratch, "linux", ["xrio"])
      assert.strictEqual((yield* scriptOf(sh.tools.packageRoot, "linux"))?.launcher, join(sh.home, "bin", "xrio"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives none for a prefix with no script's command, or a package outside an npm prefix", () =>
    Effect.gen(function*() {
      const bare = scriptFolder(yield* scratch, "win32", [])
      assert.isUndefined(yield* scriptOf(bare.tools.packageRoot, "win32"))
      const elsewhere = join(realpathSync.native(yield* scratch), "checkout", "apps", "xrio")
      mkdirSync(elsewhere, { recursive: true })
      assert.isUndefined(yield* scriptOf(elsewhere, "linux"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
