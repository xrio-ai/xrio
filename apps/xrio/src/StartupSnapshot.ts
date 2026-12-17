// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio`'s startup snapshot: the command line and the commands that load
 * none of the Engine's runtime, loaded and evaluated once, kept by Node in a
 * file, so that a later command starts from them instead of loading them
 * again. Most of a short command's start is spent evaluating its modules,
 * which Node's compile cache cannot save.
 *
 * A snapshot runs only on the Node it was built with, and keeps the paths
 * its modules make from their own files' place, so it is built on the
 * user's machine, from the package as installed: the first command for a
 * `SnapshotKey` runs as before and starts the build in the background
 * (`SnapshotBuild.ts`); each later one with that key replaces its own
 * process with Node started from the snapshot (`process.execve`), with the
 * same arguments, environment and standard streams. Where anything is
 * missing or wrong, the command runs as before, and says nothing of it:
 * no snapshot yet, one for another key, a blob that is not the one its
 * build placed or that cannot be read, a build that failed, or a folder,
 * blob or manifest that is not the user's own or that another may write
 * (`privateEntry`), or a folder above it, or one that holds a link on its
 * path, that another user may change (`protectedFolder`), which is used for
 * nothing. Not on Windows, which has
 * no `execve`; not for `xrio serve`, the Engine, whose start a snapshot
 * hardly shortens (`runsServe`); and not when Node was started with
 * options of its own, before the script or in `NODE_OPTIONS`, which the
 * snapshot's process and its build would take again, as a preload that
 * would then run twice.
 *
 * Nothing here may load more than Node's own modules and the compile
 * cache's rules for its folder: it runs before the rest of `xrio` loads,
 * and before the compile cache is on.
 *
 * @module
 */
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  type Stats,
  statSync
} from "node:fs"
import { basename, dirname, isAbsolute, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { compileCacheFolder } from "./CompileCache.ts"

/** The bundle the snapshot is built from, in the package's `dist/` beside the command (`scripts/SnapshotBundle.ts`). */
export const bundleFileName = "snapshot.cjs"

/** The script that builds a snapshot, in the package's `dist/` beside the command (`SnapshotBuild.ts`). */
export const builderFileName = "SnapshotBuild.js"

/** What a snapshot was built for: one from another runs as nothing, and a new one is built for it. */
export interface SnapshotKey {
  /** The Node release, as `process.version` gives it. */
  readonly node: string
  /** The processor's architecture, as `process.arch` gives it. */
  readonly arch: string
  /** The Node program itself: one Node release can be installed in several places, each its own build. */
  readonly execPath: string
  /** The package's version, from its manifest. */
  readonly version: string
  /** The bundle the snapshot is built from, by its path, size and time of change, as a reinstall changes them. */
  readonly bundle: { readonly path: string; readonly size: number; readonly mtimeMs: number }
}

/** What a build writes, as `<name>.json`, once the snapshot it built ran: its key, and the blob it placed. */
export interface Manifest {
  readonly key: SnapshotKey
  readonly blob: { readonly size: number; readonly mtimeMs: number; readonly ino: number }
}

/**
 * The name the files of `key`'s snapshot take in the snapshots' folder: a
 * hash of the key, FNV-1a in two 32-bit halves, since `node:crypto` costs
 * every command its load. Two keys with one name can only replace each
 * other's snapshot: the manifest holds the key whole, and is compared whole.
 */
export const nameOf = (key: SnapshotKey): string => {
  const text = JSON.stringify(key)
  let low = 0x811c9dc5
  let high = 0x050c5d1f
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    low = Math.imul(low ^ unit, 0x01000193) >>> 0
    high = Math.imul(high ^ unit, 0x01000193) >>> 0
  }
  return `${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`
}

/**
 * The folder xrio keeps its snapshots in: `startup-snapshot` beside the
 * compile cache's folder (`compileCacheFolder`), in the user's own folder
 * for caches. None where there is no such folder, or on Windows, where none
 * is used. Its path is the compile cache's as written, its last part
 * replaced, so that the system reads it as Node reads the compile cache's:
 * a `..` after a link goes up from where the link leads, where `join` would
 * take it by the path's text, and pick another folder (`protectedFolder`
 * follows it so).
 */
