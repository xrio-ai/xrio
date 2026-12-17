// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"
import { compileCacheFolder } from "../src/CompileCache.ts"
import {
  builderFileName,
  builtPackageFolder,
  bundleFileName,
  closedOwnXrioFolder,
  keyFor,
  type Launch,
  madeProtectedFolder,
  type Manifest,
  nameOf,
  protectedFolder,
  runsServe,
  snapshotFolder,
  type SnapshotKey,
  staleLockMs,
  start
} from "../src/StartupSnapshot.ts"

// By its path with no link in it, as the launch names its folders: on macOS the temporary folder is under `/var`,
// a link to `/private/var`.
const root = realpathSync(mkdtempSync(join(tmpdir(), "xrio-startup-snapshot-")))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const node = { version: "v26.13.1", arch: "x64", execPath: "/opt/node/bin/node" }

/**
 * A package as installed, at `version`, with a bundle, in a folder of its
 * own, and a home with a cache folder, each folder writable by its user
 * alone, whatever the umask, so that the snapshots' folder's path is
 * protected (`protectedFolder`).
 */
const installed = (name: string, version = "0.1.1") => {
  const place = join(root, name)
  const packageFolder = join(place, "package")
  for (const folder of [place, packageFolder, join(packageFolder, "dist")]) {
    mkdirSync(folder, { recursive: true })
    chmodSync(folder, 0o700)
  }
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
    uid: process.getuid?.(),
    closeOwnXrio: closedOwnXrioFolder,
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
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const blob = join(folder, `${nameOf(key)}.blob`)
  writeFileSync(blob, "a snapshot", { mode: 0o600 })
  const found = statSync(blob)
  const manifest: Manifest = { key: named, blob: { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino } }
  writeFileSync(join(folder, `${nameOf(key)}.json`), JSON.stringify(manifest), { mode: 0o600 })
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
          writeFileSync(blob, "a snapshot", { mode: 0o600 })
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
      writeFileSync(join(folderOf(place), `${nameOf(keyOf(place))}.json`), text, { mode: 0o600 })
      assert.deepStrictEqual(run(place, ["--version"]).execs, [], text)
    }
  })

  it.skipIf(windowsHost)(
    "starts no build for a key whose build failed, and none while another holds its fresh lock",
    () => {
      const failed = installed("failed")
      mkdirSync(folderOf(failed), { recursive: true, mode: 0o700 })
      writeFileSync(join(folderOf(failed), `${nameOf(keyOf(failed))}.failed`), "the build ended with 1\n")
      assert.deepStrictEqual(run(failed, ["--version"]), { execs: [], builds: [] })

      const held = installed("held")
      mkdirSync(folderOf(held), { recursive: true, mode: 0o700 })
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

  it.skipIf(windowsHost)(
    "uses no snapshots' folder another user owns or may write, nor a blob or manifest another may write",
    () => {
      const uid = process.getuid?.() ?? assert.fail("no user id")
      // The folder group-writable; a link to one under a folder others may write; another user's folder.
      const folders: ReadonlyArray<readonly [string, (place: Installed) => Partial<Launch>]> = [
        ["group-writable", (place) => {
          chmodSync(folderOf(place), 0o770)
          return {}
        }],
        ["a link to a folder under one others may write", (place) => {
          const shared = join(root, `${place.packageFolder.split("/").at(-2) ?? ""}-shared`)
          mkdirSync(shared, { mode: 0o700 })
          chmodSync(shared, 0o777)
          const real = join(shared, "startup-snapshot")
          rmSync(folderOf(place), { recursive: true })
          mkdirSync(real, { mode: 0o700 })
          symlinkSync(real, folderOf(place))
          return {}
        }],
        ["another user's", () => ({ uid: uid + 1 })]
      ]
      for (const [what, make] of folders) {
        const place = installed(`folder-${what.replaceAll(/\W+/gu, "-")}`)
        placed(place, keyOf(place))
        assert.deepStrictEqual(run(place, ["--version"], make(place)), { execs: [], builds: [] }, what)
      }
      // A file in a private folder that another may write is not the user's own build's.
      for (const file of ["blob", "json"]) {
        const place = installed(`file-${file}`)
        placed(place, keyOf(place))
        chmodSync(join(folderOf(place), `${nameOf(keyOf(place))}.${file}`), 0o620)
        assert.deepStrictEqual(run(place, ["--version"]).execs, [], file)
      }
      // A folder this user makes is 0700.
      const made = installed("made")
      assert.lengthOf(run(made, ["--version"]).builds, 1)
      assert.strictEqual(statSync(folderOf(made)).mode & 0o777, 0o700)
    }
  )

  it.skipIf(windowsHost)(
    "uses no private snapshots' folder under a folder another user may change, and follows links to one",
    () => {
      // A group-writable folder for caches; a world-writable sticky one this user owns, as only one root owns is taken.
      for (const [what, mode] of [["group-writable", 0o770], ["sticky, not root's", 0o1777]] as const) {
        const place = installed(`parent-${what.replaceAll(/\W+/gu, "-")}`)
        placed(place, keyOf(place))
        chmodSync(place.env.XDG_CACHE_HOME, mode)
        assert.deepStrictEqual(run(place, ["--version"]), { execs: [], builds: [] }, what)
      }
      // A folder for caches named through a link to a protected one: the blob is handed Node by the linked-to path.
      const linked = installed("linked")
      const blob = placed(linked, keyOf(linked))
      const link = join(root, "linked-cache")
      symlinkSync(linked.env.XDG_CACHE_HOME, link)
      const done = run(linked, ["--version"], { env: { ...linked.env, XDG_CACHE_HOME: link } })
      assert.deepStrictEqual(done.execs, [[
        node.execPath,
        "--snapshot-blob",
        realpathSync(blob),
        linked.script,
        "--version"
      ]])
    }
  )

  it.skipIf(windowsHost)("uses no snapshot, and builds none, when NODE_OPTIONS is set", () => {
    for (const options of ["--require ./preload.cjs", ""]) {
      const place = installed(`node-options-${options.length}`)
      placed(place, keyOf(place))
      const env = { ...place.env, NODE_OPTIONS: options }
      assert.deepStrictEqual(run(place, ["--version"], { env }), { execs: [], builds: [] }, options)
    }
  })

  it.skipIf(windowsHost)("uses no blob it cannot read, and builds it again", () => {
    const place = installed("unreadable")
    chmodSync(placed(place, keyOf(place)), 0o200)
    const done = run(place, ["--version"])
    assert.deepStrictEqual(done.execs, [])
    assert.lengthOf(done.builds, 1)
  })

  it.skipIf(windowsHost)("refuses a path through a link another account owns, and follows one the user owns", () => {
    const uid = process.getuid?.() ?? assert.fail("no user id")
    const place = installed("link-owner")
    mkdirSync(folderOf(place), { recursive: true, mode: 0o700 })
    const link = join(root, "link-owner-cache")
    symlinkSync(place.env.XDG_CACHE_HOME, link)
    const through = join(link, "xrio", "startup-snapshot")
    assert.strictEqual(protectedFolder(through, uid), realpathSync(folderOf(place)))
    // The same link, looked at as another account's: one that could point it elsewhere.
    const othersLink = (path: string) => {
      const found = lstatSync(path)
      if (path !== link) return found
      // The link's own stat, but for its owner: every other field, and its methods, as Node gave them.
      return new Proxy(found, {
        get: (target, key) => key === "uid" ? uid + 1 : Reflect.get(target, key, target) as unknown
      })
    }
    assert.isUndefined(protectedFolder(through, uid, othersLink))
  })

  it.skipIf(windowsHost)(
    "refuses a path through a link in a folder another user may change, whoever owns the link",
    () => {
      const uid = process.getuid?.() ?? assert.fail("no user id")
      const place = installed("link-in-shared")
      placed(place, keyOf(place))
      // The user's own link to the user's own private folder for caches, in a folder the group may change: one who
      // may change that folder may put another link in its place between the link's check and its reading.
      const shared = join(root, "link-in-shared-folder")
      mkdirSync(shared, { mode: 0o700 })
      chmodSync(shared, 0o770)
      const link = join(shared, "cache")
      symlinkSync(place.env.XDG_CACHE_HOME, link)
      const through = join(link, "xrio", "startup-snapshot")
      assert.isUndefined(protectedFolder(through, uid))
      const env = { ...place.env, XDG_CACHE_HOME: link }
      assert.deepStrictEqual(run(place, ["--version"], { env }), { execs: [], builds: [] })
      // The same link, in a folder no one else may change, is followed.
      chmodSync(shared, 0o700)
      assert.strictEqual(protectedFolder(through, uid), realpathSync(folderOf(place)))
    }
  )

  it.skipIf(windowsHost)("makes no folder in a folder for caches another user may change, which it refuses", () => {
    const place = installed("make-nothing-shared")
    // The folder for caches the group may change, with no xrio folder in it yet.
    mkdirSync(place.env.XDG_CACHE_HOME, { mode: 0o700 })
    chmodSync(place.env.XDG_CACHE_HOME, 0o770)
    assert.deepStrictEqual(run(place, ["--version"]), { execs: [], builds: [] })
    assert.deepStrictEqual(readdirSync(place.env.XDG_CACHE_HOME), [])
  })

  it.skipIf(windowsHost)("makes no folder where a link it refuses leads", () => {
    const place = installed("make-nothing-linked")
    mkdirSync(place.env.XDG_CACHE_HOME, { mode: 0o700 })
    // The user's own link to the user's own empty folder for caches, in a folder the group may change.
    const shared = join(root, "make-nothing-link-folder")
    mkdirSync(shared, { mode: 0o700 })
    chmodSync(shared, 0o770)
    const link = join(shared, "cache")
    symlinkSync(place.env.XDG_CACHE_HOME, link)
    const env = { ...place.env, XDG_CACHE_HOME: link }
    assert.deepStrictEqual(run(place, ["--version"], { env }), { execs: [], builds: [] })
    assert.deepStrictEqual(readdirSync(place.env.XDG_CACHE_HOME), [])
  })

  it.skipIf(windowsHost)("makes no folder where a . or .. is among the parts it lacks", () => {
    const place = installed("make-nothing-dot-dot")
    const placeFolder = dirname(place.packageFolder)
    // `missing` is not there: the system would make it to go up from it again.
    const env = { ...place.env, XDG_CACHE_HOME: join(placeFolder, "missing") + "/../cache" }
    assert.deepStrictEqual(run(place, ["--version"], { env }), { execs: [], builds: [] })
    assert.deepStrictEqual(readdirSync(placeFolder), ["package"])
  })

  it.skipIf(windowsHost)(
    "makes nothing where a link on its path leads to no folder, as to a volume not mounted",
    () => {
      const place = installed("make-nothing-dangling")
      const placeFolder = dirname(place.packageFolder)
      const absent = join(placeFolder, "volume")
      const link = join(placeFolder, "cache")
      symlinkSync(absent, link)
      const env = { ...place.env, XDG_CACHE_HOME: link }
      assert.deepStrictEqual(run(place, ["--version"], { env }), { execs: [], builds: [] })
      assert.isFalse(existsSync(absent))
    }
  )

  it.skipIf(windowsHost)(
    "makes nothing in a folder for caches that is not the user's own, as one root owns and shares",
    () => {
      const uid = process.getuid?.() ?? assert.fail("no user id")
      const place = installed("make-nothing-roots")
      const cache = place.env.XDG_CACHE_HOME
      mkdirSync(cache, { mode: 0o700 })
      chmodSync(cache, 0o1777)
      // The folder for caches looked at as root's, sticky and writable by all, as `/tmp` is: every other field, and its
      // methods, as Node gave them.
      const rootsCache = (path: string) => {
        const found = lstatSync(path)
        if (path !== cache) return found
        return new Proxy(found, {
          get: (target, key) => key === "uid" ? 0 : Reflect.get(target, key, target) as unknown
        })
      }
      assert.isUndefined(madeProtectedFolder(folderOf(place), uid, rootsCache))
      assert.deepStrictEqual(readdirSync(cache), [])
    }
  )

  it.skipIf(windowsHost)(
    "starts from the snapshot where its own xrio folder is group-writable, as made under a umask of 002, left 0755",
    () => {
      const place = installed("xrio-group-writable")
      const blob = placed(place, keyOf(place))
      const xrio = join(place.env.XDG_CACHE_HOME, "xrio")
      // As Node's compile cache makes it, at its default mode, under a umask of 002.
      chmodSync(xrio, 0o775)
      assert.deepStrictEqual(run(place, ["--version"]).execs, [[
        node.execPath,
        "--snapshot-blob",
        blob,
        place.script,
        "--version"
      ]])
      assert.strictEqual(lstatSync(xrio).mode & 0o7777, 0o755)
    }
  )

  it.skipIf(windowsHost)("changes no xrio folder on macOS, whose access control lists the checks do not read", () => {
    const place = installed("xrio-darwin")
    const xrio = join(place.env.HOME, "Library", "Caches", "xrio")
    mkdirSync(join(xrio, "startup-snapshot"), { recursive: true, mode: 0o700 })
    chmodSync(xrio, 0o775)
    assert.deepStrictEqual(run(place, ["--version"], { platform: "darwin" }), { execs: [], builds: [] })
    assert.strictEqual(lstatSync(xrio).mode & 0o7777, 0o775)
  })

  it.skipIf(windowsHost)("changes no xrio folder on a system other than Linux, as FreeBSD", () => {
    const place = installed("xrio-freebsd")
    placed(place, keyOf(place))
    const xrio = join(place.env.XDG_CACHE_HOME, "xrio")
    chmodSync(xrio, 0o775)
    assert.deepStrictEqual(run(place, ["--version"], { platform: "freebsd" }), { execs: [], builds: [] })
    assert.strictEqual(lstatSync(xrio).mode & 0o7777, 0o775)
  })

  it.skipIf(windowsHost)(
    "keeps an xrio folder's setgid bit: changes none whose group is not the process's, and keeps the bit on one that is",
    () => {
      const groups = [process.getegid?.() ?? assert.fail("no group id"), ...(process.getgroups?.() ?? [])]
      // A group the process is not in, which Linux's chmod would take the setgid bit off for.
      const foreignGid = Math.max(...groups) + 1
      const foreign = installed("xrio-setgid-foreign")
      placed(foreign, keyOf(foreign))
      const foreignXrio = join(foreign.env.XDG_CACHE_HOME, "xrio")
      chmodSync(foreignXrio, 0o2775)
      const foreignGroup = (path: string) => {
        const found = lstatSync(path)
        if (path !== foreignXrio) return found
        return new Proxy(found, {
          get: (target, key) => key === "gid" ? foreignGid : Reflect.get(target, key, target) as unknown
        })
      }
      const refused = run(foreign, ["--version"], {
        closeOwnXrio: (snapshots, uid) => closedOwnXrioFolder(snapshots, uid, foreignGroup)
      })
      assert.deepStrictEqual(refused, { execs: [], builds: [] })
      assert.strictEqual(lstatSync(foreignXrio).mode & 0o7777, 0o2775)
      // One of the process's own group keeps the bit.
      const own = installed("xrio-setgid-own")
      const blob = placed(own, keyOf(own))
      const ownXrio = join(own.env.XDG_CACHE_HOME, "xrio")
      chmodSync(ownXrio, 0o2775)
      assert.include(groups, lstatSync(ownXrio).gid)
      assert.deepStrictEqual(run(own, ["--version"]).execs, [[
        node.execPath,
        "--snapshot-blob",
        blob,
        own.script,
        "--version"
      ]])
      assert.strictEqual(lstatSync(ownXrio).mode & 0o7777, 0o2755)
    }
  )

  it.skipIf(windowsHost)(
    "changes nothing, and looks no further, where the checks take its xrio folder as it is",
    () => {
      const place = installed("xrio-protected")
      const blob = placed(place, keyOf(place))
      chmodSync(join(place.env.XDG_CACHE_HOME, "xrio"), 0o755)
      const closes: Array<string> = []
      const done = run(place, ["--version"], {
        closeOwnXrio: (snapshots, uid) => {
          closes.push(snapshots)
          return closedOwnXrioFolder(snapshots, uid)
        }
      })
      assert.deepStrictEqual(done.execs, [[node.execPath, "--snapshot-blob", blob, place.script, "--version"]])
      assert.deepStrictEqual(closes, [])
    }
  )

  it.skipIf(windowsHost)("refuses a group-writable folder above its xrio folder, and changes neither", () => {
    const place = installed("cache-group-writable")
    placed(place, keyOf(place))
    const cache = place.env.XDG_CACHE_HOME
    const xrio = join(cache, "xrio")
    chmodSync(xrio, 0o775)
    chmodSync(cache, 0o775)
    assert.deepStrictEqual(run(place, ["--version"]), { execs: [], builds: [] })
    assert.strictEqual(lstatSync(cache).mode & 0o7777, 0o775)
    assert.strictEqual(lstatSync(xrio).mode & 0o7777, 0o775)
  })

  it.skipIf(windowsHost)("changes no xrio folder another account owns, nor one that is a link", () => {
    const uid = process.getuid?.() ?? assert.fail("no user id")
    // Looked at as another account's: every other field, and its methods, as Node gave them.
    const owned = installed("xrio-others")
    placed(owned, keyOf(owned))
    const othersXrio = join(owned.env.XDG_CACHE_HOME, "xrio")
    chmodSync(othersXrio, 0o775)
    const others = (path: string) => {
      const found = lstatSync(path)
      if (path !== othersXrio) return found
      return new Proxy(found, {
        get: (target, key) => key === "uid" ? uid + 1 : Reflect.get(target, key, target) as unknown
      })
    }
    assert.isTrue(closedOwnXrioFolder(folderOf(owned), uid, others))
    assert.strictEqual(lstatSync(othersXrio).mode & 0o7777, 0o775)
    // An xrio folder that is a link to a group-writable folder of the user's: the folder it leads to is left as it is.
    const linked = installed("xrio-link")
    const target = join(root, "xrio-link-target")
    mkdirSync(join(target, "startup-snapshot"), { recursive: true, mode: 0o700 })
    chmodSync(target, 0o775)
    mkdirSync(linked.env.XDG_CACHE_HOME, { mode: 0o700 })
    symlinkSync(target, join(linked.env.XDG_CACHE_HOME, "xrio"))
    assert.deepStrictEqual(run(linked, ["--version"]), { execs: [], builds: [] })
    assert.strictEqual(lstatSync(target).mode & 0o7777, 0o775)
  })

  it.skipIf(windowsHost)("makes each folder it lacks on a protected path, each the user's alone", () => {
    const place = installed("make-each")
    mkdirSync(place.env.XDG_CACHE_HOME, { mode: 0o700 })
    assert.lengthOf(run(place, ["--version"]).builds, 1)
    for (const made of [join(place.env.XDG_CACHE_HOME, "xrio"), folderOf(place)]) {
      const found = lstatSync(made)
      assert.isTrue(found.isDirectory(), made)
      assert.strictEqual(found.mode & 0o777, 0o700, made)
    }
  })

  it.skipIf(windowsHost)(
    "keeps its snapshots beside the compile cache where the folder for caches goes through a link and then ..",
    () => {
      const place = installed("dot-dot")
      const deep = join(root, "dot-dot", "deep")
      const target = join(deep, "target")
      mkdirSync(target, { recursive: true, mode: 0o700 })
      chmodSync(deep, 0o700)
      const link = join(root, "dot-dot", "to-target")
      symlinkSync(target, link)
      // `..` after the link goes up from where the link leads, as the system reads it, not back to the link's folder.
      const env = { ...place.env, XDG_CACHE_HOME: `${link}/..` }
      const compileCache = compileCacheFolder("linux", env, () => place.env.HOME) ?? assert.fail("no compile cache")
      // Made as Node makes the compile cache's folder, by the path as written.
      mkdirSync(compileCache, { recursive: true, mode: 0o700 })
      const done = run(place, ["--version"], { env })
      assert.lengthOf(done.builds, 1)
      // `realpathSync.native`, as the system reads the path: Node's own takes `..` by the path's text first.
      assert.strictEqual(done.builds[0]?.[1], join(dirname(realpathSync.native(compileCache)), "startup-snapshot"))
      assert.strictEqual(done.builds[0]?.[1], join(deep, "xrio", "startup-snapshot"))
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

  /** A word of a command line that is no flag: what may be a subcommand's name, or a flag's value. */
  const Word = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.:/-]{0,12}$/u))
  /** A flag, as given before the subcommand's name: `--name`, `--name=value` or a short cluster. */
  const FlagWord = Schema.String.check(Schema.isPattern(/^(?:--[a-z][a-z-]{0,10}(?:=[a-z0-9]{0,6})?|-[a-z]{1,3})$/u))
  /** A flag that gives no value after `=`, so that it may take the next word as its value. */
  const ValueFlag = Schema.String.check(Schema.isPattern(/^(?:--[a-z][a-z-]{0,10}|-[a-z]{1,3})$/u))
  /** Words of a command line after the subcommand's name: any, `serve` among them. */
  const Rest = Schema.Array(Schema.Union([Word, FlagWord, Schema.Literal("serve"), Schema.Literal("--")]))

  it.prop("reads serve as the subcommand where it comes first", [Rest], ([rest]) => {
    assert.isTrue(runsServe(["serve", ...rest]))
  })

  it.prop(
    "reads another subcommand where its name comes first, whatever follows, serve among it",
    [Word.check(Schema.makeFilter((word: string) => word !== "serve")), Rest],
    ([name, rest]) => {
      assert.isFalse(runsServe([name, ...rest]))
    }
  )

  it.prop(
    "reads serve as the subcommand after a flag that may take it as its value, as --log-level's",
    [Schema.Array(Schema.Tuple([ValueFlag, Word])), Rest],
    ([pairs, rest]) => {
      assert.isTrue(runsServe([...pairs.flat(), "serve", ...rest]))
    }
  )

  it.prop("never reads serve where the command line holds none before --", [Rest], ([rest]) => {
    const end = rest.indexOf("--")
    if (!(end === -1 ? rest : rest.slice(0, end)).includes("serve")) assert.isFalse(runsServe(rest))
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
 * to, then writes the file `STAND_IN_REACHED` names and waits, until the
 * file `STAND_IN_RELEASED` names is there or a minute has passed, so that
 * the test can stop the build there through its own handle on it, as a
 * build stopped midway is (`stoppedAt`); it signals no process. For
 * `fail`, it ends with 1 at once; for `vanish`, it removes itself as it
 * builds, so that the snapshot's first run cannot be started; for `lock
 * out`, it makes the folder unwritable at the first run and ends with 1, so
 * that nothing can be removed from it. Otherwise it writes a version.
 */
const standIn = join(root, "stand-in-node.mjs")
writeFileSync(
  standIn,
  [
    `#!${process.execPath}`,
    `import { chmodSync, existsSync, unlinkSync, writeFileSync } from "node:fs"`,
    `import { dirname } from "node:path"`,
    `const at = process.argv.indexOf("--snapshot-blob")`,
    `const building = process.argv.includes("--build-snapshot")`,
    `const stops = process.env.STAND_IN_STOPS`,
    `if (stops === "fail") process.exit(1)`,
    `if (at !== -1 && building) writeFileSync(process.argv[at + 1], "the start of a snapshot")`,
    `if (stops === "vanish" && building) unlinkSync(process.argv[1])`,
    `if (stops === "lock out" && !building) {`,
    `  chmodSync(dirname(process.argv[at + 1]), 0o500)`,
    `  process.exit(1)`,
    `}`,
    `if ((stops === "build" && building) || (stops === "first run" && !building)) {`,
    `  writeFileSync(process.env.STAND_IN_REACHED, "")`,
    `  const until = Date.now() + 60_000`,
    `  while (!existsSync(process.env.STAND_IN_RELEASED) && Date.now() < until) {`,
    `    await new Promise((resolve) => setTimeout(resolve, 20))`,
    `  }`,
    `  process.exit(1)`,
    `}`,
    `process.stdout.write("xrio v0.1.1\\n")`
  ].join("\n") + "\n",
  { mode: 0o755 }
)

const builder = fileURLToPath(new URL("../src/SnapshotBuild.ts", import.meta.url))

/** Runs the builder for `place`'s package with the stand-in for Node, a copy at `standInAt`, its `stops` as given. */
const buildWith = (place: Installed, stops: string, standInAt = standIn) => {
  const folder = folderOf(place)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const key = keyFor(place.packageFolder, { ...node, execPath: standInAt }) ?? assert.fail("no key")
  const ran = spawnSync(process.execPath, [builder, folder, JSON.stringify(key), place.script], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, STAND_IN_STOPS: stops }
  })
  return { ...ran, folder, name: nameOf(key) }
}

