// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"
import {
  builderFileName,
  builtPackageFolder,
  bundleFileName,
  keyFor,
  type Launch,
  type Manifest,
  nameOf,
  runsServe,
  snapshotFolder,
  type SnapshotKey,
  staleLockMs,
  start
} from "../src/StartupSnapshot.ts"

const root = mkdtempSync(join(tmpdir(), "xrio-startup-snapshot-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const node = { version: "v26.13.1", arch: "x64", execPath: "/opt/node/bin/node" }

/** A package as installed, at `version`, with a bundle, in a folder of its own, and a home with a cache folder. */
const installed = (name: string, version = "0.1.1") => {
  const place = join(root, name)
  const packageFolder = join(place, "package")
  mkdirSync(join(packageFolder, "dist"), { recursive: true })
  writeFileSync(join(packageFolder, "package.json"), JSON.stringify({ name: "xrio-ai", version }))
  writeFileSync(join(packageFolder, "dist", bundleFileName), "// the snapshot's bundle\n")
  const env = { HOME: join(place, "home"), XDG_CACHE_HOME: join(place, "cache") }
  return { packageFolder, env, script: join(packageFolder, "dist", "main.js") }
}

type Installed = ReturnType<typeof installed>

/** What `start` did: the process it replaced itself with, and the builds it started. */
interface Done {
  readonly execs: Array<ReadonlyArray<string>>
  readonly builds: Array<ReadonlyArray<string>>
}

/** Runs `start` for `place`'s package with the command line `args`, and `over` over the launch; gives what it did. */
const run = (place: Installed, args: ReadonlyArray<string>, over: Partial<Launch> = {}): Done => {
  const done: Done = { execs: [], builds: [] }
  start({
    platform: "linux",
    env: place.env,
    home: () => place.env.HOME,
    node,
    execArgv: [],
    argv: [node.execPath, place.script, ...args],
    packageFolder: place.packageFolder,
    execve: (file, execArgs) => {
      done.execs.push([file, ...execArgs.slice(1)])
    },
    startBuild: (buildArgs) => {
      done.builds.push(buildArgs)
    },
    now: Date.now,
    ...over
  })
  return done
}

/** The snapshots' folder of `place`. */
const folderOf = (place: Installed) =>
  snapshotFolder("linux", place.env, () => place.env.HOME) ?? assert.fail("no snapshots' folder")

/** The key of `place`'s package on the test's Node. */
const keyOf = (place: Installed): SnapshotKey => keyFor(place.packageFolder, node) ?? assert.fail("no key")

/**
 * Places a snapshot for `key` in `place`'s folder, as a build places one, its
 * manifest naming `named`, `key` itself unless another is given; gives its blob.
 */
const placed = (place: Installed, key: SnapshotKey, named: SnapshotKey = key): string => {
  const folder = folderOf(place)
  mkdirSync(folder, { recursive: true })
  const blob = join(folder, `${nameOf(key)}.blob`)
  writeFileSync(blob, "a snapshot")
  const found = statSync(blob)
  const manifest: Manifest = { key: named, blob: { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino } }
  writeFileSync(join(folder, `${nameOf(key)}.json`), JSON.stringify(manifest))
  return blob
}

/**
 * Whether the tests run on Windows, where `xrio` starts from no snapshot:
 * the cases that lay a package and its snapshots out in this system's
 * folders as a Linux system's, which a Windows host's paths are not, are
 * skipped there.
 */
const windowsHost = process.platform === "win32"

describe("the startup snapshot's launch", () => {
  it.skipIf(windowsHost)("runs a first command as before, and starts the build of its key's snapshot", () => {
    const place = installed("first")
    const done = run(place, ["search", "rivers"])
    assert.deepStrictEqual(done.execs, [])
    assert.deepStrictEqual(done.builds, [[
      join(place.packageFolder, "dist", builderFileName),
      folderOf(place),
      JSON.stringify(keyOf(place)),
      place.script
    ]])
  })

  it.skipIf(windowsHost)(
    "starts the next from a snapshot of its key, with the script and arguments it was given",
    () => {
      const place = installed("ready")
      const blob = placed(place, keyOf(place))
      const done = run(place, ["search", "rivers", "--json"])
      assert.deepStrictEqual(done.execs, [[
        node.execPath,
        "--snapshot-blob",
        blob,
        place.script,
        "search",
        "rivers",
        "--json"
      ]])
      assert.deepStrictEqual(done.builds, [])
    }
  )

  it.skipIf(windowsHost)(
    "takes no snapshot of another key, as of another release of the package, and builds its own",
    () => {
      const place = installed("stale", "0.1.2")
      // A manifest of the older release's key, under the newer's name, as two keys of one name would leave.
      placed(place, keyOf(place), { ...keyOf(place), version: "0.1.1" })
      const done = run(place, ["--version"])
      assert.deepStrictEqual(done.execs, [])
      assert.lengthOf(done.builds, 1)
      // A key of each of its parts.
      const key = keyOf(place)
      const keys = [
        key,
        { ...key, node: "v24.22.1" },
        { ...key, arch: "arm64" },
        { ...key, execPath: "/usr/local/bin/node" },
        { ...key, version: "0.1.1" },
        { ...key, bundle: { ...key.bundle, size: key.bundle.size + 1 } }
      ]
      assert.strictEqual(new Set(keys.map(nameOf)).size, keys.length)
    }
  )

  it.skipIf(windowsHost)(
    "takes no blob changed since its build placed it, cut short, replaced or written over, and builds it again",
    () => {
      const changes: ReadonlyArray<readonly [string, (blob: string) => void]> = [
        ["cut short", (blob) => writeFileSync(blob, "a snap")],
        ["replaced", (blob) => {
          rmSync(blob)
          writeFileSync(blob, "a snapshot")
        }],
        ["written over", (blob) => utimesSync(blob, new Date(), new Date(Date.now() + 60_000))],
        ["removed", (blob) => rmSync(blob)]
      ]
      for (const [what, change] of changes) {
        const place = installed(`changed-${what.replaceAll(" ", "-")}`)
        change(placed(place, keyOf(place)))
        const done = run(place, ["--version"])
        assert.deepStrictEqual(done.execs, [], what)
        assert.lengthOf(done.builds, 1, what)
      }
    }
  )

  it.skipIf(windowsHost)("takes no manifest it cannot read", () => {
    for (const text of ["", "{", "null", JSON.stringify({ key: "no key" })]) {
      const place = installed(`manifest-${text.length}-${text.charCodeAt(0) || 0}`)
      placed(place, keyOf(place))
      writeFileSync(join(folderOf(place), `${nameOf(keyOf(place))}.json`), text)
      assert.deepStrictEqual(run(place, ["--version"]).execs, [], text)
    }
  })

  it.skipIf(windowsHost)(
    "starts no build for a key whose build failed, and none while another holds its fresh lock",
    () => {
      const failed = installed("failed")
      mkdirSync(folderOf(failed), { recursive: true })
      writeFileSync(join(folderOf(failed), `${nameOf(keyOf(failed))}.failed`), "the build ended with 1\n")
      assert.deepStrictEqual(run(failed, ["--version"]), { execs: [], builds: [] })

      const held = installed("held")
      mkdirSync(folderOf(held), { recursive: true })
      const lock = join(folderOf(held), `${nameOf(keyOf(held))}.lock`)
      writeFileSync(lock, "")
      assert.deepStrictEqual(run(held, ["--version"]), { execs: [], builds: [] })
      // One held past its time is a stopped build's.
      const stale = new Date(Date.now() - staleLockMs - 1000)
      utimesSync(lock, stale, stale)
      assert.lengthOf(run(held, ["--version"]).builds, 1)
    }
  )

  it.skipIf(windowsHost)(
    "does nothing on Windows, for xrio serve, with Node's own options, without execve or from the source",
    () => {
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, Partial<Launch>]> = [
        ["windows", ["--version"], { platform: "win32" }],
        ["serve", ["serve", "--log-file", "engine.log"], {}],
        ["options", ["--version"], { execArgv: ["--max-old-space-size=4096"] }],
        ["no-execve", ["--version"], { execve: undefined }],
        ["source", ["--version"], { packageFolder: undefined }]
      ]
      for (const [name, args, over] of cases) {
        const place = installed(`nothing-${name}`)
        placed(place, keyOf(place))
        assert.deepStrictEqual(run(place, args, over), { execs: [], builds: [] }, name)
      }
      // On Windows, nothing is made either.
      const windows = installed("windows-untouched")
      run(windows, ["--version"], { platform: "win32" })
      assert.throws(() => statSync(join(windows.env.XDG_CACHE_HOME, "xrio")))
    }
  )

  it.skipIf(windowsHost)(
    "runs the command as before where its snapshots' folder cannot be made, or execve fails",
    () => {
      const blocked = installed("blocked")
      mkdirSync(join(blocked.env.XDG_CACHE_HOME, "xrio"), { recursive: true })
      writeFileSync(join(blocked.env.XDG_CACHE_HOME, "xrio", "startup-snapshot"), "a file, not a folder")
      assert.deepStrictEqual(run(blocked, ["--version"]), { execs: [], builds: [] })

      const refused = installed("refused")
      placed(refused, keyOf(refused))
      assert.doesNotThrow(() =>
        run(refused, ["--version"], {
          execve: () => {
            throw new Error("EACCES")
          }
        })
      )
    }
  )

  it("takes the package's folder from a module in its dist/ alone", () => {
    assert.strictEqual(builtPackageFolder(join("/opt", "xrio-ai", "dist")), join("/opt", "xrio-ai"))
    assert.isUndefined(builtPackageFolder(join("/home", "someone", "xrio", "apps", "xrio", "src")))
  })

  it("keeps its snapshots beside the compile cache, and none on Windows", () => {
    assert.strictEqual(
      snapshotFolder("linux", { XDG_CACHE_HOME: "/var/cache/someone" }, () => undefined),
      "/var/cache/someone/xrio/startup-snapshot"
    )
    assert.strictEqual(
      snapshotFolder("darwin", {}, () => "/Users/someone"),
      "/Users/someone/Library/Caches/xrio/startup-snapshot"
    )
    assert.isUndefined(snapshotFolder("win32", { LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" }, () => undefined))
  })

  it.skipIf(windowsHost)("runs xrio serve as before, and starts a search for the word serve from the snapshot", () => {
    for (const args of [["serve"], ["serve", "--log-file", "engine.log"], ["--log-level", "debug", "serve"]]) {
      const place = installed(`serve-${args.length}`)
      placed(place, keyOf(place))
      assert.deepStrictEqual(run(place, args), { execs: [], builds: [] }, args.join(" "))
    }
    for (
      const args of [["search", "serve"], ["search", "how", "to", "serve", "--json"], [
        "--log-level",
        "debug",
        "search",
        "serve"
      ]]
    ) {
      const place = installed(`search-serve-${args.length}`)
      const blob = placed(place, keyOf(place))
      assert.deepStrictEqual(run(place, args).execs, [[node.execPath, "--snapshot-blob", blob, place.script, ...args]])
    }
  })

  it("reads serve as the subcommand only before any other subcommand's name", () => {
    assert.isTrue(runsServe(["serve"]))
    assert.isTrue(runsServe(["--log-level", "debug", "serve", "--port", "8080"]))
    assert.isTrue(runsServe(["-h", "serve"]))
    assert.isFalse(runsServe(["--log-level=debug", "search", "serve"]))
    assert.isFalse(runsServe(["search", "serve"]))
    assert.isFalse(runsServe(["fetch", "https://example.com/serve"]))
    assert.isFalse(runsServe(["--", "serve"]))
    assert.isFalse(runsServe([]))
  })
})

/**
 * A stand-in for Node, as a build runs it, named in the key as its Node
 * program: for `--build-snapshot`, or for the snapshot's first run, as
 * `STAND_IN_STOPS` names, it writes the start of a blob where it was told
 * to, then kills the build that ran it, as a build stopped midway is; for
 * `fail`, it ends with 1 at once. Otherwise it writes a version.
 */
const standIn = join(root, "stand-in-node.mjs")
writeFileSync(
  standIn,
  [
    `#!${process.execPath}`,
    `import { writeFileSync } from "node:fs"`,
    `const at = process.argv.indexOf("--snapshot-blob")`,
    `const building = process.argv.includes("--build-snapshot")`,
    `const stops = process.env.STAND_IN_STOPS`,
    `if (stops === "fail") process.exit(1)`,
    `if (at !== -1 && building) writeFileSync(process.argv[at + 1], "the start of a snapshot")`,
    `if ((stops === "build" && building) || (stops === "first run" && !building)) process.kill(process.ppid, "SIGKILL")`,
    `process.stdout.write("xrio v0.1.1\\n")`
  ].join("\n") + "\n",
  { mode: 0o755 }
)

const builder = fileURLToPath(new URL("../src/SnapshotBuild.ts", import.meta.url))

describe("the startup snapshot's build", () => {
  it.skipIf(windowsHost)(
    "leaves no blob a command takes when it is stopped midway, and the next build removes what it left",
    () => {
      const standInNode = { ...node, execPath: standIn }
      for (const stops of ["build", "first run"]) {
        const place = installed(`stopped-${stops.replaceAll(" ", "-")}`)
        const folder = folderOf(place)
        mkdirSync(folder, { recursive: true })
        const key = keyFor(place.packageFolder, standInNode) ?? assert.fail("no key")
        const name = nameOf(key)
        const built = spawnSync(process.execPath, [builder, folder, JSON.stringify(key), place.script], {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, STAND_IN_STOPS: stops }
        })
        assert.strictEqual(built.signal, "SIGKILL", `${stops}: ${built.stdout}${built.stderr}`)
        // What it made is under names of its own, which no command reads.
        assert.isFalse(existsSync(join(folder, `${name}.blob`)), stops)
        assert.isFalse(existsSync(join(folder, `${name}.json`)), stops)
        assert.isNotEmpty(readdirSync(folder).filter((entry) => entry.endsWith(".partial")), stops)
        const later = (over: Partial<Launch> = {}) => run(place, ["search", "rivers"], { node: standInNode, ...over })
        assert.deepStrictEqual(later(), { execs: [], builds: [] }, `${stops}: the stopped build's lock is fresh`)
        // Once its lock is stale, the next command starts a build, which removes what the stopped one left.
        const stale = new Date(Date.now() - staleLockMs - 1000)
        utimesSync(join(folder, `${name}.lock`), stale, stale)
        assert.lengthOf(later().builds, 1, stops)
        const again = spawnSync(process.execPath, [builder, folder, JSON.stringify(key), place.script], {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, STAND_IN_STOPS: "fail" }
        })
        assert.strictEqual(again.status, 1, again.stdout)
        assert.deepStrictEqual(readdirSync(folder).filter((entry) => entry.endsWith(".partial")), [], stops)
        assert.isTrue(existsSync(join(folder, `${name}.failed`)), stops)
        assert.deepStrictEqual(later(), { execs: [], builds: [] }, `${stops}: the failed build is not tried again`)
      }
    },
    60_000
  )
})