export const snapshotFolder = (
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: () => string | undefined
): string | undefined => {
  if (platform === "win32") return undefined
  const compileCache = compileCacheFolder(platform, env, home)
  return compileCache === undefined
    ? undefined
    : `${compileCache.slice(0, compileCache.lastIndexOf("/"))}/startup-snapshot`
}

/**
 * Whether `args`, a command line after the script, run `xrio serve`: whether
 * `serve` is among the words before the subcommand's name, which is the
 * first word that does not follow a flag. A word that follows a flag may be
 * that flag's value, as `--log-level`'s is, or the subcommand, so it is
 * looked at and passed over: so `xrio --log-level debug serve` runs `serve`,
 * and `xrio search serve` searches for "serve". It errs only toward `serve`,
 * whose start a snapshot hardly shortens.
 */
export const runsServe = (args: ReadonlyArray<string>): boolean => {
  let afterFlag = false
  for (const arg of args) {
    if (arg === "--") return false
    if (arg.startsWith("-") && arg.length > 1) {
      afterFlag = !arg.includes("=")
      continue
    }
    if (arg === "serve") return true
    if (!afterFlag) return false
    afterFlag = false
  }
  return false
}

/** Whether `value` is an object, whose fields can be read by name. */
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/** Whether `found`, a manifest's key, is `key`, field by field, in its order. */
const sameKey = (found: unknown, key: SnapshotKey): boolean => JSON.stringify(found) === JSON.stringify(key)

