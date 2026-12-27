// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { icacls } from "@xrio-ai/engine/test/Icacls"
import { openedStateDirectory } from "@xrio-ai/engine/test/Paths"
import { listen } from "@xrio-ai/engine/test/Servers"
import { Effect, FileSystem, Option, Schema, Tracer } from "effect"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import type { FileHandle } from "node:fs/promises"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { join, win32 } from "node:path"
import { vi } from "vitest"
import { stoppedLine } from "../src/EngineLines.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineUnavailable, packageNotUpdated, usageError } from "../src/ExitCode.ts"
import { npmFor, type Tools } from "../src/Installation.ts"
import { fileInTar } from "../src/NpmRegistry.ts"
import { printableLine } from "../src/Output.ts"
import * as PinnedBuild from "../src/PinnedBuild.ts"
import { type PlacingCalls, SkillPlacing, stamped } from "../src/SkillCommand.ts"
import { commandLine, quoted, runIn as runInShell, shellFor } from "../src/UpdateCommand.ts"
import { engineAnswer, standIn } from "./HeldEngine.ts"
import { xrio } from "./Xrio.ts"

/** The command an install script puts in its folder's `bin` on this system: the Windows launcher, or `install.sh`'s. */
const scriptCommand = process.platform === "win32" ? "xrio.exe" : "xrio"

/** The folders below an npm prefix that hold its packages, as npm places them on this system. */
const packagesBelow = process.platform === "win32" ? ["node_modules"] : ["lib", "node_modules"]

/**
 * The tar the fixtures run: on Windows the system's own, libarchive's, as
 * `ServedBuilds.ts` runs it, since the tar of Git for Windows, first on the
 * workflow's PATH, reads `C:` in an archive's path as a remote host.
 */
const tar = process.platform === "win32"
  ? win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe")
  : "tar"

/** Whether this process may write where its own permissions deny it, as root may, so that a denial cannot be shown. */
const ignoresDenials = process.getuid?.() === 0 || process.platform === "win32"

/** A pin of a build of Xrio Browser of `version`, for every platform a test runs on. */
const pinOf = (version: string): PinnedBuild.PinnedBuild => ({
  version,
  downloads: Object.fromEntries(
    ["linux-x64", "darwin-arm64", "win32-x64"].map((platform) => [
      platform,
      { build: "46d881cd2f1efa3a", sha256: "a".repeat(64) }
    ])
  )
})

/**
 * The text of a stand-in for the `xrio` command of the release `release`:
 * it writes each command line it is given, with its release and the folder
 * it runs in, as a line of JSON to the file `log`, says what it ran on
 * standard output and on standard error, and exits with the code the file
 * `codes.json`, beside `log`, gives for its first two words, 0 where it
 * gives none.
 */
const xrioStandIn = (log: string, release: string) =>
  `const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const event = { who: "xrio", release: ${JSON.stringify(release)}, args, cwd: process.cwd() }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + "\\n")
const codesFile = path.join(path.dirname(${JSON.stringify(log)}), "codes.json")
const codes = fs.existsSync(codesFile) ? JSON.parse(fs.readFileSync(codesFile, "utf8")) : {}
process.stdout.write("stand-in ran " + args.slice(0, 2).join(" ") + "\\n")
process.stderr.write("stand-in said something on standard error\\n")
process.exit(codes[args.slice(0, 2).join(" ")] ?? 0)
`

/**
 * The text of a stand-in for npm's `npm-cli.js`: it writes each command
 * line it is given as a line of JSON to `events.jsonl` beside it, a package
 * file it is given named by its SHA-512, as npm's integrity writes it; gives
 * the global prefix and the cache `npm.json` beside it names for `prefix
 * --global` and `config get cache`; and for `install`, refuses as npm
 * refuses a folder this user may not write in where `npm.json` says to, or
 * else puts the package it is given, a file's version as its
 * `package.json` gives it, in the prefix it is given, or the global one,
 * with a stand-in for its command (`xrioStandIn`) of that release.
 */
const npmStandIn = `const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")
const childProcess = require("node:child_process")
const args = process.argv.slice(2)
const named = args.map((arg) => arg.endsWith(".tgz")
  ? "package:sha512-" + crypto.createHash("sha512").update(fs.readFileSync(arg)).digest("base64")
  : arg)
fs.appendFileSync(path.join(__dirname, "events.jsonl"), JSON.stringify({ who: "npm", args: named }) + "\\n")
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "npm.json"), "utf8"))
if (args[0] === "prefix") {
  process.stdout.write(config.globalPrefix + "\\n")
  process.exit(0)
}
if (args[0] === "config") {
  process.stdout.write(config.cache + "\\n")
  process.exit(0)
}
if (args[0] === "install") {
  if (config.refuse) {
    process.stderr.write("npm error code EACCES\\nnpm error syscall mkdir\\nnpm error Error: EACCES: permission denied\\n")
    process.exit(243)
  }
  const at = args.indexOf("--prefix")
  const prefix = at === -1 ? config.globalPrefix : args[at + 1]
  const what = args[args.length - 1]
  const version = what.endsWith(".tgz")
    ? JSON.parse(childProcess.execFileSync(${
  JSON.stringify(tar)
}, ["-xzOf", what, "package/package.json"], { encoding: "utf8" })).version
    : what.split("@")[1]
  const root = path.join(prefix, ...${JSON.stringify(packagesBelow)}, "xrio-ai")
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, "dist"), { recursive: true })
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "xrio-ai", version, bin: { xrio: "dist/main.js" } }))
  const template = fs.readFileSync(path.join(__dirname, "xrio-stand-in.cjs"), "utf8")
  fs.writeFileSync(path.join(root, "dist", "main.js"), template.replace("RELEASE", version))
  process.exit(0)
}
process.exit(1)
`

