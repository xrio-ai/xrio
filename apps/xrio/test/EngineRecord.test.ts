// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { openedStateDirectory } from "@xrio-dev/engine/test/Paths"
import { Effect, Exit, FileSystem, Scope } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { readdirSync, readlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { onEntryCalls, readFailedReason, readsFailing } from "./FileSystemChange.ts"
import { assertPrivateFile, letOthers, loosenedWords, modeOf } from "./PrivateEntries.ts"

/**
 * A state directory of the test's own, opened as an Engine opens one, so
 * that it is private, and on Windows passes its access list on to what is
 * made in it, and resolved as Storage resolves one.
 */
const stateDirectory = openedStateDirectory

const record = { pid: 4242, url: "http://127.0.0.1:43517" }

/**
 * A process of its own that holds the lock of `directory` for `ms`, as an
 * Engine does while it runs, or any other connection for a while: the lock
 * file made `0600` first, as an Engine makes it, then taken exclusively; it
 * prints `locked`, is given once it has, and is killed when the scope closes
 * if it still runs, and waited for until it has ended. Another process, since SQLite waits for a lock without
 * letting this process's event loop run.
 */
const lockFor = (directory: string, ms: number) =>
  Effect.andThen(
    Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
      fileSystem.writeFileString(join(directory, EngineRecord.lockFileName), "", { mode: 0o600 })),
    Effect.acquireRelease(
      Effect.callback<ReturnType<typeof spawn>>((resume) => {
        const program = [
          "const { DatabaseSync } = require(\"node:sqlite\")",
          "const database = new DatabaseSync(process.argv[1], { timeout: 0 })",
          "database.exec(\"PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE; COMMIT\")",
          "console.log(\"locked\")",
          "setTimeout(() => database.close(), Number(process.argv[2]))"
        ].join("; ")
        const child = spawn(process.execPath, [
          "-e",
          program,
          join(directory, EngineRecord.lockFileName),
          String(ms)
        ], {
          stdio: ["ignore", "pipe", "inherit"]
        })
        createInterface({ input: child.stdout }).once("line", () =>
          resume(Effect.succeed(child)))
        child.once("exit", (code) => resume(Effect.die(`the locker exited with ${code} before it locked`)))
      }),
      // Waited for, so that the folder the scope removes after it is no longer held open by it: Windows removes no
      // folder a running process holds a file open in.
      (child) => EngineRecordProcess.kill(child)
    )
  )

