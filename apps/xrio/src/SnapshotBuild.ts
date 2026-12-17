// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Builds `xrio`'s startup snapshot for one key (`StartupSnapshot`), started
 * apart from a command, which does not wait for it:
 *
 *   node SnapshotBuild.js <snapshots' folder> <key, as JSON> <the command's script>
 *
 * 1. Builds nothing in a folder that is not this user's own, or that another
 *    may change, or under a folder another may change (`protectedFolder`),
 *    and names every file it writes through the path it checked.
 * 2. Takes the key's lock, `<name>.lock`, made only where none is there, or
 *    where the one there is older than `staleLockMs`; otherwise ends. Then
 *    removes what a build stopped midway left half written.
 * 3. Builds the snapshot from the key's bundle (`node --build-snapshot`)
 *    into a file of its own.
 * 4. Runs `xrio --version` from it, which must write what the package's
 *    version says.
 * 5. Renames it to `<name>.blob`, then writes `<name>.json`, its manifest
 *    (`Manifest`), with the blob's size, time of change and inode, which a
 *    command checks before it starts from the blob, to a file of its own and
 *    renames it into place. Each file it makes is its user's alone (0600).
 *
 * A step that fails writes `<name>.failed`, which keeps commands from
 * starting another build for the key, removes what it made, and ends with
 * status 1; its output and Node's are in `<name>.log`, which the command
 * that started it opened. Files of other keys not changed for
 * `keptForDays` are removed, so that old releases' snapshots do not pile
 * up: only files a build makes, by their names (`snapshotFileName`).
 *
 * @module
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Console, Effect, Schema } from "effect"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs"
import { dirname, join } from "node:path"
import { nameOf, protectedFolder, type SnapshotKey, staleLockMs } from "./StartupSnapshot.ts"

/** How long the files of a key no build has touched are kept. */
export const keptForDays = 30

/** The longest a snapshot's build may take, and its first run. */
const buildTimeoutMs = 5 * 60 * 1000
const runTimeoutMs = 60 * 1000

/** A snapshot's key, as a command gives it to the build (`StartupSnapshot.SnapshotKey`). */
export const Key = Schema.Struct({
  node: Schema.String,
  arch: Schema.String,
  execPath: Schema.String,
  version: Schema.String,
  bundle: Schema.Struct({ path: Schema.String, size: Schema.Finite, mtimeMs: Schema.Finite })
})

/** What a build writes as `<name>.json` once the snapshot it built ran: its key, and the blob it placed. */
export const Manifest = Schema.Struct({
  key: Key,
  blob: Schema.Struct({ size: Schema.Finite, mtimeMs: Schema.Finite, ino: Schema.Finite })
})

/** A step of the build that failed, and why. */
export class SnapshotBuildFailed extends Schema.TaggedError<SnapshotBuildFailed>()("SnapshotBuildFailed", {
  step: Schema.String,
  reason: Schema.String
}) {}

/** The build's command line could not be read. */
export class SnapshotBuildUsage extends Schema.TaggedError<SnapshotBuildUsage>()("SnapshotBuildUsage", {
  reason: Schema.String
}) {}

/** The reason `error` gives, for a step that failed. */
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error)

/** `run`, a file system call of `step`, its exception a `SnapshotBuildFailed`. */
const attempt = <A>(step: string, run: () => A) =>
  Effect.try({ try: run, catch: (error) => new SnapshotBuildFailed({ step, reason: reasonOf(error) }) })

const say = (line: string) => Console.log(`${new Date().toISOString()} ${line}`)

/**
 * Removes the file at `path` as the build ends, whatever ended it, as `step`:
 * a removal that fails is a `SnapshotBuildFailed`, said in the build's log,
 * which a cleanup cannot end the build with. A lock left so is taken over
 * once stale; a partial file, by the next build of the key.
 */