/** Waits `ms` milliseconds. */
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Runs the builder for `key` in `folder` with the stand-in for Node stopping
 * at `stops`, and once the stand-in has written that it is there, kills the
 * builder through this test's own handle on it, as a build stopped midway
 * is; gives how the builder ended, and what it wrote. It signals no other
 * process: the stand-in, its builder gone, ends when the file it waits for
 * is written, which is written however this ends.
 */
const stoppedAt = async (folder: string, key: SnapshotKey, script: string, stops: string) => {
  const reached = join(root, `${nameOf(key)}-${stops.replaceAll(" ", "-")}.reached`)
  const released = `${reached}.released`
  const builderRun = spawn(process.execPath, [builder, folder, JSON.stringify(key), script], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, STAND_IN_STOPS: stops, STAND_IN_REACHED: reached, STAND_IN_RELEASED: released }
  })
  const output: Array<string> = []
  builderRun.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()))
  builderRun.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()))
  const ended = new Promise<NodeJS.Signals | null>((resolve) =>
    builderRun.on("exit", (_code, signal) => resolve(signal))
  )
  const until = Date.now() + 60_000
  const there = async (): Promise<boolean> => {
    if (existsSync(reached)) return true
    if (builderRun.exitCode !== null || Date.now() >= until) return false
    await pause(20)
    return there()
  }
  try {
    if (await there()) builderRun.kill("SIGKILL")
  } finally {
    writeFileSync(released, "")
    if (builderRun.exitCode === null && builderRun.signalCode === null) builderRun.kill("SIGKILL")
  }
  return { signal: await ended, output: output.join("") }
}