/** The text of the file at `path`, or none where it cannot be read. */
const textOf = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** The JSON value of `text`, or none where it is none. */
const jsonOf = (text: string | undefined): unknown => {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The size, time of change and inode of the file at `path`, or none where it is not there or no file. */
const fileStat = (path: string) => {
  try {
    const found = statSync(path)
    return found.isFile() ? { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino } : undefined
  } catch {
    return undefined
  }
}

/**
 * The key of a snapshot for the package in `packageFolder` on this Node, or
 * none where its bundle or its version cannot be read, as when `xrio` runs
 * from its source, which has no bundle.
 */
export const keyFor = (
  packageFolder: string,
  node: { readonly version: string; readonly arch: string; readonly execPath: string }
): SnapshotKey | undefined => {
  const path = join(packageFolder, "dist", bundleFileName)
  const bundle = fileStat(path)
  if (bundle === undefined) return undefined
  const manifest = jsonOf(textOf(join(packageFolder, "package.json")))
  const version = isRecord(manifest) && typeof manifest["version"] === "string" ? manifest["version"] : undefined
  if (version === undefined) return undefined
  return {
    node: node.version,
    arch: node.arch,
    execPath: node.execPath,
    version,
    bundle: { path, size: bundle.size, mtimeMs: bundle.mtimeMs }
  }
}

/**
 * Whether the entry at `path` is the user `uid`'s own, a folder or a file as
 * `kind` says, and not a link, and none but its owner may write it: so that
 * what it holds, as a snapshot Node runs, can only be what this user's own
 * build wrote. False where it is not there or cannot be looked at.
 */
const privateEntry = (path: string, uid: number, kind: "folder" | "file"): boolean => {
  try {
    const found = lstatSync(path)
    return (kind === "folder" ? found.isDirectory() : found.isFile()) && found.uid === uid
      && (found.mode & 0o022) === 0
  } catch {
    return false
  }
}

/**
 * The folder `folder` names, by a path with no link in it, where no one but
 * the user `uid` and root can change it or anything above it up to the root,
 * or point a link along the way elsewhere (`reachedThroughOwnLinks`):
 * the folder itself the user's own and writable by no one else
 * (`privateEntry`), and the folders above it protected (`protectedFrom`). A
 * file the command names through this path, as the blob it hands Node, is
 * the one it checked: no other user can replace a folder along the path
 * between the check and Node's open of the file. None where any of it does
 * not hold, where `folder` is not absolute, or where a part cannot be looked
 * at.
 */
export const protectedFolder = (
  folder: string,
  uid: number,
  look: (path: string) => Stats = lstatSync
): string | undefined => {
  const reached = reachedThroughOwnLinks(folder, uid, look)
  if (reached === undefined || reached.missing.length > 0) return undefined
  return privateEntry(reached.at, uid, "folder") && protectedFrom(dirname(reached.at), uid, look)
    ? reached.at
    : undefined
}

/**
 * The folder `folder` names, made where it is not there yet, as
 * `protectedFolder` gives it: its path is checked first, the folders that
 * are there and every link along it, by `protectedFolder`'s rules, with the
 * last folder that is there protected (`protectedFrom`); only then is each
 * folder it lacks made, one at a time, 0700, and looked at (`look`, `lstat`)
 * before the next is made in it: a folder of the user's own, and no link.
 * Folders are made only in one of the user's own: none in a folder for
 * caches root or another account owns, as `/tmp`, sticky, which others
 * share, where a folder of the user's would keep them from theirs. Where the
 * path is refused, nothing is made: no folder at a link's destination, and
 * none in a folder for caches another user may change, which would keep
 * that user from their own caches in it. None where any of it does not
 * hold.
 */
export const madeProtectedFolder = (folder: string, uid: number, look: (path: string) => Stats = lstatSync) => {
  const reached = reachedThroughOwnLinks(folder, uid, look)
  if (reached === undefined || !protectedFrom(reached.at, uid, look)) return undefined
  // A `.` or `..` among the parts not there yet would have a folder made only to go up from it again: nothing is made.
  if (reached.missing.some((part) => part === "." || part === "..")) return undefined
  // Folders to make are made in one of the user's own alone, not in one root or another account owns, as a shared
  // folder for caches.
  if (reached.missing.length > 0 && look(reached.at).uid !== uid) return undefined
  let at = reached.at
  for (const part of reached.missing) {
    const next = join(at, part)
    try {
      mkdirSync(next, { mode: 0o700 })
    } catch (error) {
      // Made since it was looked at, as by another command of the user's starting at once: looked at below.
      if (codeOf(error) !== "EEXIST") return undefined
    }
    if (!privateEntry(next, uid, "folder")) return undefined
    at = next
  }
  return protectedFolder(folder, uid, look)
}

/**
 * Takes group and other write off the `xrio` folder the snapshots' folder
 * `snapshots` is in, which Node's compile cache makes at its default mode,
 * group-writable under a umask of 002, and `protectedFolder` refuses so.
 * `start` calls it only where the checks refused the path, and on Linux
 * alone. A folder with the setgid bit whose group the process is not in,
 * which Linux's chmod would take the bit off, is not changed.
 * It changes the folder only where it is the user `uid`'s own, a folder and no link, and the path
 * to it is one `protectedFolder` takes (`reachedThroughOwnLinks`), every
 * folder above it protected (`protectedFrom`). Its other bits stay as they
 * are, and no other folder is changed: none above it, none another account
 * owns, none a link leads to. It is changed through a handle opened on it
 * without following a link, which is the folder looked at, and its mode
 * read again after. False where the change failed, left another mode than
 * the one asked for, or would take the setgid bit off; where there is
 * nothing to change, or it is not to be changed, true, and the checks after
 * it decide.
 */
export const closedOwnXrioFolder = (
  snapshots: string,
  uid: number,
  look: (path: string) => Stats = lstatSync
): boolean => {
  const xrio = snapshots.slice(0, snapshots.lastIndexOf("/"))
  const name = xrio.slice(xrio.lastIndexOf("/") + 1)
  const above = reachedThroughOwnLinks(xrio.slice(0, xrio.lastIndexOf("/")) || sep, uid, look)
  if (above === undefined || above.missing.length > 0 || !protectedFrom(above.at, uid, look)) return true
  const folder = join(above.at, name)
  let found
  try {
    found = look(folder)
  } catch {
    return true
  }
  if (!found.isDirectory() || found.uid !== uid || (found.mode & 0o022) === 0) return true
  // Linux's chmod takes the setgid bit off a folder whose group the process is not in, which would change what group
  // the folders made in it take: such a folder is not changed, and the command runs as before.
  if (setgidOutsideGroups(found)) return false
  let handle
  try {
    handle = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch {
    return true
  }
  try {
    const opened = fstatSync(handle)
    if (opened.ino !== found.ino || opened.dev !== found.dev || opened.uid !== uid) return true
    if (setgidOutsideGroups(opened)) return false
    const wanted = opened.mode & 0o7755
    fchmodSync(handle, wanted)
    // A mode other than the one asked for, as a bit the system took off besides, leaves the command as before.
    return (fstatSync(handle).mode & 0o7777) === (wanted & 0o7777)
  } catch {
    return false
  } finally {
    closeSync(handle)
  }
}

/** Whether `found` has the setgid bit and a group the process is not in, by its effective group or another of its. */
const setgidOutsideGroups = (found: { readonly mode: number; readonly gid: number }): boolean =>
  (found.mode & 0o2000) !== 0 && found.gid !== process.getegid?.() && !(process.getgroups?.() ?? []).includes(found.gid)

/** The code of a failure of the file system, as `ENOENT`, or none. */
const codeOf = (error: unknown): unknown => isRecord(error) ? error["code"] : undefined

/**
 * Whether the folder `real`, a path with no link in it, and each folder
 * above it up to the root, is owned by the user `uid` or root, and writable
 * by no one else, but one root owns that is sticky, as `/tmp` is, where no
 * one else may remove or rename what another put in it: so that no other
 * user can replace anything in it. False where one cannot be looked at.
 */
const protectedFrom = (real: string, uid: number, look: (path: string) => Stats): boolean => {
  for (let at = real;; at = dirname(at)) {
    let found
    try {
      found = look(at)
    } catch {
      return false
    }
    const owned = found.uid === uid || found.uid === 0
    const othersWrite = (found.mode & 0o022) !== 0
    const rootSticky = found.uid === 0 && (found.mode & 0o1000) !== 0
    if (!found.isDirectory() || !owned || (othersWrite && !rootSticky)) return false
    if (dirname(at) === at) return true
  }
}

/** The most links a path is followed through, as the system's own limit on a lookup. */
const mostLinks = 40

/**
 * How far the path `folder`, an absolute one, reaches, as the system reads
 * it: the last folder of it that is there, by a path with no link in it
 * (`at`), and the parts after it that are not there yet (`missing`), none
 * where it is all there. Its links are followed one part at a time, and a
 * `..` after one goes up from where it leads; each link is looked at itself
 * (`look`, `lstat`), not only its target, and the folder that holds it with
 * those above it (`protectedFrom`), before it is followed. None where a link
 * along it, or along a link's own target, is owned by another account than
 * the user `uid` or root, or lies in a folder another may change, either of
 * whom could point it elsewhere, as at a private folder of the user's that
 * is no cache, between its check and its reading; where a link leads to
 * nothing, as to a volume not mounted, whose folder for caches is not to be
 * made in the folder it is mounted on; or where `folder` is not absolute, a
 * part cannot be looked at but for not being there, or the links do not end.
 */
const reachedThroughOwnLinks = (
  folder: string,
  uid: number,
  look: (path: string) => Stats
): { readonly at: string; readonly missing: ReadonlyArray<string> } | undefined => {
  if (!isAbsolute(folder)) return undefined
  const pending = folder.split(sep).filter((part) => part !== "")
  let at: string = sep
  let links = 0
  // How many of the parts still to follow, from the first, come from a link's target.
  let fromLinks = 0
  try {
    for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
      const fromLink = fromLinks > 0
      if (fromLink) fromLinks -= 1
      // `at` has no link in it, so its own `..` is its parent, as the system reads it.
      const next = join(at, part)
      let found
      try {
        found = look(next)
      } catch (error) {
        if (codeOf(error) === "ENOENT" && !fromLink) return { at, missing: [part, ...pending] }
        throw error
      }
      if (!found.isSymbolicLink()) {
        at = next
        continue
      }
      if ((found.uid !== uid && found.uid !== 0) || !protectedFrom(at, uid, look) || (links += 1) > mostLinks) {
        return undefined
      }
      const target = readlinkSync(next)
      if (isAbsolute(target)) at = sep
      const pieces = target.split(sep).filter((piece) => piece !== "")
      pending.unshift(...pieces)
      fromLinks += pieces.length
    }
  } catch {
    return undefined
  }
  return { at, missing: [] }
}

/** Whether this process may read the file at `path`. */
const readable = (path: string): boolean => {
  try {
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The blob of `key`'s snapshot in `folder`, where its build placed it and it
 * is still that file: its manifest names `key` whole, and the blob's size,
 * time of change and inode are those the build recorded once the snapshot
 * ran, so that one left half written, replaced or changed since is none.
 * Both are the user `uid`'s own, writable by no one else (`privateEntry`),
 * and the blob can be read, since Node, started from one it cannot read,
 * ends after the command's own process is gone.
 */
const readyBlob = (folder: string, key: SnapshotKey, uid: number): string | undefined => {
  const name = nameOf(key)
  const manifestFile = join(folder, `${name}.json`)
  const blob = join(folder, `${name}.blob`)
  if (!privateEntry(manifestFile, uid, "file") || !privateEntry(blob, uid, "file") || !readable(blob)) return undefined
  const manifest = jsonOf(textOf(manifestFile))
  if (!isRecord(manifest) || !isRecord(manifest["key"]) || !isRecord(manifest["blob"])) return undefined
  if (!sameKey(manifest["key"], key)) return undefined
  const found = fileStat(blob)
  const recorded = manifest["blob"]
  return found !== undefined && found.size === recorded["size"] && found.mtimeMs === recorded["mtimeMs"]
      && found.ino === recorded["ino"]
    ? blob
    : undefined
}

/** How long a build may hold its lock before another takes it for one that was stopped. */
export const staleLockMs = 10 * 60 * 1000

/**
 * Whether a build of `name` in `folder` is to start: none has failed for
 * its key, which a later key tries again, and none holds the lock, or the
 * one that holds it has held it past `staleLockMs`.
 */
const buildWanted = (folder: string, name: string, now: number): boolean => {
  if (fileStat(join(folder, `${name}.failed`)) !== undefined) return false
  const lock = fileStat(join(folder, `${name}.lock`))
  return lock === undefined || now - lock.mtimeMs > staleLockMs
}

/** What `start` needs of the process it runs in; `thisProcess` gives the process's own. */
export interface Launch {
  readonly platform: NodeJS.Platform
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: () => string | undefined
  readonly node: { readonly version: string; readonly arch: string; readonly execPath: string }
  /** The options Node was started with, before the script. */
  readonly execArgv: ReadonlyArray<string>
  /** Node's program, the script and the command's arguments, as `process.argv` gives them. */
  readonly argv: ReadonlyArray<string>
  /** The package's folder, which holds `dist/`; none where `xrio` runs from its source. */
  readonly packageFolder: string | undefined
  /** `process.execve`, which replaces the process and does not return; none where Node has none. */
  readonly execve:
    | ((file: string, args: ReadonlyArray<string>, env: Record<string, string | undefined>) => void)
    | undefined
  /** Starts the build of a snapshot: Node with `args`, apart from this process, its output to the file `log`. */
  readonly startBuild: (args: ReadonlyArray<string>, log: number) => void
  /** The time now, in milliseconds since the epoch. */
  readonly now: () => number
  /** This process's user, as `process.getuid` gives it; none where the system has none, as Windows. */
  readonly uid: number | undefined
  /** Takes group and other write off the snapshots' own `xrio` folder (`closedOwnXrioFolder`); false where it failed. */
  readonly closeOwnXrio: (snapshots: string, uid: number) => boolean
}

/** `process.execve`, as Node gives it from 23.11 on, which the `@types/node` in use may not declare. */
const execveOf = (): Launch["execve"] => {
  const execve: unknown = Reflect.get(process, "execve")
  return typeof execve === "function"
    ? (file, args, env) => Reflect.apply(execve, process, [file, [...args], env])
    : undefined
}

/**
 * Starts Node with `args` apart from this process, in a session of its
 * own, with no standard input and its output to `log`, and not waited for.
 * `node:child_process` is loaded only here, on a command that starts a
 * build.
 */
const startDetached = (args: ReadonlyArray<string>, log: number): void => {
  const { spawn } = process.getBuiltinModule("node:child_process")
  const child = spawn(process.execPath, [...args], { detached: true, stdio: ["ignore", log, log] })
  // A start Node refuses is no command's concern; the next command tries again.
  child.on("error", () => {})
  child.unref()
}

/**
 * The package's folder, where `module` is the folder this module runs from
 * and is its `dist/`, as in the package; none where it runs from the source,
 * whose bundle, if one was built, is not the code it runs.
 */
export const builtPackageFolder = (module: string): string | undefined =>
  basename(module) === "dist" ? dirname(module) : undefined

/** This process, for `start`. */
export const thisProcess = (): Launch => ({
  platform: process.platform,
  env: process.env,
  home: () => {
    try {
      return process.getBuiltinModule("node:os").homedir()
    } catch {
      return undefined
    }
  },
  node: { version: process.version, arch: process.arch, execPath: process.execPath },
  execArgv: process.execArgv,
  argv: process.argv,
  packageFolder: builtPackageFolder(dirname(fileURLToPath(import.meta.url))),
  execve: execveOf(),
  startBuild: startDetached,
  now: Date.now,
  uid: process.getuid?.(),
  closeOwnXrio: closedOwnXrioFolder
})

/**
 * Starts this command from its snapshot where one is ready for it, by
 * replacing the process, and so does not return; otherwise returns, the
 * command to run as before, having started a build where one is wanted
 * (`buildWanted`). The snapshot's process gets the script `launch.argv`
 * names as its own, so that an Engine it starts runs that script, as one
 * started without a snapshot does. Any failure here, of the file system or
 * of the start, leaves the command to run as before.
 */
export const start = (launch: Launch = thisProcess()): void => {
  try {
    const script = launch.argv[1]
    const args = launch.argv.slice(2)
    if (launch.execve === undefined || script === undefined) return
    // Node's options, whether given before the script or in NODE_OPTIONS, which `execArgv` leaves out, would run
    // again in the snapshot's process, a preload's among them, and in the build's.
    if (launch.execArgv.length > 0 || launch.env["NODE_OPTIONS"] !== undefined || runsServe(args)) return
    const packageFolder = launch.packageFolder
    const snapshots = snapshotFolder(launch.platform, launch.env, launch.home)
    const uid = launch.uid
    if (packageFolder === undefined || snapshots === undefined || uid === undefined) return
    const key = keyFor(packageFolder, launch.node)
    if (key === undefined) return
    // A folder another user could change, or one above it, as under a folder for caches others share, is used for
    // nothing, and nothing is made on its path; the rest of the start names its files through the path checked.
    let folder = madeProtectedFolder(snapshots, uid)
    // Where the checks refuse it, its own xrio folder, as Node's compile cache makes it under a umask of 002, is made
    // writable by the user alone, and the path checked again: on Linux alone, not on macOS, where a folder's access
    // control list may still let another write it, which the checks do not read, nor on a system whose rules for the
    // change it was not made for.
    if (folder === undefined && launch.platform === "linux" && launch.closeOwnXrio(snapshots, uid)) {
      folder = madeProtectedFolder(snapshots, uid)
    }
    if (folder === undefined) return
    const blob = readyBlob(folder, key, uid)
    if (blob !== undefined) {
      launch.execve(launch.node.execPath, [launch.node.execPath, "--snapshot-blob", blob, script, ...args], {
        ...launch.env
      })
      return
    }
    const name = nameOf(key)
    if (!buildWanted(folder, name, launch.now())) return
    const log = openSync(join(folder, `${name}.log`), "w", 0o600)
    try {
      launch.startBuild([
        join(packageFolder, "dist", builderFileName),
        folder,
        JSON.stringify(key),
        script
      ], log)
    } finally {
      closeSync(log)
    }
  } catch {
    // The command runs as it would without a snapshot.
  }
}