const cleanUp = (step: string, path: string) =>
  attempt(step, () => rmSync(path, { force: true })).pipe(
    Effect.catchTag("SnapshotBuildFailed", (failure) => say(`failed: ${failure.step}: ${failure.reason}`))
  )

/** Whether the lock at `lock` was taken: made, or taken over from a build held past `staleLockMs`. */
const takeLock = Effect.fn("SnapshotBuild.takeLock")(function*(lock: string) {
  for (let tried = 0; tried < 2; tried += 1) {
    const made = yield* attempt("take the lock", () => closeSync(openSync(lock, "wx", 0o600))).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
    if (made) return true
    const held = yield* attempt("read the lock", () => Date.now() - statSync(lock).mtimeMs <= staleLockMs).pipe(
      // Gone meanwhile: the next attempt makes it.
      Effect.orElseSucceed(() => false)
    )
    if (held) return false
    yield* attempt("remove a stale lock", () => rmSync(lock, { force: true }))
  }
  return false
})

/**
 * The name of a file a build makes in the snapshots' folder, for a key's name
 * (`nameOf`, 16 hexadecimal digits): its blob, manifest, log, lock and
 * `.failed`, and the partial blob and manifest of a build's process. No other
 * file there is the builds' to remove.
 */
export const snapshotFileName = /^[0-9a-f]{16}\.(?:blob|json|log|lock|failed|\d+\.partial|\d+\.json\.partial)$/u

/**
 * Removes the files of keys other than `name` in `folder` that have not
 * changed for `keptForDays`: only files a build makes, by their names
 * (`snapshotFileName`), and only files, never what a link names.
 */
const removeOld = Effect.fn("SnapshotBuild.removeOld")(function*(folder: string, name: string) {
  const oldest = Date.now() - keptForDays * 24 * 60 * 60 * 1000
  for (const entry of yield* attempt("list the folder", () => readdirSync(folder))) {
    if (entry.startsWith(`${name}.`) || !snapshotFileName.test(entry)) continue
    const path = join(folder, entry)
    // One another build removed meanwhile is gone either way.
    yield* attempt("remove an old file", () => {
      const found = lstatSync(path)
      if (found.isFile() && found.mtimeMs < oldest) rmSync(path, { force: true })
    }).pipe(Effect.ignore)
  }
})

/**
 * Removes what an earlier build of `name` left half written in `folder`, as
 * one stopped midway leaves it: its partial blob and manifest. Only a build
 * that holds the lock does, so none of them is another's still being written.
 */
const removePartials = Effect.fn("SnapshotBuild.removePartials")(function*(folder: string, name: string) {
  for (const entry of yield* attempt("list the folder", () => readdirSync(folder))) {
    if (entry.startsWith(`${name}.`) && entry.endsWith(".partial") && snapshotFileName.test(entry)) {
      yield* attempt("remove a partial file", () => rmSync(join(folder, entry), { force: true }))
    }
  }
})

/**
 * Builds the snapshot of `key` in `folder`. The blob and its manifest are
 * each written to a file of their own, then renamed into place, the
 * manifest last: neither is ever written where a command reads it, so a
 * build stopped at any point leaves no blob a command takes, which takes a
 * blob only with the manifest that names it.
 */