/** A line of the stand-ins' log: a command line npm or a release's `xrio` was given. */
const Event = Schema.Struct({
  who: Schema.Literals(["npm", "xrio"]),
  release: Schema.optionalKey(Schema.String),
  args: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String)
})

/** The lines of the stand-ins' log `file`, or none where there is no file. */
const eventsIn = (file: string): ReadonlyArray<typeof Event.Type> => {
  try {
    return readFileSync(file, "utf8").trim().split("\n").filter((line) => line !== "").map((line) =>
      Schema.decodeUnknownSync(Schema.fromJsonString(Event))(line)
    )
  } catch {
    return []
  }
}

/** A package of `xrio-ai` of `version`, as npm packs one, holding `pin`, where given, as its `pinned-build.json`. */
const packed = (folder: string, version: string, pin: PinnedBuild.PinnedBuild | undefined) => {
  const source = join(folder, `source-${version}`)
  mkdirSync(join(source, "package"), { recursive: true })
  writeFileSync(join(source, "package", "package.json"), JSON.stringify({ name: "xrio-ai", version }))
  if (pin !== undefined) writeFileSync(join(source, "package", PinnedBuild.pinFileName), JSON.stringify(pin))
  const file = join(folder, `xrio-ai-${version}.tgz`)
  execFileSync(tar, ["-czf", file, "-C", source, "package"])
  return readFileSync(file)
}

/** npm's integrity of `bytes`: their SHA-512, in base64, after `sha512-`. */
const integrityOf = (bytes: Uint8Array) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`

/**
 * A stand-in npm registry on 127.0.0.1, closed with the scope: it gives
 * `version` as `xrio-ai`'s latest release, whose package holds `pin`, at
 * the integrity `integrity` gives, the package's own by default, and with
 * the Node range `node` as its `engines.node`, where given. Gives its
 * address, the paths it was asked for and the package's integrity.
 */
const standInRegistry = (
  folder: string,
  version: string,
  pin: PinnedBuild.PinnedBuild | undefined,
  options: { readonly integrity?: (bytes: Uint8Array) => string; readonly node?: string } = {}
) =>
  Effect.gen(function*() {
    const tarball = packed(folder, version, pin)
    const asked: Array<string> = []
    let port = 0
    const server = createServer((request, response) => {
      asked.push(request.url ?? "")
      if (request.url === "/xrio-ai/latest") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({
          name: "xrio-ai",
          version,
          ...(options.node === undefined ? {} : { engines: { node: options.node } }),
          dist: {
            tarball: `http://127.0.0.1:${port}/xrio-ai/-/xrio-ai-${version}.tgz`,
            integrity: (options.integrity ?? integrityOf)(tarball)
          }
        }))
        return
      }
      if (request.url === `/xrio-ai/-/xrio-ai-${version}.tgz`) {
        response.writeHead(200, { "content-type": "application/octet-stream" })
        response.end(tarball)
        return
      }
      response.writeHead(404)
      response.end()
    })
    port = yield* listen(server, new Set<Socket>())
    return { address: `http://127.0.0.1:${port}/`, asked, integrity: integrityOf(tarball) }
  })

/** How the installed release was installed, in a test's own folders. */
type Layout = "script" | "global" | "checkout" | "npx"

/**
 * An install of `xrio-ai` 0.2.0, pinning Xrio Browser 159.0.8154.59, in
 * `folder`, as `layout` makes it: by an install script, into `xrio-home`,
 * with its npm prefix `xrio-home/npm` and its command in `xrio-home/bin`
 * (`scriptCommand`);
 * by npm's global install, into the prefix `global`; as a checkout of the
 * source; or by npx, in its cache. With the stand-ins of npm, its cache,
 * where `npm.cache` names none `npm-cache`, made, and the releases' commands,
 * a home folder of its own and a project's working directory.
 */
const installed = (
  folder: string,
  layout: Layout,
  npm: { readonly refuse?: boolean; readonly cache?: string } = {}
) => {
  const tools = join(folder, "tools")
  mkdirSync(tools, { recursive: true })
  const globalPrefix = join(folder, "global")
  const scriptFolder = join(folder, "xrio-home")
  const prefix = layout === "script" ? join(scriptFolder, "npm") : globalPrefix
  const packageRoot = layout === "checkout"
    ? join(folder, "checkout", "apps", "xrio")
    : layout === "npx"
    ? join(folder, "npm-cache", "_npx", "5f2a9c", "node_modules", "xrio-ai")
    : join(prefix, ...packagesBelow, "xrio-ai")
  mkdirSync(join(packageRoot, "dist"), { recursive: true })
  mkdirSync(join(prefix, "bin"), { recursive: true })
  mkdirSync(globalPrefix, { recursive: true })
  writeFileSync(
    join(packageRoot, "package.json"),
    JSON.stringify({ name: "xrio-ai", version: "0.2.0", bin: { xrio: "dist/main.js" } })
  )
  const log = join(tools, "events.jsonl")
  writeFileSync(join(tools, "xrio-stand-in.cjs"), xrioStandIn(log, "RELEASE"))
  writeFileSync(join(packageRoot, "dist", "main.js"), xrioStandIn(log, "0.2.0"))
  if (layout === "script") {
    mkdirSync(join(scriptFolder, "bin"), { recursive: true })
    writeFileSync(join(scriptFolder, "bin", scriptCommand), "#!/bin/sh\n")
  }
  const cache = npm.cache ?? join(folder, "npm-cache")
  if (npm.cache === undefined) mkdirSync(join(cache, "_cacache"), { recursive: true })
  writeFileSync(join(tools, "npm-cli.cjs"), npmStandIn)
  writeFileSync(
    join(tools, "npm.json"),
    JSON.stringify({ globalPrefix: realpathSync.native(globalPrefix), refuse: npm.refuse === true, cache })
  )
  const pinFile = join(folder, "pinned-build.json")
  writeFileSync(pinFile, JSON.stringify(pinOf("159.0.8154.59")))
  const home = join(folder, "home")
  const project = join(folder, "project")
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  const updateTools: Tools = { packageRoot, node: process.execPath, npm: join(tools, "npm-cli.cjs") }
  const events = () => eventsIn(log)
  return {
    prefix: realpathSync.native(prefix),
    cache,
    home,
    project,
    pinFile,
    updateTools,
    events,
    npmCalls: () => events().filter((event) => event.who === "npm").map((event) => event.args),
    xrioCalls: () => events().filter((event) => event.who === "xrio").map((event) => event.args),
    exitCodes: (codes: Record<string, number>) => writeFileSync(join(tools, "codes.json"), JSON.stringify(codes))
  }
}