describe("EngineRecord", () => {
  it.effect("finds no Engine on a state directory none holds, then one starting, then one running, then none", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
      const scope = yield* Scope.make()
      yield* EngineRecord.hold(directory).pipe(Scope.provide(scope))
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "Starting" })
      yield* EngineRecord.publish(directory, record)
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "Running", record })
      const file = join(directory, EngineRecord.recordFileName)
      yield* assertPrivateFile(file)
      yield* assertPrivateFile(join(directory, EngineRecord.lockFileName))
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
      assert.isFalse(yield* fileSystem.exists(file))
      // Nothing is left but the lock, its journal kept in memory, and no file of the record's writing.
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [EngineRecord.lockFileName])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a second hold while the first holds, naming the first by its record", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      yield* EngineRecord.hold(directory)
      yield* EngineRecord.publish(directory, record)
      const refused = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory)))
      assert.instanceOf(refused, EngineRecord.EngineRunning)
      assert.deepStrictEqual(refused._tag === "EngineRunning" ? refused.record : undefined, record)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "refuses a hold another process has, and takes the state directory once that process is killed by SIGKILL, its record cleared",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:40001")
        assert.strictEqual(holder.line, "held")
        const found = yield* EngineRecord.look(directory)
        assert.strictEqual(found._tag, "Running")
        assert.strictEqual(found._tag === "Running" ? found.record.pid : 0, holder.child.pid)
        const second = yield* EngineRecordProcess.start(directory)
        assert.strictEqual(second.line, "refused: EngineRunning")
        // Killed as the system kills a process, with no chance to let the state directory go.
        yield* EngineRecordProcess.kill(holder.child)
        assert.isTrue(yield* fileSystem.exists(join(directory, EngineRecord.recordFileName)))
        assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
        yield* EngineRecord.hold(directory)
        assert.isFalse(yield* fileSystem.exists(join(directory, EngineRecord.recordFileName)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("takes the lock once another connection that holds it for a moment lets it go, rather than refusing the Engine", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      yield* lockFor(directory, 300)
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "Starting" })
      yield* EngineRecord.hold(directory)
      yield* EngineRecord.publish(directory, record)
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "Running", record })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a second Engine within its wait while another holds the lock", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      yield* lockFor(directory, 60_000)
      const started = Date.now()
      const refused = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory)))
      assert.strictEqual(refused._tag, "EngineRunning")
      assert.isBelow(Date.now() - started, 3_000)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a record that does not read as an Engine's, rather than taking it for an Engine starting", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      yield* EngineRecord.hold(directory)
      const file = join(directory, EngineRecord.recordFileName)
      for (
        const text of [
          "{\"pid\":4242",
          JSON.stringify({ pid: 0, url: record.url }),
          JSON.stringify({ pid: -1, url: record.url }),
          JSON.stringify({ pid: 4242, url: "http://192.0.2.1:43517" }),
          JSON.stringify({ pid: 4242, url: "http://user@127.0.0.1:43517" }),
          JSON.stringify({ pid: 4242, url: "http://127.0.0.1:43517/v1" }),
          JSON.stringify({ pid: 4242, url: "https://127.0.0.1:43517" })
        ]
      ) {
        yield* fileSystem.writeFileString(file, text, { mode: 0o600 })
        const refused = yield* Effect.flip(EngineRecord.look(directory))
        assert.strictEqual(refused._tag, "EngineRecordUnavailable", text)
        assert.strictEqual(refused.path, file)
        assert.include(refused.reason, "does not read as the record of an Engine", text)
      }
      yield* fileSystem.writeFileString(file, JSON.stringify({ pid: 4242, url: "http://[::1]:43517" }), { mode: 0o600 })
      assert.deepStrictEqual(yield* EngineRecord.look(directory), {
        _tag: "Running",
        record: { pid: 4242, url: "http://[::1]:43517" }
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.skipIf(process.platform === "win32")(
    "refuses a named pipe or a link at the record's place, without waiting on it or following it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        const file = join(directory, EngineRecord.recordFileName)
        assert.strictEqual(spawnSync("mkfifo", [file]).status, 0)
        const pipe = yield* Effect.flip(EngineRecord.look(directory))
        assert.strictEqual(pipe._tag, "EngineRecordUnavailable")
        assert.include(pipe.reason, "it is a named pipe, not a file")
        yield* fileSystem.remove(file)
        const elsewhere = join(directory, "elsewhere.json")
        yield* fileSystem.writeFileString(elsewhere, JSON.stringify(record))
        yield* fileSystem.symlink(elsewhere, file)
        const link = yield* Effect.flip(EngineRecord.look(directory))
        assert.strictEqual(link._tag, "EngineRecordUnavailable")
        assert.include(link.reason, "it is a symbolic link, not a file")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("knows the folder whose lock it holds from another at the same path or elsewhere", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const other = yield* stateDirectory
      const lock = yield* EngineRecord.hold(directory)
      assert.isTrue(yield* EngineRecord.holdsLockIn(directory, lock))
      assert.isFalse(yield* EngineRecord.holdsLockIn(other, lock))
      yield* EngineRecord.hold(other)
      assert.isFalse(yield* EngineRecord.holdsLockIn(other, lock))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("looks at a state directory without writing anything there", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      // A mode a hold would change; on Windows, where a folder's mode is its read-only attribute alone, the one Node
      // gives.
      yield* fileSystem.chmod(directory, 0o755)
      const folderMode = yield* modeOf(directory)
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      assert.strictEqual(yield* modeOf(directory), folderMode)
      // With a lock file no Engine holds, as one a stopped Engine left: still nothing written.
      const lock = join(directory, EngineRecord.lockFileName)
      yield* fileSystem.writeFileString(lock, "", { mode: 0o644 })
      const lockMode = yield* modeOf(lock)
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [EngineRecord.lockFileName])
      assert.strictEqual(yield* modeOf(lock), lockMode)
      assert.strictEqual((yield* fileSystem.stat(lock)).size, 0n)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A umask and a mode that take the owner's read away are POSIX's: on Windows a mode is a file's read-only
  // attribute alone, and the file takes its access list from the private folder.
  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "takes a lock file a start stopped before it set the file's mode left with none",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const lock = join(directory, EngineRecord.lockFileName)
        // As a umask of 0777 makes it, before the start sets its mode.
        yield* fileSystem.writeFileString(lock, "", { mode: 0o000 })
        yield* fileSystem.chmod(lock, 0o000)
        yield* EngineRecord.hold(directory)
        assert.strictEqual(yield* modeOf(lock), 0o600)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a lock file that is not a regular file, without following it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      const elsewhere = join(yield* stateDirectory, "elsewhere.lock")
      yield* fileSystem.writeFileString(elsewhere, "")
      yield* fileSystem.chmod(elsewhere, 0o644)
      const mode = yield* modeOf(elsewhere)
      yield* fileSystem.symlink(elsewhere, join(directory, EngineRecord.lockFileName))
      const refused = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory)))
      assert.strictEqual(refused._tag, "EngineRecordUnavailable")
      assert.include(
        refused._tag === "EngineRecordUnavailable" ? refused.reason : "",
        "it is a symbolic link, not a file"
      )
      // Neither its mode nor anything else of the file it names was changed.
      assert.strictEqual(yield* modeOf(elsewhere), mode)
      const looked = yield* Effect.flip(EngineRecord.look(directory))
      assert.include(looked.reason, "it is a symbolic link, not a file")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Windows renames no folder while a file in it is open, as the lock is while it is held, so no other folder can
  // be put at the state directory's path while an Engine runs there.
  it.effect.skipIf(process.platform === "win32")(
    "leaves a record in place when the folder at its path no longer holds the lock file this hold took",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* stateDirectory
        const directory = join(parent, "state")
        yield* fileSystem.makeDirectory(directory)
        const scope = yield* Scope.make()
        yield* EngineRecord.hold(directory).pipe(Scope.provide(scope))
        // The folder moved aside, and another put at its path, with another Engine's record in it.
        yield* fileSystem.rename(directory, join(parent, "moved"))
        yield* fileSystem.makeDirectory(directory)
        yield* fileSystem.writeFileString(join(directory, EngineRecord.lockFileName), "")
        yield* fileSystem.writeFileString(join(directory, EngineRecord.recordFileName), JSON.stringify(record))
        yield* Scope.close(scope, Exit.void)
        assert.isTrue(yield* fileSystem.exists(join(directory, EngineRecord.recordFileName)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("names why a holder's record cannot be read when it refuses a second hold", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      yield* EngineRecord.hold(directory)
      yield* fileSystem.writeFileString(join(directory, EngineRecord.recordFileName), "{", { mode: 0o600 })
      const refused = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory)))
      assert.strictEqual(refused._tag, "EngineRunning")
      assert.include(
        refused._tag === "EngineRunning" ? refused.unreadable?.reason ?? "" : "",
        "does not read as the record"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.skipIf(process.platform === "win32")(
    "refuses a named pipe at the lock's place at once, without opening it",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        assert.strictEqual(spawnSync("mkfifo", [join(directory, EngineRecord.lockFileName)]).status, 0)
        const looked = yield* Effect.flip(EngineRecord.look(directory))
        assert.include(looked.reason, "it is a named pipe, not a file")
        const held = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory)))
        assert.include(held._tag === "EngineRecordUnavailable" ? held.reason : "", "it is a named pipe, not a file")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a lock file or a record that others may change, since they decide where the key goes", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      yield* EngineRecord.hold(directory)
      const recordFile = join(directory, EngineRecord.recordFileName)
      yield* fileSystem.writeFileString(recordFile, JSON.stringify(record))
      yield* letOthers(recordFile, "change")
      const loose = yield* Effect.flip(EngineRecord.look(directory))
      assert.strictEqual(loose.path, recordFile)
      assert.include(loose.reason, "others may change it")
      assert.include(loose.reason, loosenedWords("change"))
      const other = yield* stateDirectory
      const lockFile = join(other, EngineRecord.lockFileName)
      yield* fileSystem.writeFileString(lockFile, "")
      yield* letOthers(lockFile, "change")
      const looseLock = yield* Effect.flip(EngineRecord.look(other))
      assert.strictEqual(looseLock.path, lockFile)
      assert.include(looseLock.reason, "others may change it")
      assert.include(looseLock.reason, loosenedWords("change"))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.skipIf(process.getuid?.() === 0)(
    "takes a lock file it cannot read for one that cannot be looked at, not a free one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        const lock = join(directory, EngineRecord.lockFileName)
        // Its mode taken away while the Engine holds it, which keeps its lock through the handle it has. On Windows,
        // where a mode is a file's read-only attribute alone, the read of its access list fails instead.
        if (process.platform !== "win32") yield* fileSystem.chmod(lock, 0o000)
        const failed = { count: 0 }
        const looked = yield* Effect.flip(
          onEntryCalls(readsFailing(lock, failed), EngineRecord.look(directory))
        )
        assert.strictEqual(looked._tag, "EngineRecordUnavailable")
        assert.strictEqual(looked.path, lock)
        assert.include(looked.reason, process.platform === "win32" ? readFailedReason : "it cannot be read")
        // The lock file is still there, so the look did not take it for one gone in that moment.
        assert.isTrue(yield* fileSystem.exists(lock))
        assert.strictEqual(failed.count > 0, process.platform === "win32")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses to hold a state directory whose stale record it cannot remove", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      // A folder at the record's place, with something in it, which a removal of a file does not take.
      yield* fileSystem.makeDirectory(join(directory, EngineRecord.recordFileName, "kept"), { recursive: true })
      const refused = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory)))
      assert.strictEqual(refused._tag, "EngineRecordUnavailable")
      assert.strictEqual(
        refused._tag === "EngineRecordUnavailable" ? refused.path : "",
        join(directory, EngineRecord.recordFileName)
      )
      assert.include(
        refused._tag === "EngineRecordUnavailable" ? refused.reason : "",
        "it is a record a stopped Engine left, and cannot be removed"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // An owner by user id is POSIX's: on Windows the access list names who may read or change a file, which
  // "refuses a lock file or a record that others may change" holds there.
  it.effect.skipIf(process.platform === "win32")(
    "refuses a lock file taken for another user's, though its mode would pass",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const another = (process.geteuid?.() ?? 0) + 1
        // This user's own files, taken for another user's: the check is by owner, read from the entry itself.
        const directory = yield* stateDirectory
        yield* fileSystem.writeFileString(join(directory, EngineRecord.lockFileName), "", { mode: 0o600 })
        const lock = yield* Effect.flip(EngineRecord.look(directory, { owner: another }))
        assert.include(lock.reason, "it belongs to another user")
        const held = yield* Effect.flip(Effect.scoped(EngineRecord.hold(directory, { owner: another })))
        assert.include(held._tag === "EngineRecordUnavailable" ? held.reason : "", "it belongs to another user")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.skipIf(process.platform !== "linux")(
    "closes its SQLite connection when the lock file is not a database",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const lock = join(directory, EngineRecord.lockFileName)
        writeFileSync(lock, "x".repeat(4096), { mode: 0o600 })
        const refused = yield* Effect.flip(EngineRecord.look(directory))
        assert.strictEqual(refused._tag, "EngineRecordUnavailable")
        // No descriptor of this process's is left on the file.
        const open = readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`) === lock
          } catch {
            return false
          }
        })
        assert.deepStrictEqual(open, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
