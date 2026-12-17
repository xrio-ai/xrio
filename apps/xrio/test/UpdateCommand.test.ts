// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { listen } from "@xrio-ai/engine/test/Servers"
import { Effect, FileSystem, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { join } from "node:path"
import { stoppedLine } from "../src/EngineLines.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineUnavailable, packageNotUpdated, usageError } from "../src/ExitCode.ts"
import type { Tools } from "../src/Installation.ts"
import * as PinnedBuild from "../src/PinnedBuild.ts"
import { stamped } from "../src/SkillCommand.ts"
import { engineAnswer, standIn } from "./HeldEngine.ts"
import { xrio } from "./Xrio.ts"

/** The folders below an npm prefix that hold its packages, as npm places them on this system. */
const packagesBelow = process.platform === "win32" ? ["node_modules"] : ["lib", "node_modules"]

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
 * The text of a stand-in for the `xrio` command of a release: it writes
 * each command line it is given, as JSON, to the file `log`, says what it
 * ran on standard output and on standard error, and exits with the code the
 * file `codes`, beside `log`, gives for its first two words, 0 where it gives
 * none.
 */
const xrioStandIn = (log: string) =>
  `const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n")
const codesFile = path.join(path.dirname(${JSON.stringify(log)}), "codes.json")
const codes = fs.existsSync(codesFile) ? JSON.parse(fs.readFileSync(codesFile, "utf8")) : {}
process.stdout.write("stand-in ran " + args.slice(0, 2).join(" ") + "\\n")
process.stderr.write("stand-in said something on standard error\\n")
process.exit(codes[args.slice(0, 2).join(" ")] ?? 0)
`

/**
 * The text of a stand-in for npm's `npm-cli.js`: it writes each command
 * line it is given, as JSON, to `calls.jsonl` beside it; gives the global
 * prefix `npm.json` beside it names for `prefix --global`; and for
 * `install`, refuses as npm refuses a folder this user may not write in
 * where `npm.json` says to, or else puts a package of the version asked for
 * in the prefix it is given, or the global one, whose command is a stand-in
 * that writes to `xrio-calls.jsonl` beside it (`xrioStandIn`).
 */
const npmStandIn = `const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify(args) + "\\n")
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "npm.json"), "utf8"))
if (args[0] === "prefix") {
  process.stdout.write(config.globalPrefix + "\\n")
  process.exit(0)
}
if (args[0] === "install") {
  if (config.refuse) {
    process.stderr.write("npm error code EACCES\\nnpm error syscall mkdir\\nnpm error Error: EACCES: permission denied\\n")
    process.exit(243)
  }
  const at = args.indexOf("--prefix")
  const prefix = at === -1 ? config.globalPrefix : args[at + 1]
  const version = args[args.length - 1].split("@")[1]
  const root = path.join(prefix, ...${JSON.stringify(packagesBelow)}, "xrio-ai")
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, "dist"), { recursive: true })
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "xrio-ai", version, bin: { xrio: "dist/main.js" } }))
  fs.copyFileSync(path.join(__dirname, "xrio-stand-in.cjs"), path.join(root, "dist", "main.js"))
  process.exit(0)
}
process.exit(1)
`

/** The lines of JSON in `file`, each a command line a stand-in was given, or none where there is no file. */
const callsIn = (file: string): ReadonlyArray<ReadonlyArray<string>> => {
  try {
    return readFileSync(file, "utf8").trim().split("\n").filter((line) => line !== "").map((line) =>
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(line)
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
  execFileSync("tar", ["-czf", file, "-C", source, "package"])
  return readFileSync(file)
}

/** npm's integrity of `bytes`: their SHA-512, in base64, after `sha512-`. */
const integrityOf = (bytes: Uint8Array) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`

/**
 * A stand-in npm registry on 127.0.0.1, closed with the scope: it gives
 * `version` as `xrio-ai`'s latest release, whose package holds `pin`, at
 * the integrity `integrity` gives, the package's own by default. Gives its
 * address and the paths it was asked for.
 */
const standInRegistry = (
  folder: string,
  version: string,
  pin: PinnedBuild.PinnedBuild | undefined,
  options: { readonly integrity?: (bytes: Uint8Array) => string } = {}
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
    return { address: `http://127.0.0.1:${port}/`, asked }
  })

/** How the installed release was installed, in a test's own folders. */
type Layout = "script" | "global" | "checkout"

/**
 * An install of `xrio-ai` 0.2.0, pinning Xrio Browser 159.0.8154.59, in
 * `folder`, as `layout` makes it: by the install script, into `xrio-home`,
 * with its npm prefix `xrio-home/npm` and its command `xrio-home/bin/xrio`;
 * by npm's global install, into the prefix `global`; or as a checkout of the
 * source. With the stand-ins of npm and of the new release's command, and a
 * home folder of its own, where `skillFor` names the tools it holds a skill
 * file `xrio skill install` wrote for.
 */
const installed = (folder: string, layout: Layout, npm: { readonly refuse?: boolean } = {}) => {
  const tools = join(folder, "tools")
  mkdirSync(tools, { recursive: true })
  const globalPrefix = join(folder, "global")
  const scriptFolder = join(folder, "xrio-home")
  const prefix = layout === "script" ? join(scriptFolder, "npm") : globalPrefix
  const packageRoot = layout === "checkout"
    ? join(folder, "checkout", "apps", "xrio")
    : join(prefix, ...packagesBelow, "xrio-ai")
  mkdirSync(join(packageRoot, "dist"), { recursive: true })
  mkdirSync(globalPrefix, { recursive: true })
  writeFileSync(
    join(packageRoot, "package.json"),
    JSON.stringify({ name: "xrio-ai", version: "0.2.0", bin: { xrio: "dist/main.js" } })
  )
  const xrioLog = join(tools, "xrio-calls.jsonl")
  writeFileSync(join(tools, "xrio-stand-in.cjs"), xrioStandIn(xrioLog))
  writeFileSync(join(packageRoot, "dist", "main.js"), xrioStandIn(xrioLog))
  if (layout === "script") {
    mkdirSync(join(scriptFolder, "bin"), { recursive: true })
    writeFileSync(join(scriptFolder, "bin", "xrio"), "#!/bin/sh\n")
  }
  writeFileSync(join(tools, "npm-cli.cjs"), npmStandIn)
  writeFileSync(join(tools, "npm.json"), JSON.stringify({ globalPrefix: realpathSync(globalPrefix), ...npm }))
  const pinFile = join(folder, "pinned-build.json")
  writeFileSync(pinFile, JSON.stringify(pinOf("159.0.8154.59")))
  const home = join(folder, "home")
  mkdirSync(home, { recursive: true })
  const updateTools: Tools = { packageRoot, node: process.execPath, npm: join(tools, "npm-cli.cjs") }
  return {
    prefix: realpathSync(prefix),
    home,
    pinFile,
    updateTools,
    npmCalls: () => callsIn(join(tools, "calls.jsonl")),
    xrioCalls: () => callsIn(xrioLog),
    exitCodes: (codes: Record<string, number>) => writeFileSync(join(tools, "codes.json"), JSON.stringify(codes))
  }
}

/** Runs `xrio update` with `args` against the registry at `registry` and the install `at`, in its own home folder. */
const update = (
  args: ReadonlyArray<string>,
  registry: string,
  at: ReturnType<typeof installed>,
  env: Readonly<Record<string, string | undefined>> = {}
) =>
  xrio(["update", ...args], {
    registry,
    updateTools: at.updateTools,
    pinFile: at.pinFile,
    place: { home: at.home, workingDirectory: at.home, platform: process.platform },
    env: { CLAUDE_CONFIG_DIR: undefined, ...env }
  })

/** The npm command line that installs `version` into the install script's `prefix`. */
const scriptInstall = (prefix: string, version: string) => [
  "install",
  "--global",
  "--prefix",
  prefix,
  "--no-fund",
  "--no-audit",
  "--no-update-notifier",
  "--loglevel=error",
  `xrio-ai@${version}`
]

/** The npm command line that installs `version` globally. */
const globalInstall = (version: string) => [
  "install",
  "--global",
  "--no-fund",
  "--no-audit",
  "--no-update-notifier",
  "--loglevel=error",
  `xrio-ai@${version}`
]

/** Each test's own folder, removed with its scope. */
const scratch = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped())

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
      assert.deepStrictEqual(at.npmCalls(), [])
      assert.deepStrictEqual(at.xrioCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("updates an install script's install into its prefix, then installs the browser the new release pins", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update(["--state-directory", join(folder, "no-engine")], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(registry.asked, ["/xrio-ai/latest", "/xrio-ai/-/xrio-ai-0.3.0.tgz"])
      // The install script's prefix, on the Node xrio runs on; npm is not asked for its global prefix.
      assert.deepStrictEqual(at.npmCalls(), [scriptInstall(at.prefix, "0.3.0")])
      // The new release's own command installs the browser, with the settings' flags xrio update was given.
      assert.deepStrictEqual(at.xrioCalls(), [["browser", "install", "--state-directory", join(folder, "no-engine")]])
      assert.include(ran.stdout, "stand-in ran browser install")
      assert.include(ran.stderr, "stand-in said something on standard error")
      assert.include(
        ran.stdout,
        "Updated xrio from 0.2.0 to 0.3.0, and Xrio Browser to 160.0.8200.10, the build it pins"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("updates a global npm install with npm install --global, and writes again a skill file it wrote", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "global")
      // A skill file for Codex as xrio skill install wrote it, and one for Claude Code changed since, which is left.
      const codex = join(at.home, ".agents", "skills", "xrio")
      const claude = join(at.home, ".claude", "skills", "xrio")
      mkdirSync(codex, { recursive: true })
      mkdirSync(claude, { recursive: true })
      const written = stamped("---\nname: xrio\nmetadata:\n  written-by: xrio skill install\n---\nUse xrio.\n")
      writeFileSync(join(codex, "SKILL.md"), written)
      writeFileSync(join(claude, "SKILL.md"), `${written}A line of the user's own.\n`)
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      // Asked for its global prefix, which holds the package, then installed there.
      assert.deepStrictEqual(at.npmCalls(), [["prefix", "--global"], globalInstall("0.3.0")])
      assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"], ["skill", "install", "--tool", "codex"]])
      assert.include(
        ran.stdout,
        "Updated xrio from 0.2.0 to 0.3.0, and Xrio Browser to 160.0.8200.10, the build it pins, with the skill file "
          + "for codex"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("changes nothing for an install it cannot tell, and says the command to run", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "checkout")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      assert.include(ran.stderr, "xrio cannot tell how it was installed")
      assert.include(
        ran.stderr,
        "Nothing was changed: update it the way it was installed, as with npm install --global xrio-ai@0.3.0, then run xrio browser install"
      )
      assert.deepStrictEqual(at.npmCalls(), [])
      assert.deepStrictEqual(at.xrioCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("says the command to run where npm is refused for permission, and installs no browser", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "global", { refuse: true })
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      assert.include(ran.stderr, "npm needs privileges this user lacks to install xrio-ai@0.3.0")
      assert.include(
        ran.stderr,
        "npm install --global --no-fund --no-audit --no-update-notifier --loglevel=error xrio-ai@0.3.0 && xrio browser install"
      )
      assert.notInclude(ran.stderr, "sudo")
      assert.deepStrictEqual(at.npmCalls(), [["prefix", "--global"], globalInstall("0.3.0")])
      assert.deepStrictEqual(at.xrioCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("stops the Engine running on the state directory before npm installs, and says so", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const directory = join(folder, "state")
      mkdirSync(directory, { mode: 0o700 })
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
      assert.deepStrictEqual(at.npmCalls(), [scriptInstall(at.prefix, "0.3.0")])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("updates nothing where the Engine cannot be stopped, and says why", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const directory = join(folder, "state")
      mkdirSync(directory, { mode: 0o700 })
      const at = installed(folder, "script")
      // An Engine that proves itself and refuses to stop.
      yield* standIn(directory, (asked) =>
        asked.url === "/v1/engine/stop" ? { status: 403, body: "{}" } : engineAnswer(asked))
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at, { XRIO_STATE_DIRECTORY: directory })
      assert.strictEqual(ran.code, engineUnavailable)
      assert.include(ran.stderr, "was sent and refused")
      assert.include(ran.stderr, "Nothing was updated")
      assert.deepStrictEqual(at.npmCalls(), [])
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
      assert.deepStrictEqual(at.npmCalls(), [])
      assert.deepStrictEqual(at.xrioCalls(), [])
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
      assert.deepStrictEqual(at.npmCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --json, writes what it did in the envelope, and the new release's output on standard error", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update(["--json"], registry.address, at)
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
        skillFiles: []
      })
      assert.include(ran.stderr, "stand-in ran browser install")
      // `--json` is xrio update's own: the browser's install is given none of its flags.
      assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"]])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --json, writes an error it ends with as JSON", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "checkout")
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update(["--json"], registry.address, at)
      assert.strictEqual(ran.code, packageNotUpdated)
      const written = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
        error: Schema.Struct({ type: Schema.String, message: Schema.String })
      })))(ran.stdout.trim())
      assert.include(written.error.message, "xrio cannot tell how it was installed")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --browser-only, runs this release's xrio browser install alone, reading no registry", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      // No registry listens: one read would fail the command.
      const ran = yield* update(["--browser-only"], "http://127.0.0.1:1/", at)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(at.xrioCalls(), [["browser", "install"]])
      assert.deepStrictEqual(at.npmCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("ends with the code of the new release's browser install where it fails, the package updated", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      at.exitCodes({ "browser install": 1 })
      const registry = yield* standInRegistry(folder, "0.3.0", pinOf("160.0.8200.10"))
      const ran = yield* update([], registry.address, at)
      assert.strictEqual(ran.code, 1)
      assert.include(
        ran.stderr,
        "xrio was updated from 0.2.0 to 0.3.0, but xrio browser install exited with code 1, saying why above: run "
          + "xrio browser install once that is fixed"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses --check with --browser-only", () =>
    Effect.gen(function*() {
      const folder = yield* scratch
      const at = installed(folder, "script")
      const ran = yield* update(["--check", "--browser-only"], "http://127.0.0.1:1/", at)
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "--check and --browser-only cannot be given together: give one")
      assert.deepStrictEqual(at.xrioCalls(), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