/** Runs `xrio update` with `args` against the registry at `registry` and the install `at`, in its own folders. */
const update = (
  args: ReadonlyArray<string>,
  registry: string,
  at: ReturnType<typeof installed>,
  env: Readonly<Record<string, string | undefined>> = {},
  nodeVersion?: string
) =>
  xrio(["update", ...args], {
    registry,
    ...(nodeVersion === undefined ? {} : { nodeVersion }),
    updateTools: at.updateTools,
    pinFile: at.pinFile,
    place: { home: at.home, workingDirectory: at.project, platform: process.platform },
    env: { CLAUDE_CONFIG_DIR: undefined, ...env }
  })

/** npm's install of the package whose integrity is `integrity`, verified, into the prefix `prefix` it was found in. */
const npmInstall = (prefix: string, integrity: string) => [
  "install",
  "--global",
  "--prefix",
  prefix,
  "--no-fund",
  "--no-audit",
  "--no-update-notifier",
  "--loglevel=error",
  `package:${integrity}`
]

/** npm asked for its cache, as a global install into `prefix` reads it, whatever a project's `.npmrc` says. */
const cacheAsked = (prefix: string) => ["config", "get", "cache", "--global", "--prefix", prefix]

/** A skill file as `xrio skill install` writes it. */
const writtenSkill = stamped("---\nname: xrio\nmetadata:\n  written-by: xrio skill install\n---\nUse xrio.\n")

/** Writes `text` as the skill file in the tool's folder `folder`, `.claude` or `.agents`, below `base`. */
const skillAt = (base: string, folder: ".claude" | ".agents", text: string) => {
  mkdirSync(join(base, folder, "skills", "xrio"), { recursive: true })
  writeFileSync(join(base, folder, "skills", "xrio", "SKILL.md"), text)
}

/** Each test's own folder, removed with its scope. */
const scratch = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped())

/**
 * A folder below the test's own whose path holds a space, so that a command
 * that names it must quote it, and a backslash before a `u`, which `xrio`
 * writes doubled in the error messages these cases read, as `printableLine`
 * writes them: on Windows the folder `u folder` in `a`, elsewhere one folder
 * whose name holds the backslash. So each run's path holds one, as a Windows
 * temporary folder whose random name starts with a `u` does.
 */
const spaced = Effect.map(scratch, (folder) => join(folder, "a\\u folder"))

/** The command npm's global install puts in the prefix `prefix`: `bin/xrio`, or `xrio.cmd` in the prefix on Windows. */
const globalLauncher = (prefix: string) =>
  process.platform === "win32" ? join(prefix, "xrio.cmd") : join(prefix, "bin", "xrio")

/**
 * `word` as the commands `xrio update` prints for an install of `layout`
 * on this system should write it, spelled out here apart from the
 * command's own quoting: a POSIX shell's off Windows; on Windows, in single
 * quotes for PowerShell, an install script's shell, and in double quotes for
 * Command Prompt, any other's, where it holds more than letters, digits and
 * the path's own marks. No test path holds a quote.
 */
const typed = (layout: Layout, word: string) =>
  process.platform !== "win32" || /^[A-Za-z0-9_./\\:=+-]+$/u.test(word)
    ? process.platform === "win32" ? word : quoted(word)
    : layout === "script"
    ? `'${word}'`
    : `"${word}"`

/** The words before a printed command for `layout`: `run`, and on Windows the name of the shell it is written for. */
const runIn = (layout: Layout) =>
  process.platform !== "win32" ? "run" : layout === "script" ? "run in PowerShell" : "run in Command Prompt"

/** `program` as the first word of a printed command for `layout`: in PowerShell, a quoted one after `&`. */
const program = (layout: Layout, word: string) => {
  const written = typed(layout, word)
  return process.platform === "win32" && layout === "script" && written.startsWith("'") ? `& ${written}` : written
}

/** The install script's command in `folder`, as `installed` makes it, as a command names it. */
const scriptLauncher = (folder: string) =>
  program("script", join(realpathSync.native(folder), "xrio-home", "bin", scriptCommand))

/**
 * Skill files' calls as `xrio skill install` makes them, but for the file at
 * `file`, whose handle reads as root's: so that a file root owns, which a
 * test cannot make unless it runs as root, is read as one.
 */
const rootOwned = (file: string): PlacingCalls => {
  const live = SkillPlacing.defaultValue()
  return {
    ...live,
    open: async (path, flags, mode) => {
      const handle = await live.open(path, flags, mode)
      if (path !== file) return handle
      return new Proxy(handle, {
        get: (target, key) => {
          if (key === "stat") return async () => Object.assign(await target.stat(), { uid: 0 })
          const value: unknown = Reflect.get(target, key)
          return typeof value === "function" ? value.bind(target) : value
        }
      }) satisfies FileHandle
    }
  }
}