const build = Effect.fn("SnapshotBuild.build")(function*(folder: string, key: SnapshotKey, script: string) {
  const name = nameOf(key)
  const partial = join(folder, `${name}.${process.pid}.partial`)
  const blob = join(folder, `${name}.blob`)
  yield* Effect.gen(function*() {
    yield* say(`building the snapshot of ${key.bundle.path} with Node ${key.node}`)
    const built = yield* attempt(
      "build",
      () =>
        spawnSync(key.execPath, ["--snapshot-blob", partial, "--build-snapshot", key.bundle.path], {
          cwd: dirname(key.bundle.path),
          stdio: ["ignore", "inherit", "inherit"],
          timeout: buildTimeoutMs
        })
    )
    if (built.error !== undefined || built.status !== 0) {
      return yield* new SnapshotBuildFailed({
        step: "build",
        reason: `it ended with ${built.status ?? built.signal ?? built.error?.message}`
      })
    }
    const ran = yield* attempt(
      "first run",
      () =>
        spawnSync(key.execPath, ["--snapshot-blob", partial, script, "--version"], {
          stdio: ["ignore", "pipe", "inherit"],
          timeout: runTimeoutMs,
          encoding: "utf8"
        })
    )
    const expected = `xrio v${key.version}`
    // Node that could not be started gives an error and no output, not a status.
    const wrote = typeof ran.stdout === "string" ? ran.stdout.trim() : ""
    if (ran.error !== undefined || ran.status !== 0 || wrote !== expected) {
      return yield* new SnapshotBuildFailed({
        step: "first run",
        reason: `it ended with ${ran.status ?? ran.signal ?? ran.error?.message}, writing ${
          JSON.stringify(wrote.slice(0, 200))
        }, not ${JSON.stringify(expected)}`
      })
    }
    // Readable by its user alone, as the folder it is in is.
    yield* attempt("place the blob", () => {
      chmodSync(partial, 0o600)
      renameSync(partial, blob)
    })
    const found = yield* attempt("read the blob", () => statSync(blob))
    const manifest = yield* Schema.encodeEffect(Schema.fromJsonString(Manifest))({
      key,
      blob: { size: found.size, mtimeMs: found.mtimeMs, ino: found.ino }
    }).pipe(Effect.mapError((error) => new SnapshotBuildFailed({ step: "write the manifest", reason: error.message })))
    const partialManifest = join(folder, `${name}.${process.pid}.json.partial`)
    yield* attempt("place the manifest", () => {
      writeFileSync(partialManifest, manifest, { mode: 0o600 })
      renameSync(partialManifest, join(folder, `${name}.json`))
    })
    return yield* say(`placed ${blob}, ${found.size} bytes`)
  }).pipe(Effect.ensuring(cleanUp("remove the partial blob", partial)))
})

/**
 * The build of the key `keyText` names, in `folder`, for the command's
 * `script`: nothing where `folder` is not this user's own, or another holds
 * the key's lock; otherwise the snapshot, or, where a step fails, the key's
 * `.failed` file and that failure.
 */
export const run = Effect.fn("SnapshotBuild.run")(function*(given: string, keyText: string, script: string) {
  const key = yield* Schema.decodeEffect(Schema.fromJsonString(Key))(keyText).pipe(
    Effect.mapError((error) => new SnapshotBuildUsage({ reason: `the key is not one: ${error.message}` }))
  )
  const uid = process.getuid?.()
  const folder = uid === undefined ? undefined : protectedFolder(given, uid)
  if (folder === undefined) {
    return yield* say(`${given} is not this user's own, or another may change it: no snapshot is built there`)
  }
  const name = nameOf(key)
  const lock = join(folder, `${name}.lock`)
  if (!(yield* takeLock(lock))) return yield* say("another build holds the lock")
  return yield* Effect.gen(function*() {
    yield* removePartials(folder, name)
    yield* build(folder, key, script).pipe(
      Effect.tapError((failure) =>
        say(`failed: ${failure.step}: ${failure.reason}`).pipe(
          Effect.andThen(
            attempt("write the failure", () =>
              writeFileSync(join(folder, `${name}.failed`), `${failure.step}: ${failure.reason}\n`, { mode: 0o600 }))
          ),
          Effect.ignore
        )
      )
    )
    yield* removeOld(folder, name)
  }).pipe(Effect.ensuring(cleanUp("remove the lock", lock)))
})

const [folder, keyText, script] = process.argv.slice(2)
if (folder !== undefined && keyText !== undefined && script !== undefined) {
  NodeRuntime.runMain(run(folder, keyText, script))
} else {
  process.stderr.write("usage: SnapshotBuild.js <folder> <key> <script>\n")
  process.exitCode = 2
}
