// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll } from "vitest"
import { bundleSnapshot } from "../scripts/SnapshotBundle.ts"
import { bundleFileName, keyFor, nameOf, snapshotFolder } from "../src/StartupSnapshot.ts"

const packageFolder = fileURLToPath(new URL("..", import.meta.url))
const tripwire = fileURLToPath(new URL("./SnapshotTripwire.cjs", import.meta.url))
const launchProcess = fileURLToPath(new URL("./SnapshotLaunchProcess.ts", import.meta.url))
const { version } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))(
  readFileSync(join(packageFolder, "package.json"), "utf8")
)

/** A line the tripwire writes. */
const Read = Schema.fromJsonString(Schema.Struct({ read: Schema.String, line: Schema.Number }))

/** What the stand-in for the command's script writes of how it was started. */
const Started = Schema.fromJsonString(
  Schema.Struct({ args: Schema.Array(Schema.String), execArgv: Schema.Array(Schema.String) })
)

const root = mkdtempSync(join(tmpdir(), "xrio-snapshot-entry-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A package laid out as the build lays it out, with the snapshot's bundle alone in its dist/. */
const installed = join(root, "package")
const bundle = join(installed, "dist", bundleFileName)
/** The command's script, here a stand-in that writes what it was started with to `started` and exits 1. */
const script = join(installed, "dist", "main.js")
const started = join(root, "started.json")

beforeAll(async () => {
  if (process.platform === "win32") return
  mkdirSync(join(installed, "dist"), { recursive: true })
  writeFileSync(join(installed, "package.json"), readFileSync(join(packageFolder, "package.json")))
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs"\nwriteFileSync(${
      JSON.stringify(started)
    }, JSON.stringify({ args: process.argv.slice(2), execArgv: process.execArgv }))\nprocess.exit(1)\n`
  )
  await Effect.runPromise(bundleSnapshot(packageFolder, bundle).pipe(Effect.provide(NodeServices.layer)))
}, 120_000)

/**
 * The environment of a process the test starts: its own, with no setting of
 * xrio's or Node's own options, and a home and a folder for caches of the
 * test's, where the command keeps its compile cache.
 */
const environment = (extra: Record<string, string> = {}) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      !name.startsWith("XRIO_") && !name.startsWith("NODE_") && !name.startsWith("VITEST")
    )
  ),
  HOME: join(root, "home"),
  XDG_CACHE_HOME: join(root, "home", "cache"),
  ...extra
})

/** The bundle's region, the module it comes from, that line `line` of the bundle lies in. */
const moduleAt = (text: ReadonlyArray<string>, line: number): string => {
  for (let at = line - 1; at >= 0; at -= 1) {
    const region = /^\/\/#region (.*)$/.exec(text[at] ?? "")
    if (region !== null) return (region[1] ?? "").replace(/.*node_modules\/(?!\.pnpm)/, "").replace(/^(\.\.\/)+/, "")
  }
  return "(no module)"
}

/**
 * Each read the bundle makes as it loads of what a snapshot keeps as it was
 * built, with why it is kept so:
 * - the package's manifest, for its version and its range of Node releases:
 *   a snapshot is built for one version, and the bundle, which a reinstall
 *   writes again, is part of its key;
 * - NODE_DEBUG, which semver reads each time its debug is called, as
 *   patched: the calls its own patterns make as it loads are logged only as
 *   the snapshot is built, and never where NODE_DEBUG names no semver.
 */
const kept = [
  "src/NodeRelease.ts: require(\"../package.json\")",
  "src/Version.ts: require(\"../package.json\")",
  "semver/internal/debug.js: process.env.NODE_DEBUG"
]

// Windows has no execve, so `xrio` starts from no snapshot there, and builds none.
describe.skipIf(process.platform === "win32")("the startup snapshot's entry", () => {
  it("reads nothing as it loads that a snapshot would keep as it was built, but what it may", () => {
    const ran = spawnSync(process.execPath, ["--require", tripwire, bundle], {
      encoding: "utf8",
      timeout: 60_000,
      env: environment()
    })
    assert.strictEqual(ran.status, 0, ran.stderr)
    const text = readFileSync(bundle, "utf8").split("\n")
    const reads = ran.stderr.split("\n").filter((line) => line.startsWith("{")).map((line) => {
      const { line: at, read } = Schema.decodeUnknownSync(Read)(line)
      return `${moduleAt(text, at)}: ${read}`
    })
    assert.deepStrictEqual([...new Set(reads)].toSorted(), kept.toSorted())
  }, 60_000)

  it("builds into a snapshot that runs the command, and starts an Engine from the script, not the snapshot", () => {
    const blob = join(root, "entry.blob")
    const built = spawnSync(process.execPath, ["--snapshot-blob", blob, "--build-snapshot", bundle], {
      cwd: join(installed, "dist"),
      encoding: "utf8",
      timeout: 120_000,
      env: environment()
    })
    assert.strictEqual(built.status, 0, built.stderr)
    const ran = spawnSync(process.execPath, ["--snapshot-blob", blob, script, "--version"], {
      encoding: "utf8",
      timeout: 60_000,
      env: environment()
    })
    assert.strictEqual(ran.status, 0, ran.stderr)
    assert.strictEqual(ran.stdout.trim(), `xrio v${version}`)

    // NODE_DEBUG is read as the command runs, not as the snapshot was built: semver logs its comparisons of the
    // command's own Node release with the package's range.
    const debugged = spawnSync(process.execPath, ["--snapshot-blob", blob, script, "--version"], {
      encoding: "utf8",
      timeout: 60_000,
      env: environment({ NODE_DEBUG: "semver" })
    })
    assert.strictEqual(debugged.status, 0, debugged.stderr)
    assert.include(debugged.stderr, "SEMVER ")

    // A Search with no Engine running starts one, as `xrio serve` of the script the command was started with: the
    // stand-in, which ends, so that the Search ends too. Node runs it with none of the snapshot's options.
    const state = join(root, "state")
    const searched = spawnSync(process.execPath, ["--snapshot-blob", blob, script, "search", "rivers"], {
      encoding: "utf8",
      timeout: 60_000,
      env: environment({
        XRIO_STATE_DIRECTORY: state,
        XRIO_BROWSER_PATH: process.execPath,
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "home", "config"),
        XDG_CACHE_HOME: join(root, "home", "cache")
      })
    })
    assert.notStrictEqual(searched.status, 0, searched.stdout)
    assert.isTrue(existsSync(started), searched.stderr)
    const { args, execArgv } = Schema.decodeUnknownSync(Started)(readFileSync(started, "utf8"))
    assert.strictEqual(args[0], "serve")
    assert.deepStrictEqual(execArgv, [])
  }, 180_000)

  it("is built by a first command's start, and a later command starts from it", () => {
    const cache = join(root, "launch-cache")
    const env = environment({ HOME: join(root, "launch-home"), XDG_CACHE_HOME: cache })
    const launch = (...args: ReadonlyArray<string>) =>
      spawnSync(process.execPath, [launchProcess, installed, ...args], { encoding: "utf8", timeout: 60_000, env })
    const first = launch("--version")
    assert.strictEqual(first.stdout, "as before\n", first.stderr)
    const folder = snapshotFolder(process.platform, env, () => env.HOME) ?? assert.fail("no snapshots' folder")
    const key = keyFor(installed, { version: process.version, arch: process.arch, execPath: process.execPath })
    const name = nameOf(key ?? assert.fail("no key"))
    const deadline = Date.now() + 120_000
    while (!existsSync(join(folder, `${name}.json`))) {
      assert.isFalse(
        existsSync(join(folder, `${name}.failed`)),
        existsSync(join(folder, `${name}.log`)) ? readFileSync(join(folder, `${name}.log`), "utf8") : "no log"
      )
      assert.isBelow(Date.now(), deadline, "no snapshot was built in time")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
    }
    // The blob readable by its user alone, as the folder it is in is.
    assert.strictEqual(statSync(join(folder, `${name}.blob`)).mode & 0o777, 0o600)
    const later = launch("--version")
    assert.strictEqual(later.status, 0, later.stderr)
    assert.strictEqual(later.stdout.trim(), `xrio v${version}`)

    // With Node's options in NODE_OPTIONS, which `execArgv` leaves out, the command runs as before, so that a
    // preload they name runs once, not again in the snapshot's process.
    const preload = join(root, "preload.cjs")
    const preloaded = join(root, "preloaded.txt")
    writeFileSync(preload, `require("node:fs").appendFileSync(${JSON.stringify(preloaded)}, "loaded\\n")\n`)
    const withOptions = spawnSync(process.execPath, [launchProcess, installed, "--version"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...env, NODE_OPTIONS: `--require ${preload}` }
    })
    assert.strictEqual(withOptions.stdout, "as before\n", withOptions.stderr)
    assert.strictEqual(readFileSync(preloaded, "utf8"), "loaded\n")
  }, 180_000)
})