describe("the startup snapshot's build", () => {
  it("has a stand-in for Node that signals no process, the test alone stopping the builder it started", () => {
    assert.notInclude(readFileSync(standIn, "utf8"), "process.kill(")
  })

  it.skipIf(windowsHost)("builds nothing under a folder another user may change", () => {
    const place = installed("build-under-shared")
    mkdirSync(folderOf(place), { recursive: true, mode: 0o700 })
    chmodSync(place.env.XDG_CACHE_HOME, 0o770)
    const built = buildWith(place, "fail")
    assert.strictEqual(built.status, 0, built.stderr)
    assert.include(built.stdout, "no snapshot is built there")
    assert.deepStrictEqual(readdirSync(built.folder), [])
  })

  it.skipIf(windowsHost)("removes only old files a build made, of other keys, and leaves every other file", () => {
    const place = installed("build-removes-old")
    const folder = folderOf(place)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
    const files = ["notes.txt", "0123456789abcdef.blob", "0123456789abcdef.12.partial", "0123456789abcdef.blob.bak"]
    for (const file of files) {
      writeFileSync(join(folder, file), "old", { mode: 0o600 })
      utimesSync(join(folder, file), old, old)
    }
    const built = buildWith(place, "")
    assert.strictEqual(built.status, 0, built.stderr)
    assert.isTrue(existsSync(join(folder, `${built.name}.blob`)), built.stdout)
    assert.deepStrictEqual(
      files.filter((file) => existsSync(join(folder, file))),
      ["notes.txt", "0123456789abcdef.blob.bak"]
    )
  })

  it.skipIf(windowsHost)("records a first run Node could not start as the build's failure, not a defect", () => {
    const place = installed("build-vanish")
    const own = join(root, "vanishing-node.mjs")
    writeFileSync(own, readFileSync(standIn), { mode: 0o755 })
    const built = buildWith(place, "vanish", own)
    assert.strictEqual(built.status, 1, built.stderr)
    assert.include(built.stdout, "failed: first run")
    assert.isTrue(existsSync(join(built.folder, `${built.name}.failed`)))
  })

  it.skipIf(windowsHost)("says why it could not remove its partial blob or its lock, as typed failures", () => {
    const place = installed("build-lock-out")
    const built = buildWith(place, "lock out")
    chmodSync(built.folder, 0o700)
    assert.strictEqual(built.status, 1, built.stderr)
    assert.include(built.stdout, "failed: remove the partial blob")
    assert.include(built.stdout, "failed: remove the lock")
    assert.notInclude(built.stderr, "Error:")
  })

  it.skipIf(windowsHost)("builds nothing in a folder another user may write", () => {
    const place = installed("build-shared")
    const folder = folderOf(place)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    chmodSync(folder, 0o770)
    const key = keyFor(place.packageFolder, { ...node, execPath: standIn }) ?? assert.fail("no key")
    const built = spawnSync(process.execPath, [builder, folder, JSON.stringify(key), place.script], {
      encoding: "utf8",
      timeout: 60_000
    })
    assert.strictEqual(built.status, 0, built.stderr)
    assert.include(built.stdout, "no snapshot is built there")
    assert.deepStrictEqual(readdirSync(folder), [])
  })

  it.skipIf(windowsHost)(
    "leaves no blob a command takes when it is stopped midway, and the next build removes what it left",
    async () => {
      const standInNode = { ...node, execPath: standIn }
      // Each stopped at its own point, in folders of its own.
      await Promise.all(["build", "first run"].map(async (stops) => {
        const place = installed(`stopped-${stops.replaceAll(" ", "-")}`)
        const folder = folderOf(place)
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        const key = keyFor(place.packageFolder, standInNode) ?? assert.fail("no key")
        const name = nameOf(key)
        const built = await stoppedAt(folder, key, place.script, stops)
        assert.strictEqual(built.signal, "SIGKILL", `${stops}: ${built.output}`)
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
      }))
    },
    60_000
  )
})