describe("xrio update", () => {
  it.live("says it is up to date where the registry's latest release is this one, and changes nothing", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.2.0", pinOf("159.0.8154.59"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(ran.stdout, "xrio 0.2.0 is up to date: the npm registry gives 0.2.0 as the newest release")
      // Its manifest alone, and no package.
      assert.deepStrictEqual(registry.asked, ["/xrio-ai/latest"])
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("updates an install script's install into its prefix, then installs the browser the new release pins", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update(["--state-directory", join(folder, "no-engine")], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(registry.asked, ["/xrio-ai/latest", "/xrio-ai/-/xrio-ai-0.3.0.tgz"])
      // The package whose SHA-512 it checked, into the install script's prefix; then the new release's own command
      // installs the browser, with the settings' flags xrio update was given.
      assert.deepStrictEqual(at.events().map(({ args, release, who }) => ({ who, release, args })), [
        { who: "npm", release: undefined, args: cacheAsked(at.prefix) },
        { who: "npm", release: undefined, args: npmInstall(at.prefix, registry.integrity) },
        { who: "xrio", release: "0.3.0", args: ["browser", "install", "--state-directory", join(folder, "no-engine")] }
      ])
      assert.include(ran.stdout, "stand-in ran browser install")
      assert.include(ran.stderr, "stand-in said something on standard error")
      assert.include(
        ran.stdout,
        "Updated xrio from 0.2.0 to 0.3.0, and Xrio Browser to 160.0.8200.10, the build it pins"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("updates a global npm install, and writes again the skill files it wrote, this user's and the project's", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "global")
      // Codex's as xrio skill install wrote it, the project's for Claude Code too, and this user's for Claude Code
      // changed since, which is left.
      skillAt(at.home, ".agents", writtenSkill)
      skillAt(at.project, ".claude", writtenSkill)
      skillAt(at.home, ".claude", `${writtenSkill}A line of the user's own.\n`)
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      // Asked for its global prefix, which holds the package, then installed there.
      assert.deepStrictEqual(at.npmCalls(), [
        ["prefix", "--global"],
        cacheAsked(at.prefix),
        npmInstall(at.prefix, registry.integrity)
      ])
      assert.deepStrictEqual(at.xrioCalls(), [
        ["browser", "install"],
        ["skill", "install", "--tool", "claude", "--project"],
        ["skill", "install", "--tool", "codex"]
      ])
      // Each run in the project's folder, where xrio skill install writes the project's.
      const project = realpathSync(at.project)
      for (const event of at.events()) {
        if (event.who === "xrio") assert.strictEqual(event.cwd === undefined ? "" : realpathSync(event.cwd), project)
      }
      assert.include(
        ran.stdout,
        "Updated xrio from 0.2.0 to 0.3.0, and Xrio Browser to 160.0.8200.10, the build it pins, with the skill file "
          + "for claude's, for this project and codex"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live.skipIf(process.platform === "win32")(
    "leaves a skill file that is a link, which xrio skill install refuses",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        const at = installed(folder, "script")
        const kept = join(folder, "dotfiles", "SKILL.md")
        mkdirSync(join(folder, "dotfiles"))
        writeFileSync(kept, writtenSkill)
        mkdirSync(join(at.home, ".agents", "skills", "xrio"), { recursive: true })
        symlinkSync(kept, join(at.home, ".agents", "skills", "xrio", "SKILL.md"))
        const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
        const ran = yield* update([], registry.address, at)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"]])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("leaves a skill file larger than xrio skill install reads, which it refuses as one it did not write", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      // Stamped as xrio skill install stamps a file, but past the 1 MiB it reads of one.
      skillAt(
        at.home,
        ".agents",
        stamped(`---\nname: xrio\nmetadata:\n  written-by: xrio skill install\n---\n${"Use xrio.\n".repeat(110_000)}`)
      )
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live.skipIf(process.platform === "win32" || process.getuid === undefined || process.getuid() === 0)(
    "writes again a skill file of root's that xrio skill install wrote, which xrio skill install accepts",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        const at = installed(folder, "script")
        skillAt(at.home, ".agents", writtenSkill)
        const file = join(at.home, ".agents", "skills", "xrio", "SKILL.md")
        // The file, made by this user, taken for another's but by the handle xrio skill install reads it through,
        // where it is root's.
        const self = process.getuid?.() ?? 0
        const getuid = vi.spyOn(process, "getuid").mockReturnValue(self + 1)
        yield* Effect.addFinalizer(() => Effect.sync(() => getuid.mockRestore()))
        const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
        const ran = yield* update([], registry.address, at).pipe(Effect.provideService(SkillPlacing, rootOwned(file)))
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"], ["skill", "install", "--tool", "codex"]])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live.runIf(process.platform === "win32")(
    "leaves a skill file another account owns, which xrio skill install refuses",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        const at = installed(folder, "script")
        skillAt(at.home, ".agents", writtenSkill)
        // Local Service's, another account.
        icacls(join(at.home, ".agents", "skills", "xrio", "SKILL.md"), "/setowner", "*S-1-5-19")
        const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
        const ran = yield* update([], registry.address, at)
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"]])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("changes nothing for an install it cannot tell, and says the commands to run, the Engine's stop first", () =>
    Effect.gen(function*() {
      const folder = yield* spaced
      const at = installed(folder, "checkout")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const state = join(folder, "state")
      const ran = yield* update(["--state-directory", state], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      assert.include(ran.stderr, "xrio cannot tell how it was installed")
      assert.include(
        ran.stderr,
        printableLine(
          `Nothing was changed: ${runIn("checkout")} xrio stop --state-directory ${typed("checkout", state)}, `
            + "where an Engine runs; "
            + "then update it "
            + "the way it was installed, as with npm install --global xrio-ai@0.3.0 or pnpm add --global xrio-ai@0.3.0; "
            + `then run xrio browser install --state-directory ${typed("checkout", state)}`
        )
      )
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("says the commands to run where npm is refused for permission, the browser's for this user", () =>
    Effect.gen(function*() {
      const folder = yield* spaced
      const at = installed(folder, "global", { refuse: true })
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      // The Engine stopped already: npm's command, then the browser's.
      const prefix = typed("global", at.prefix)
      assert.include(
        ran.stderr,
        printableLine(
          `npm needs privileges this user lacks to install xrio-ai@0.3.0, so xrio was not updated: ${runIn("global")}, `
            + "as a user who may "
            + `write there, npm install --global --prefix ${prefix} --no-fund --no-audit --no-update-notifier `
            + `--loglevel=error xrio-ai@0.3.0; then, as this user, ${
              program("global", globalLauncher(at.prefix))
            } browser install`
        )
      )
      assert.notInclude(ran.stderr, "sudo")
      assert.deepStrictEqual(at.npmCalls(), [
        ["prefix", "--global"],
        cacheAsked(at.prefix),
        npmInstall(at.prefix, registry.integrity)
      ])
      assert.deepStrictEqual(at.xrioCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live.skipIf(ignoresDenials)(
    "changes nothing where this user may not write the prefix's packages folder",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        const at = installed(folder, "global")
        const packages = join(at.prefix, ...packagesBelow)
        chmodSync(packages, 0o555)
        yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(packages, 0o755)))
        const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
        const ran = yield* update([], registry.address, at)
        assert.strictEqual(ran.code, packageNotUpdated)
        // The global install's own command, by its path.
        const launcher = program("global", globalLauncher(at.prefix))
        assert.include(
          ran.stderr,
          printableLine(
            `as this user may not write in ${packages}, so xrio was not updated: ${runIn("global")}, as this user, `
              + `${launcher} stop, `
              + "where an Engine runs; then, as a user who may write there, npm install --global"
          )
        )
        assert.deepStrictEqual(at.npmCalls(), [["prefix", "--global"], cacheAsked(at.prefix)])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live.skipIf(ignoresDenials)(
    "leaves the Engine running where npm's cache is not this user's to write in",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        const directory = yield* openedStateDirectory
        const at = installed(folder, "script")
        const { holder, received } = yield* standIn(directory, engineAnswer)
        const cacache = join(at.cache, "_cacache")
        chmodSync(cacache, 0o555)
        yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(cacache, 0o755)))
        const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
        const ran = yield* update([], registry.address, at, { XRIO_STATE_DIRECTORY: directory })
        assert.strictEqual(ran.code, packageNotUpdated)
        // The Engine's stop first, then npm's command, then the browser's by the install script's own launcher.
        const prefix = typed("script", at.prefix)
        assert.include(
          ran.stderr,
          printableLine(
            `as this user may not write in ${cacache}, so xrio was not updated: ${runIn("script")}, as this user, `
              + `${scriptLauncher(folder)} stop, where an Engine runs; then, as a user who may write there, `
              + `${program("script", process.execPath)} ${typed("script", at.updateTools.npm)} install --global `
              + `--prefix ${prefix} --no-fund --no-audit --no-update-notifier --loglevel=error xrio-ai@0.3.0; `
              + `then, as this user, ${scriptLauncher(folder)} browser install`
          )
        )
        // Not asked to stop, and still running.
        assert.notInclude(received.map((request) => request.url), "/v1/engine/stop")
        assert.isNull(holder.child.exitCode)
        assert.deepStrictEqual(at.npmCalls(), [cacheAsked(at.prefix)])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("stops the Engine running on the state directory before npm installs, and says so", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      // Made as Storage makes one, a private folder on Windows, where a stand-in Engine may hold it.
      const directory = yield* openedStateDirectory
      const at = installed(folder, "script")
      const { holder } = yield* standIn(directory, engineAnswer)
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at, { XRIO_STATE_DIRECTORY: directory })
      assert.strictEqual(ran.code, 0, ran.stderr)
      const stopped = stoppedLine(realpathSync(directory), holder.child.pid ?? 0)
      assert.include(ran.stdout, stopped)
      // Stopped before npm installed anything.
      assert.isBelow(ran.stdout.indexOf(stopped), ran.stdout.indexOf("Installing xrio-ai@0.3.0 with npm"))
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
      assert.deepStrictEqual(at.npmCalls(), [cacheAsked(at.prefix), npmInstall(at.prefix, registry.integrity)])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("updates nothing where the Engine cannot be stopped, and says why", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      // Made as Storage makes one, a private folder on Windows, where a stand-in Engine may hold it.
      const directory = yield* openedStateDirectory
      const at = installed(folder, "script")
      // An Engine that proves itself and refuses to stop.
      yield* standIn(directory, (asked) =>
        asked.url === "/v1/engine/stop" ? { status: 403, body: "{}" } : engineAnswer(asked))
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at, { XRIO_STATE_DIRECTORY: directory })
      assert.strictEqual(ran.code, engineUnavailable)
      assert.include(ran.stderr, "was sent and refused")
      assert.include(ran.stderr, "Nothing was updated")
      assert.deepStrictEqual(at.npmCalls(), [cacheAsked(at.prefix)])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --check, says what is newer and the browser it pins, and changes nothing", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update(["--check"], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stdout,
        "xrio 0.3.0 is out, newer than this 0.2.0, which pins Xrio Browser 160.0.8200.10 where this one pins "
          + "159.0.8154.59: xrio update installs it"
      )
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a package whose SHA-512 is not the registry's, and changes nothing", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"), {
        integrity: () => integrityOf(new TextEncoder().encode("another package"))
      })
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      assert.include(ran.stderr, "its package's SHA-512 is not the one the registry gives it")
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --json, writes what it did in the envelope, and the new release's output on standard error", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      skillAt(at.home, ".agents", writtenSkill)
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      // The flag's value given as a word of its own, which the parser takes, and is not given on.
      const ran = yield* update(["--json", "true"], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      const lines = ran.stdout.trim().split("\n")
      assert.lengthOf(lines, 1, ran.stdout)
      const written = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
        data: Schema.Unknown,
        meta: Schema.Struct({ requestId: Schema.String })
      })))(lines[0] ?? "")
      assert.deepStrictEqual(written.data, {
        version: "0.2.0",
        latest: "0.3.0",
        updated: true,
        browser: { version: "159.0.8154.59", latest: "160.0.8200.10" },
        skillFiles: [{ tool: "codex", project: false }]
      })
      assert.include(ran.stderr, "stand-in ran browser install")
      // `--json` and its value are xrio update's own: the browser's install is given neither.
      assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"], ["skill", "install", "--tool", "codex"]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --json, writes an error it ends with as JSON, of the type its code is", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "checkout")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ErrorBody = Schema.fromJsonString(Schema.Struct({
        error: Schema.Struct({ type: Schema.String, message: Schema.String })
      }))
      const unknown = yield* update(["--json"], registry.address, at)
      assert.strictEqual(unknown.code, packageNotUpdated)
      const written = Schema.decodeUnknownSync(ErrorBody)(unknown.stdout.trim())
      assert.strictEqual(written.error.type, "internal")
      assert.include(written.error.message, "xrio cannot tell how it was installed")
      // A command line it refuses is an invalid request, as its code says.
      const refused = yield* update(["--json", "--check", "--browser-only"], registry.address, at)
      assert.strictEqual(refused.code, usageError)
      assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(refused.stdout.trim()).error.type, "invalid_request")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --browser-only, runs this release's xrio browser install alone, reading no registry", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      // No registry listens: one read would fail the command.
      const ran = yield* update(["--browser-only"], "http://127.0.0.1:1/", at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(at.events().map(({ args, release }) => ({ release, args })), [
        { release: "0.2.0", args: ["browser", "install"] }
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("ends with the code of the new release's browser install where it fails, naming it with its settings", () =>
    Effect.gen(function*() {
      const folder = yield* spaced
      const at = installed(folder, "script")
      at.exitCodes({ "browser install": 1 })
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const browsers = join(folder, "browsers")
      const ran = yield* update(["--browser-directory", browsers], registry.address, at)
      assert.strictEqual(ran.code, 1)
      // By the install script's own launcher, which npm updated, whatever xrio the shell finds first.
      assert.include(
        ran.stderr,
        printableLine(
          "xrio was updated from 0.2.0 to 0.3.0, but xrio browser install exited with code 1, saying why above: "
            + `${runIn("script")} `
            + `${scriptLauncher(folder)} browser install --browser-directory ${
              typed("script", browsers)
            } once that is fixed`
        )
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("changes nothing where the newest release does not run on this Node, and says so", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"), { node: ">=99.0.0" })
      const ran = yield* update([], registry.address, at, {}, "26.13.1")
      assert.strictEqual(ran.code, packageNotUpdated)
      assert.include(
        ran.stderr,
        "xrio 0.3.0 is out, and runs on Node >=99.0.0, which Node 26.13.1 is not: nothing was changed"
      )
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --check, says that the newest release does not run on this Node, and changes nothing", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"), { node: ">=99.0.0" })
      const ran = yield* update(["--check"], registry.address, at, {}, "26.13.1")
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stdout,
        "xrio 0.3.0 is out, newer than this 0.2.0, which pins Xrio Browser 160.0.8200.10 where this one pins "
          + "159.0.8154.59: it runs on Node >=99.0.0, which Node 26.13.1 is not, so xrio update installs it only on a "
          + "Node in that range"
      )
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("names the npx command for the new release where xrio runs through npx, and changes nothing", () =>
    Effect.gen(function*() {
      const folder = yield* spaced
      const at = installed(folder, "npx")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const state = join(folder, "state")
      const ran = yield* update(["--state-directory", state], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      assert.include(
        ran.stderr,
        printableLine(
          `this xrio runs through npx, which has nothing to update: ${runIn("npx")} npx xrio-ai@0.3.0 stop `
            + "--state-directory "
            + `${typed("npx", state)}, where an Engine runs; then npx xrio-ai@0.3.0 browser install --state-directory `
            + `${typed("npx", state)}; and name xrio-ai@0.3.0 in later npx commands`
        )
      )
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --browser-only, names the install script's own command where its browser install fails", () =>
    Effect.gen(function*() {
      const folder = yield* spaced
      const at = installed(folder, "script")
      at.exitCodes({ "browser install": 1 })
      const browsers = join(folder, "browsers")
      const ran = yield* update(["--browser-only", "--browser-directory", browsers], "http://127.0.0.1:1/", at)
      assert.strictEqual(ran.code, 1)
      // Whatever xrio the shell finds first, and written for PowerShell on Windows.
      assert.include(
        ran.stderr,
        printableLine(
          `xrio browser install exited with code 1, saying why above: ${runIn("script")} ${scriptLauncher(folder)} `
            + `browser install --browser-directory ${typed("script", browsers)} once that is fixed`
        )
      )
      assert.deepStrictEqual(at.npmCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --json, writes a step that refused its settings as an invalid request, of the code it ended with", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      at.exitCodes({ "browser install": 2 })
      const ran = yield* update(["--browser-only", "--json"], "http://127.0.0.1:1/", at)
      assert.strictEqual(ran.code, usageError)
      const written = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
        error: Schema.Struct({ type: Schema.String, message: Schema.String })
      })))(ran.stdout.trim())
      assert.strictEqual(written.error.type, "invalid_request")
      assert.include(written.error.message, "xrio browser install exited with code 2")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live.skipIf(ignoresDenials)(
    "changes nothing where npm's cache is not made yet, in a folder this user may not write in",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        const locked = join(folder, "locked")
        mkdirSync(locked)
        const cache = join(locked, "npm-cache")
        const at = installed(folder, "script", { cache })
        chmodSync(locked, 0o555)
        yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(locked, 0o755)))
        const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
        const ran = yield* update([], registry.address, at)
        assert.strictEqual(ran.code, packageNotUpdated)
        assert.include(ran.stderr, printableLine(`as this user may not write in ${cache}, so xrio was not updated`))
        assert.deepStrictEqual(at.npmCalls(), [cacheAsked(at.prefix)])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("refuses --check with --browser-only", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const ran = yield* update(["--check", "--browser-only"], "http://127.0.0.1:1/", at)
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "--check and --browser-only cannot be given together: give one")
      assert.deepStrictEqual(at.events(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("Installation.npmFor", () => {
  it.effect.skipIf(process.platform === "win32")(
    "takes the npm beside Node, or else the one PATH finds, as a system's own package of npm installs it",
    () =>
      Effect.gen(function*() {
        const folder = yield* scratch
        // A Node with its npm beside it, as Node's own archives have it.
        const own = join(folder, "own")
        mkdirSync(join(own, "bin"), { recursive: true })
        mkdirSync(join(own, "lib", "node_modules", "npm", "bin"), { recursive: true })
        writeFileSync(join(own, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "")
        // Found in a span of its own, as each look at the file system xrio update makes is.
        const spans: Array<string> = []
        const recording = Tracer.make({
          span: (options) => {
            spans.push(options.name)
            return Tracer.nativeTracer.span(options)
          }
        })
        assert.strictEqual(
          yield* npmFor(join(own, "bin", "node"), "linux", undefined).pipe(Effect.withTracer(recording)),
          join(own, "lib", "node_modules", "npm", "bin", "npm-cli.js")
        )
        assert.include(spans, "Installation.npmFor")
        // A Node alone, with npm installed apart from it and linked from a folder of PATH.
        const alone = join(folder, "alone", "bin")
        mkdirSync(alone, { recursive: true })
        const shared = join(folder, "share", "nodejs", "npm", "bin")
        mkdirSync(shared, { recursive: true })
        writeFileSync(join(shared, "npm-cli.js"), "")
        const onPath = join(folder, "usr-bin")
        mkdirSync(onPath)
        symlinkSync(join(shared, "npm-cli.js"), join(onPath, "npm"))
        assert.strictEqual(
          yield* npmFor(join(alone, "node"), "linux", `${join(folder, "empty")}:${onPath}`),
          realpathSync(join(shared, "npm-cli.js"))
        )
        // With neither, the one beside Node, which is then said to be missing.
        assert.strictEqual(
          yield* npmFor(join(alone, "node"), "linux", join(folder, "empty")),
          join(folder, "alone", "lib", "node_modules", "npm", "bin", "npm-cli.js")
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

/** A ustar archive of `entries`, each a regular file, as a writer apart from the reader under test makes one. */
const tarOf = (entries: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array }>) => {
  const blocks: Array<Uint8Array> = []
  for (const { data, name } of entries) {
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, "utf8")
    header.write("0000644\0", 100, "latin1")
    header.write("0000000\0", 108, "latin1")
    header.write("0000000\0", 116, "latin1")
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "latin1")
    header.write("00000000000\0", 136, "latin1")
    header.write("        ", 148, "latin1")
    header.write("0", 156, "latin1")
    header.write("ustar\0", 257, "latin1")
    header.write("00", 263, "latin1")
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1")
    blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512))
  }
  blocks.push(new Uint8Array(1024))
  return Buffer.concat(blocks)
}

/** A file of a generated archive: its name, its length and the byte it is filled with. */
const Entry = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z]{1,40}\.txt$/u)),
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2048 })),
  fill: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
})

describe("NpmRegistry.fileInTar", () => {
  it.prop(
    "reads a file's bytes wherever it is among files of any size, and none for a name the archive lacks",
    [
      Schema.Array(Entry).check(Schema.isMaxLength(12)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 }))
    ],
    ([entries, at]) => {
      const files = entries.map(({ fill, name, size }) => ({
        name: `package/${name}`,
        data: new Uint8Array(size).fill(fill)
      }))
      const pin = new TextEncoder().encode(JSON.stringify(pinOf("160.0.8200.10")))
      const position = Math.min(at, files.length)
      const archive = tarOf([
        ...files.slice(0, position),
        { name: "package/pinned-build.json", data: pin },
        ...files.slice(position)
      ])
      assert.deepStrictEqual(
        Option.map(fileInTar(archive, "package/pinned-build.json"), (found) => [...found]),
        Option.some([...pin])
      )
      // Each other file by its name: the first of that name, as an archive with a name twice gives it.
      for (const file of files) {
        const first = files.find((each) => each.name === file.name)
        assert.deepStrictEqual(
          Option.map(fileInTar(archive, file.name), (found) => found.length),
          Option.some(first?.data.length ?? -1)
        )
      }
      assert.isTrue(Option.isNone(fileInTar(archive, "package/missing.json")))
    }
  )
})

/**
 * A failed step's retry of a browser directory that ends in a backslash, as its message writes it on standard error:
 * through printableLine, which doubles a backslash before another, so a doubled one would end the word with three and
 * quote its end.
 */
const failedStepRetry = (shell: "powershell" | "cmd") =>
  printableLine(
    `saying why above: ${runInShell(shell)} ${
      commandLine(shell, ["xrio", "browser", "install", "--browser-directory", "D:\\Xrio Cache\\"])
    } once that is fixed`
  )

/** A retry naming a state directory on a network share, as printableLine writes it on standard error. */
const shareRetry = (shell: "powershell" | "cmd") =>
  printableLine(commandLine(shell, ["xrio", "browser", "install", "--state-directory", "\\\\server\\share\\x y"]))

describe("UpdateCommand.commandLine", () => {
  it("writes a command for PowerShell, an install script's shell on Windows, with & before a quoted program", () => {
    const launcher = "C:\\Users\\Ana Mar\u00eda\\AppData\\Local\\Programs\\xrio\\bin\\xrio.exe"
    assert.strictEqual(
      commandLine("powershell", [launcher, "browser", "install", "--state-directory", "D:\\x y"]),
      "& 'C:\\Users\\Ana Mar\u00eda\\AppData\\Local\\Programs\\xrio\\bin\\xrio.exe' browser install "
        + "--state-directory 'D:\\x y'"
    )
    // A program that needs no quotes runs as it is.
    assert.strictEqual(
      commandLine("powershell", ["C:\\xrio\\bin\\xrio.exe", "stop"]),
      "C:\\xrio\\bin\\xrio.exe stop"
    )
    // Single quotes doubled, PowerShell's typographic ones too; a leading @ would splat, so it is quoted.
    assert.strictEqual(
      commandLine("powershell", ["xrio", "--browser-directory", "C:\\O'Brien\\O\u2019Hara", "@list"]),
      "xrio --browser-directory 'C:\\O''Brien\\O\u2019\u2019Hara' '@list'"
    )
  })

  it("writes a command for Command Prompt, any other install's shell on Windows, in double quotes", () => {
    assert.strictEqual(
      commandLine("cmd", ["C:\\Program Files\\nodejs\\xrio.cmd", "browser", "install", "--state-directory", "D:\\x y"]),
      "\"C:\\Program Files\\nodejs\\xrio.cmd\" browser install --state-directory \"D:\\x y\""
    )
  })

  it("writes a command for a POSIX shell off Windows, as before", () => {
    assert.strictEqual(
      commandLine("posix", ["/home/a b/.xrio/bin/xrio", "browser", "install", "--state-directory", "/tmp/it's"]),
      "'/home/a b/.xrio/bin/xrio' browser install --state-directory '/tmp/it'\\''s'"
    )
  })

  it("drops the backslashes a quoted word ends with on Windows, as the retry reads on standard error", () => {
    assert.strictEqual(
      failedStepRetry("powershell"),
      "saying why above: run in PowerShell xrio browser install --browser-directory 'D:\\Xrio Cache' once that is fixed"
    )
    assert.strictEqual(
      failedStepRetry("cmd"),
      "saying why above: run in Command Prompt xrio browser install --browser-directory \"D:\\Xrio Cache\" once that "
        + "is fixed"
    )
    // A word that needs no quotes reaches the program as it is.
    assert.strictEqual(
      commandLine("cmd", ["xrio", "--browser-directory", "D:\\cache\\"]),
      "xrio --browser-directory D:\\cache\\"
    )
  })

  it("writes a network share's leading backslashes as slashes on Windows, which the retry's renderer leaves alone", () => {
    assert.strictEqual(shareRetry("powershell"), "xrio browser install --state-directory '//server\\share\\x y'")
    assert.strictEqual(shareRetry("cmd"), "xrio browser install --state-directory \"//server\\share\\x y\"")
    // Unquoted, and given after an equals sign, the same.
    assert.strictEqual(
      printableLine(commandLine("cmd", ["xrio", "--state-directory=\\\\server\\share"])),
      "xrio --state-directory=//server\\share"
    )
    // A POSIX shell's word is as before.
    assert.strictEqual(
      commandLine("posix", ["xrio", "--state-directory", "\\\\server"]),
      "xrio --state-directory '\\\\server'"
    )
  })

  it("writes a quoted URL's trailing backslashes as slashes on Windows, where the URL parser reads it the same", () => {
    // The parser reads a backslash in an http URL's path as a slash, so the request is the same, and no \" is left.
    assert.strictEqual(
      printableLine(commandLine("cmd", ["xrio", "--release-list", "https://mirror.example.org/R&D\\"])),
      "xrio --release-list \"https://mirror.example.org/R&D/\""
    )
    assert.strictEqual(
      printableLine(commandLine("powershell", ["xrio", "--release-list=https://mirror.example.org/R&D\\\\"])),
      "xrio '--release-list=https://mirror.example.org/R&D//'"
    )
    // A backslash ending a query is the query's own, which a slash would change: the word is left as it is.
    assert.strictEqual(
      commandLine("cmd", ["xrio", "--release-list", "https://mirror.example.org/list?a=1&b=2\\"]),
      "xrio --release-list \"https://mirror.example.org/list?a=1&b=2\\\""
    )
  })

  it("names the shell a command is written for on Windows, and none elsewhere", () => {
    assert.strictEqual(runInShell("powershell"), "run in PowerShell")
    assert.strictEqual(runInShell("cmd"), "run in Command Prompt")
    assert.strictEqual(runInShell("posix"), "run")
  })

  it("takes PowerShell for an install script's install on Windows, Command Prompt for any other, POSIX elsewhere", () => {
    const exe = { _tag: "Script", launcher: "C:\\Xrio\\bin\\xrio.exe" }
    const cmd = { _tag: "Script", launcher: "C:\\Xrio\\bin\\xrio.cmd" }
    assert.strictEqual(shellFor(exe, "win32"), "powershell")
    assert.strictEqual(shellFor({ _tag: "Script", launcher: "C:\\Xrio\\bin\\XRIO.EXE" }, "win32"), "powershell")
    assert.strictEqual(shellFor(cmd, "win32"), "cmd")
    assert.strictEqual(shellFor({ _tag: "Global" }, "win32"), "cmd")
    assert.strictEqual(shellFor(undefined, "win32"), "cmd")
    assert.strictEqual(shellFor(exe, "linux"), "posix")
    assert.strictEqual(shellFor({ _tag: "Global" }, "darwin"), "posix")
  })

  it("writes a script install's xrio.cmd retry for Command Prompt, where an & in a word stays in it", () => {
    // PowerShell would pass a word with no space to the batch file unquoted, and cmd.exe would split it at the &.
    const cmd = { _tag: "Script", launcher: "C:\\Xrio\\bin\\xrio.cmd" }
    const shell = shellFor(cmd, "win32")
    assert.strictEqual(
      printableLine(
        `saying why above: ${runInShell(shell)} ${
          commandLine(shell, [cmd.launcher, "browser", "install", "--browser-directory", "D:\\R&D"])
        } once that is fixed`
      ),
      "saying why above: run in Command Prompt C:\\Xrio\\bin\\xrio.cmd browser install --browser-directory \"D:\\R&D\" "
        + "once that is fixed"
    )
  })
})
