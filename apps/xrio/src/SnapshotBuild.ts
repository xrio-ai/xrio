// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Builds `xrio`'s startup snapshot for one key (`StartupSnapshot`), started
 * apart from a command, which does not wait for it:
 *
 *   node SnapshotBuild.js <snapshots' folder> <key, as JSON> <the command's script>
 *
 * 1. Takes the key's lock, `<name>.lock`, made only where none is there, or
 *    where the one there is older than `staleLockMs`; otherwise ends. Then
 *    removes what a build stopped midway left half written.
 * 2. Builds the snapshot from the key's bundle (`node --build-snapshot`)
 *    into a file of its own.
 * 3. Runs `xrio --version` from it, which must write what the package's
 *    version says.
 * 4. Renames it to `<name>.blob`, then writes `<name>.json`, its manifest,
 *    with the blob's size, time of change and inode, which a command checks
 *    before it starts from the blob, to a file of its own and renames it
 *    into place.
 *
 * A step that fails writes `<name>.failed`, which keeps commands from
 * starting another build for the key, removes what it made, and ends with
 * status 1; its output and Node's are in `<name>.log`, which the command
 * that started it opened. Files of other keys not changed for
 * `keptForDays` are removed, so that old releases' snapshots do not pile
 * up. It loads nothing but Node's own modules and `StartupSnapshot`.
 *
 * @module
 */
import { spawnSync } from "node:child_process"
import { chmodSync, closeSync, openSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isSnapshotKey, type Manifest, nameOf, type SnapshotKey, staleLockMs } from "./StartupSnapshot.ts"

/** How long the files of a key no build has touched are kept. */
export const keptForDays = 30

/** The longest a snapshot's build may take, and its first run. */
const buildTimeoutMs = 5 * 60 * 1000
const runTimeoutMs = 60 * 1000

const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)

/** Whether the lock at `lock` was taken: made, or taken over from a build held past `staleLockMs`. */
const takeLock = (lock: string): boolean => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(lock, "wx", 0o600))
      return true
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs <= staleLockMs) return false
        rmSync(lock, { force: true })
      } catch {
        // Gone meanwhile: the next attempt makes it.
      }
    }
  }
  return false
}

/** Removes the files of keys other than `name` in `folder` that have not changed for `keptForDays`. */
const removeOld = (folder: string, name: string): void => {
  const oldest = Date.now() - keptForDays * 24 * 60 * 60 * 1000
  for (const entry of readdirSync(folder)) {
    if (entry.startsWith(`${name}.`)) continue
    try {
      if (statSync(join(folder, entry)).mtimeMs < oldest) rmSync(join(folder, entry), { force: true })
    } catch {
      // Another build removed it.
    }
  }
}

/**
 * Removes what an earlier build of `name` left half written in `folder`, as
 * one stopped midway leaves it: its partial blob and manifest. Only a build
 * that holds the lock does, so none of them is another's still being written.
 */
const removePartials = (folder: string, name: string): void => {
  for (const entry of readdirSync(folder)) {
    if (entry.startsWith(`${name}.`) && entry.endsWith(".partial")) rmSync(join(folder, entry), { force: true })
  }
}

/**
 * Builds the snapshot of `key` in `folder`; an error says which step failed,
 * and how. The blob and its manifest are each written to a file of their
 * own, then renamed into place, the manifest last: neither is ever written
 * where a command reads it, so a build stopped at any point leaves no blob a
 * command takes, which takes a blob only with the manifest that names it.
 */
const build = (folder: string, key: SnapshotKey, script: string, name: string): string | undefined => {
  const partial = join(folder, `${name}.${process.pid}.partial`)
  const blob = join(folder, `${name}.blob`)
  const manifestFile = join(folder, `${name}.json`)
  try {
    say(`building the snapshot of ${key.bundle.path} with Node ${key.node}`)
    const built = spawnSync(key.execPath, ["--snapshot-blob", partial, "--build-snapshot", key.bundle.path], {
      cwd: dirname(key.bundle.path),
      stdio: ["ignore", "inherit", "inherit"],
      timeout: buildTimeoutMs
    })
    if (built.status !== 0) return `the build ended with ${built.status ?? built.signal ?? built.error?.message}`
    const ran = spawnSync(key.execPath, ["--snapshot-blob", partial, script, "--version"], {
      stdio: ["ignore", "pipe", "inherit"],
      timeout: runTimeoutMs,
      encoding: "utf8"
    })
    const expected = `xrio v${key.version}`
    if (ran.status !== 0 || ran.stdout.trim() !== expected) {
      return `its first run ended with ${ran.status ?? ran.signal ?? ran.error?.message}, writing ${
        JSON.stringify(ran.stdout.trim().slice(0, 200))
      }, not ${JSON.stringify(expected)}`
    }
    // Readable by its user alone, as the folder it is in is.
    chmodSync(partial, 0o600)
    renameSync(partial, blob)
    const found = statSync(blob)
    const manifest: Manifest = { key, blob: { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino } }
    const partialManifest = join(folder, `${name}.${process.pid}.json.partial`)
    writeFileSync(partialManifest, JSON.stringify(manifest), { mode: 0o600 })
    renameSync(partialManifest, manifestFile)
    say(`placed ${blob}, ${found.size} bytes`)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    rmSync(partial, { force: true })
  }
}

/** The build, from the command line; its status, 0 when the snapshot is placed or another build holds the lock. */
const run = (args: ReadonlyArray<string>): number => {
  const [folder, keyText, script] = args
  if (folder === undefined || keyText === undefined || script === undefined) {
    say("usage: SnapshotBuild.js <folder> <key> <script>")
    return 2
  }
  let key: unknown
  try {
    key = JSON.parse(keyText)
  } catch {
    key = undefined
  }
  if (!isSnapshotKey(key)) {
    say("the key is not one")
    return 2
  }
  const name = nameOf(key)
  const lock = join(folder, `${name}.lock`)
  if (!takeLock(lock)) {
    say("another build holds the lock")
    return 0
  }
  try {
    removePartials(folder, name)
    const problem = build(folder, key, script, name)
    if (problem !== undefined) {
      say(`failed: ${problem}`)
      writeFileSync(join(folder, `${name}.failed`), `${problem}\n`, { mode: 0o600 })
      return 1
    }
    removeOld(folder, name)
    return 0
  } finally {
    rmSync(lock, { force: true })
  }
}

process.exitCode = run(process.argv.slice(2))
