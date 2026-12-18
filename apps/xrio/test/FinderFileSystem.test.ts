// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { openedStateDirectory } from "@xrio-ai/engine/test/Paths"
import { listen } from "@xrio-ai/engine/test/Servers"
import { Duration, Effect, Exit, Fiber, FileSystem, Option, type Path, Redacted, Schedule, Scope } from "effect"
import { rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { join } from "node:path"
import { makeEngineKey } from "xrio-contract"
import * as EngineCommands from "../src/EngineCommands.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineRunning, engineUnavailable } from "../src/ExitCode.ts"
import * as Finder from "../src/Finder.ts"
import * as KeyFile from "../src/KeyFile.ts"
import { printableLine } from "../src/Output.ts"
import * as ProcessState from "../src/ProcessState.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import {
  aroundEntryRead,
  aroundFirstReadOnPath,
  type EntryReadChange,
  onEntryReads,
  onFileSystem
} from "./FileSystemChange.ts"
import { xrio } from "./Xrio.ts"

/**
 * A state directory of the test's own, opened as an Engine opens one, so
 * that it is private, and on Windows passes its access list on to what is
 * made in it, and resolved as Storage resolves one.
 */
const stateDirectory = openedStateDirectory

/**
 * Whether a look reads the key file and the record by an `lstat` of their
 * entries first, which a case here stands in for: on Windows it reads each
 * through one handle, its kind, its access list and its bytes, with no look
 * before it (`PrivateFile.read`), as KeyFileOneOpen.test.ts holds there.
 */
const entriesLooked = process.platform !== "win32"

/**
 * A listener on 127.0.0.1 that takes each request and never answers, with the
 * request lines it received, so that a look that reads the key file waits for
 * the Engine's proof until something ends the look.
 */
const silentListener = Effect.gen(function*() {
  const requests: Array<string> = []
  const server = createServer((request) => {
    requests.push(`${request.method} ${request.url}`)
  })
  const port = yield* listen(server, new Set<Socket>())
  return { port, requests }
})

/**
 * The key file at `keyFile` read so that the first read finds it missing,
 * and it is written then, as a new Engine making its own key, and found
 * there after, with `reads` counting each: by its `lstat`, or on Windows its
 * read through one handle (`aroundEntryRead`).
 */
const keyMissingFirst = (keyFile: string, reads: { count: number }) =>
  aroundEntryRead(keyFile, (read) =>
    Effect.suspend(() =>
      reads.count++ === 0
        ? Effect.ensuring(
          read,
          Effect.sync(() => writeFileSync(keyFile, `${Redacted.value(makeEngineKey())}\n`, { mode: 0o600 }))
        )
        : read
    ))

/**
 * `findOrStart`'s reason on `directory`, held in this process with a record
 * naming `url`, when its first look finds the key file missing and every look
 * after it finds the key file there, with `wait` in all.
 */
const keyBackThenNoAnswer = (directory: string, url: string, wait: Duration.Duration) =>
  Effect.gen(function*() {
    yield* EngineRecord.hold(directory)
    yield* EngineRecord.publish(directory, { pid: process.pid, url })
    const reads = { count: 0 }
    const refused = yield* Effect.flip(
      onEntryReads(
        keyMissingFirst(join(directory, KeyFile.fileName), reads),
        Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"], wait })
      )
    )
    assert.isAtLeast(reads.count, 2, "no look read the key file again")
    assert.strictEqual(refused._tag, "EngineNotFound")
    return refused._tag === "EngineNotFound" ? refused.reason : ""
  })

/**
 * A file system on which the first look at `directory`'s key file finds it
 * missing, and writes it (`keyMissingFirst`), and every check of the lock
 * after a later look has read the key file takes 5 s, longer than any wait
 * here: so a look that begins after that read is cut short before the
 * lock's check. What each lock check came after is pushed to `lockChecks`,
 * as the key file's reads so far.
 */
const keyBackThenSlowLock = (directory: string, lockChecks: Array<number>): EntryReadChange => {
  const lock = join(directory, EngineRecord.lockFileName)
  const reads = { count: 0 }
  const key = keyMissingFirst(join(directory, KeyFile.fileName), reads)
  return {
    entryCalls: key.entryCalls,
    // The lock is checked by its `lstat` on every system.
    fileSystem: (fs) => {
      const lstat = key.fileSystem(fs).lstat ?? fs.lstat
      return {
        lstat: (path: string) => {
          if (path !== lock) return lstat(path)
          lockChecks.push(reads.count)
          return reads.count >= 2 ? Effect.delay(lstat(path), Duration.seconds(5)) : lstat(path)
        }
      }
    }
  }
}

/**
 * The state directory at `directory` slowed by 500 ms as it is opened, with
 * `counted` called as each slowed read begins: each `stat` of it; or on
 * Windows, where judging it reads its parent first, the first read through
 * one handle of it or of a folder above it (`aroundFirstReadOnPath`), so
 * that the read that begins is the slowed one however long the others take.
 */
const slowOpen = (directory: string, counted: () => void): EntryReadChange => {
  const slowed = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.andThen(Effect.sync(counted), Effect.delay(read, Duration.millis(500)))
  return {
    fileSystem: aroundEntryRead(directory, slowed, "stat").fileSystem,
    entryCalls: aroundFirstReadOnPath(directory, slowed)
  }
}

/**
 * A listener on 127.0.0.1 that answers every request at once with `503`,
 * which is no proof, as an Engine that has stopped answers a request: so
 * that a look's request for the proof fails at once, whatever else this
 * machine runs.
 */
const refusingListener = Effect.gen(function*() {
  const server = createServer((_, response) => {
    response.writeHead(503).end()
  })
  return yield* listen(server, new Set<Socket>())
})

/**
 * A state directory held in this process, with a record naming a listener
 * that does not answer its health, on which the first look finds the key
 * file missing and every look after a later one has read it is cut short
 * (`keyBackThenSlowLock`): the timing failure's sequence, without load.
 */
const cutAfterKeyBack = Effect.gen(function*() {
  const directory = yield* stateDirectory
  yield* EngineRecord.hold(directory)
  yield* EngineRecord.publish(directory, { pid: process.pid, url: `http://127.0.0.1:${yield* refusingListener}` })
  const lockChecks: Array<number> = []
  return { directory, lockChecks, change: keyBackThenSlowLock(directory, lockChecks) }
})

describe("the finder, on a file system whose entries change or answer slowly", () => {
  it.effect("takes a lock file removed between its check and SQLite's open for one no Engine holds", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const lock = join(directory, EngineRecord.lockFileName)
      // The check reads the lock file as it was, a regular file of this user's, which is then gone.
      writeFileSync(lock, "", { mode: 0o600 })
      const live = yield* FileSystem.FileSystem
      const before = yield* live.lstat(lock)
      rmSync(lock)
      let checks = 0
      const found = yield* onFileSystem(
        (fs) => ({
          lstat: (path) => path === lock && checks++ === 0 ? Effect.succeed(before) : fs.lstat(path)
        }),
        EngineRecord.look(directory)
      )
      assert.deepStrictEqual(found, { _tag: "None" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "says it could not tell, not that an Engine is starting, when its look ends before the lock's check",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const lock = join(directory, EngineRecord.lockFileName)
        // findOrStart's wait covers the state directory's open before its look, which a hosted Windows runner
        // twice took past a wait of 50 ms: 1.5 s, about five times the most the whole case took in a green run
        // there, 300 ms, below which Vitest lists no case as slow. The lock's check, which starts after the call,
        // ends past its wait however soon it starts.
        const wait = Duration.millis(1_500)
        const slowLock = (fs: FileSystem.FileSystem) => ({
          lstat: (path: string) =>
            path === lock ? Effect.delay(fs.lstat(path), Duration.sum(wait, Duration.millis(500))) : fs.lstat(path)
        })
        const found = yield* onFileSystem(slowLock, Finder.look(directory, wait))
        assert.deepStrictEqual(found, { _tag: "Unknown" })
        // No Engine holds the state directory, and no look found whether one did before the wait ended.
        const refused = yield* Effect.flip(
          onFileSystem(slowLock, Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"], wait }))
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          "the wait ended before it could tell whether an Engine holds it"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  // Found by timing under load, as a test suite's start gives it; shown here by a lock's check made slower than the wait
  // once a look has read the key file and found nothing answering.
  it.live(
    "keeps what an earlier look learned when its last look is cut short before the lock's check",
    () =>
      Effect.gen(function*() {
        const found = yield* cutAfterKeyBack
        const refused = yield* Effect.flip(
          onEntryReads(
            found.change,
            Finder.findOrStart(found.directory, { xrio: ["/nonexistent/xrio"], wait: Duration.millis(1500) })
          )
        )
        // A look began after the key file's second read, and its lock's check was the one cut short.
        assert.isTrue(found.lockChecks.some((reads) => reads >= 2), "no look began after the key file's second read")
        assert.strictEqual(refused._tag, "EngineNotFound")
        const reason = refused._tag === "EngineNotFound" ? refused.reason : ""
        assert.strictEqual(reason, "the Engine that holds it was not found running in time")
        // xrio status's and xrio stop's wait keeps it the same way, on a state directory of its own: an Engine still
        // starting, with no key file's problem, since a later look read the key file.
        const status = yield* cutAfterKeyBack
        const settled = yield* onEntryReads(
          status.change,
          EngineCommands.settled(status.directory, Duration.millis(1500))
        )
        assert.isTrue(
          status.lockChecks.some((reads) => reads >= 2),
          "no look of the status wait began after the key file's second read"
        )
        assert.deepStrictEqual(settled, { _tag: "Starting", keyRead: true })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "launches the variables it checked, whatever the caller does with its own object meanwhile",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const written = join(yield* fileSystem.makeTempDirectoryScoped(), "environment.json")
        // The Engine's stand-in writes the names of its environment's variables, then exits.
        const standIn = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(written)}, JSON.stringify(Object.keys(process.env)))`
        ]
        const variables: Record<string, string> = { XRIO_MAX_AGE: "5" }
        // The state directory's open is slowed, by its stat, or on Windows its read through one handle, and the caller
        // changes its object while it waits.
        let slowed = 0
        const fiber = yield* Effect.forkScoped(
          Effect.flip(
            onEntryReads(
              aroundEntryRead(
                directory,
                (read) => Effect.delay(Effect.andThen(Effect.sync(() => slowed += 1), read), Duration.millis(300)),
                "stat"
              ),
              Finder.findOrStart(directory, { xrio: standIn, variables, wait: Duration.seconds(10) })
            )
          )
        )
        yield* Effect.sleep(Duration.millis(100))
        // A name holding `=`, which the call's check at its start never saw: Node would split it into NODE_OPTIONS
        // and a value it takes as options, so the stand-in still runs and writes its file.
        variables["NODE_OPTIONS=--stack-trace-limit=1 --stack-trace-limit"] = "2"
        variables["XRIO_CHANGED_MEANWHILE"] = "1"
        yield* Fiber.join(fiber)
        assert.isAbove(slowed, 0, "the state directory's open was not slowed")
        const names: unknown = JSON.parse(yield* fileSystem.readFileString(written))
        assert.isArray(names)
        assert.include(names, "XRIO_MAX_AGE")
        assert.notInclude(names, "NODE_OPTIONS")
        assert.notInclude(names, "XRIO_CHANGED_MEANWHILE")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("counts the state directory's open within its wait", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const begun = Date.now()
      // The open is slowed by the folder's stat, or on Windows its read through one handle.
      let slowed = 0
      const refused = yield* Effect.flip(
        onEntryReads(
          slowOpen(directory, () => slowed += 1),
          Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"], wait: Duration.millis(50) })
        )
      )
      const took = Date.now() - begun
      assert.isAbove(slowed, 0, "the state directory's open was not slowed")
      assert.strictEqual(refused._tag, "EngineNotFound")
      assert.include(
        refused._tag === "EngineNotFound" ? refused.reason : "",
        "could not be opened before the wait ended"
      )
      // With the open left out of the wait, it would have ended after the open's 500 ms.
      assert.isBelow(took, 250)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 10_000)

  it.live(
    "bounds xrio status's resolving of the state directory by the same wait as its looks",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const begun = Date.now()
        let slowed = 0
        const looked = yield* onEntryReads(
          slowOpen(directory, () => slowed += 1),
          EngineCommands.lookWithin(directory, Duration.millis(50))
        )
        const took = Date.now() - begun
        assert.isAbove(slowed, 0, "the state directory's resolving was not slowed")
        assert.deepStrictEqual(looked, { opened: directory, found: { _tag: "Unknown" } })
        // Resolved outside the wait, it would have ended after the 500 ms of the folder's `stat`.
        assert.isBelow(took, 250)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  it.live(
    "has xrio status say it could not tell whether an Engine holds the state directory, with 3",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const lock = join(directory, EngineRecord.lockFileName)
        writeFileSync(lock, "", { mode: 0o600 })
        // Every check of the lock file takes longer than the command's 10 s.
        const ran = yield* xrio(["status"], {
          env: { XRIO_STATE_DIRECTORY: directory },
          fileSystem: (fs) => ({
            lstat: (path) => path === lock ? Effect.delay(fs.lstat(path), Duration.seconds(12)) : fs.lstat(path)
          })
        })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        assert.include(ran.stderr, printableLine(`Whether an Engine holds ${directory} could not be told within 10s`))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "has a refused xrio serve say it did not ask the first Engine for its proof when its look cannot tell",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const lock = join(directory, EngineRecord.lockFileName)
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        // The start's own check of the lock answers; each one after it, the look's, takes longer than its 3 s.
        let checks = 0
        const ran = yield* xrio(["serve"], {
          env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: directory },
          fileSystem: (fs) => ({
            lstat: (path) =>
              path === lock && checks++ > 0 ? Effect.delay(fs.lstat(path), Duration.seconds(5)) : fs.lstat(path)
          })
        })
        assert.strictEqual(ran.code, engineRunning, ran.stderr)
        assert.include(ran.stderr, ", and was not asked for its proof in time")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.effect(
    "takes a key file gone with its Engine, after the record was read, for no Engine",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const scope = yield* Scope.make()
        yield* EngineRecord.hold(directory).pipe(Scope.provide(scope))
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        // When the look comes to the key file, which is not there, the Engine has just stopped: its lock is free. The
        // key file is read by its lstat, or on Windows through one handle.
        let stopped = false
        const found = yield* onEntryReads(
          aroundEntryRead(
            join(directory, KeyFile.fileName),
            (read) =>
              Effect.andThen(Effect.andThen(Scope.close(scope, Exit.void), Effect.sync(() => stopped = true)), read)
          ),
          Finder.look(directory)
        )
        assert.isTrue(stopped, "the key file was not read")
        assert.deepStrictEqual(found, { _tag: "None" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(entriesLooked)(
    "takes a record replaced as it was read for none, so that a look finds an Engine still starting",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        // The record's first `lstat` gives another file's entry, as when a new Engine renamed its own record into
        // place between that `lstat` and the open: the open's file is not the entry first read.
        const record = join(directory, EngineRecord.recordFileName)
        const other = join(directory, "other")
        writeFileSync(other, "", { mode: 0o600 })
        const live = yield* FileSystem.FileSystem
        const otherEntry = yield* live.lstat(other)
        let reads = 0
        const found = yield* onFileSystem(
          (fs) => ({ lstat: (path) => path === record && reads++ === 0 ? Effect.succeed(otherEntry) : fs.lstat(path) }),
          Finder.look(directory)
        )
        assert.deepStrictEqual(found, { _tag: "Starting" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("takes a key file gone while a new Engine takes over, with no record yet, for an Engine still starting", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
      const first = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
      yield* EngineRecord.hold(directory).pipe(Scope.provide(first))
      yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
      // When the look comes to the key file, which is not there, the first Engine stops and a second takes the
      // state directory, with no record and no key yet: as in a restart whose key was removed in between.
      const second = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
      const takeOver = Effect.andThen(
        Scope.close(first, Exit.void),
        EngineRecord.hold(directory).pipe(Scope.provide(second))
      ).pipe(Effect.provide(services), Effect.orDie)
      // Read by its lstat, or on Windows through one handle.
      let tookOver = false
      const found = yield* onEntryReads(
        aroundEntryRead(
          join(directory, KeyFile.fileName),
          (read) =>
            Effect.andThen(
              tookOver ? Effect.void : Effect.andThen(takeOver, Effect.sync(() => tookOver = true)),
              read
            )
        ),
        Finder.look(directory)
      )
      assert.isTrue(tookOver, "the key file was not read")
      assert.strictEqual(found._tag, "Starting")
      assert.isTrue(found._tag === "Starting" && found.keyFile?.missing === true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.runIf(entriesLooked)(
    "takes a key file replaced as it is read while the lock is held for an Engine still starting, with its problem",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        const keyFile = join(directory, KeyFile.fileName)
        writeFileSync(keyFile, "x\n", { mode: 0o600 })
        const other = join(directory, "other")
        writeFileSync(other, "", { mode: 0o600 })
        const live = yield* FileSystem.FileSystem
        const otherEntry = yield* live.lstat(other)
        // The key file's `lstat` gives another file's entry, as when a new Engine made its own key in that moment.
        const found = yield* onFileSystem(
          (fs) => ({ lstat: (path) => (path === keyFile ? Effect.succeed(otherEntry) : fs.lstat(path)) }),
          Finder.look(directory)
        )
        assert.strictEqual(found._tag, "Starting")
        assert.isTrue(found._tag === "Starting" && found.keyFile?.replaced === true)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("takes a key file missing under a stale record, as a new Engine holds the lock, for one starting", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      // A new Engine has taken the lock and not yet removed the killed one's record, and the key was removed in
      // between: the record is the killed one's, and the key file is not there.
      yield* EngineRecord.hold(directory)
      yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
      const found = yield* Finder.look(directory)
      assert.strictEqual(found._tag, "Starting")
      assert.isTrue(found._tag === "Starting" && found.keyFile?.missing === true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "has xrio status and xrio stop look again through a key file missing under a held lock, then name it, with 3",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // Held in this process with a record and no key file, which stays missing.
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        const keyFile = join(directory, KeyFile.fileName)
        for (const command of ["status", "stop"]) {
          const begun = Date.now()
          const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: directory } })
          assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
          assert.include(ran.stderr, printableLine(`The key file ${keyFile} cannot be used: there is none`))
          // It looked again through the wait before it named the key file.
          assert.isAtLeast(Date.now() - begun, 9_000)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "has findOrStart name a key file missing under a held lock once its wait ends, starting nothing",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        const started: Array<number> = []
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio: ["/nonexistent/xrio"],
            wait: Duration.millis(300),
            onStart: (pid) => started.push(pid)
          })
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          `the Engine that holds it was not found running in time, and the key file ${
            join(directory, KeyFile.fileName)
          } cannot be used: there is none`
        )
        assert.lengthOf(started, 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "has findOrStart name the key file of an Engine it started that holds the state directory with none",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // The Engine it starts is a holder that takes the lock and writes its record, makes no key file, and exits by
        // itself 10 s after writing its record, past the 5 s wait below. So nothing signals it: once it has ended and
        // been collected, its ID could name another process. Each is named as the finder spawns it, with its start read
        // then, so that its end is waited for by its process, on Linux by its start too, and not by the lock, which it
        // may not have taken yet.
        const started: Array<{ readonly pid: number; readonly started: string | undefined }> = []
        // Ended only when the system says no process has its ID or the one there has exited, or, on Linux, when the
        // start read there now is another: a start that cannot be read says neither.
        const ended = Effect.forEach(started, (holder) =>
          Effect.gen(function*() {
            if (yield* ProcessState.hasEnded(holder.pid)) return true
            const now = yield* ProcessState.startOf(holder.pid)
            return holder.started !== undefined && now !== undefined && now !== holder.started
          })).pipe(Effect.map((each) => each.every(Boolean)))
        const endsWithin20s = ended.pipe(
          Effect.repeat({ until: (all) => all, schedule: Schedule.spaced("100 millis") }),
          Effect.timeoutOption(Duration.seconds(20)),
          Effect.map(Option.isSome)
        )
        // Should the case fail before its own wait, the holder is still waited for, so that it does not outlive the test,
        // and a wait that cannot see it end says so.
        yield* Effect.addFinalizer(() =>
          Effect.flatMap(
            endsWithin20s,
            (confirmed) => confirmed ? Effect.void : Effect.die("the holder was not seen to end within 20 s")
          )
        )
        const refused = yield* Effect.flip(
          Finder.findOrStart(directory, {
            xrio: [process.execPath, EngineRecordProcess.path, directory, "http://127.0.0.1:2", "10000"],
            wait: Duration.seconds(5),
            onStart: (pid) => started.push({ pid, started: Effect.runSync(ProcessState.startOf(pid)) })
          })
        )
        assert.lengthOf(started, 1)
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          `the Engine that holds it was not found running in time, and the key file ${
            join(directory, KeyFile.fileName)
          } cannot be used: there is none`
        )
        // It ends by itself, with no signal from the test.
        assert.isTrue(yield* endsWithin20s, "the holder did not end by itself within 20 s")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The 5 s wait and up to 20 s for the holder's end, with the rest for the holder's start under load.
    60_000
  )

  it.live(
    "has xrio status and xrio stop name a key file an earlier look found missing when their last look is cut short",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        const record = join(directory, EngineRecord.recordFileName)
        const keyFile = join(directory, KeyFile.fileName)
        for (const command of ["status", "stop"]) {
          // The first look reads the record and finds the key file missing; every look after it is cut short by its
          // bound while it reads the record, by its lstat or on Windows through one handle, which takes longer than
          // the whole wait.
          let reads = 0
          const change = aroundEntryRead(
            record,
            (read) => Effect.suspend(() => reads++ > 0 ? Effect.delay(read, Duration.seconds(20)) : read)
          )
          const ran = yield* xrio([command], {
            env: { XRIO_STATE_DIRECTORY: directory },
            fileSystem: change.fileSystem,
            entryCalls: change.entryCalls
          })
          assert.isAbove(reads, 1, `${command} read the record once`)
          assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
          assert.include(ran.stderr, printableLine(`The key file ${keyFile} cannot be used: there is none`))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "has findOrStart name a key file an earlier look found missing when its last look cannot tell",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: "http://127.0.0.1:2" })
        const lock = join(directory, EngineRecord.lockFileName)
        // The first look checks the lock twice, the second time once it found the key file missing; every check of
        // the lock after those is slower than the whole wait, so the looks after the first end before it. The wait
        // leaves the first look time to end by itself under load.
        let checks = 0
        const refused = yield* Effect.flip(
          onFileSystem(
            (fs) => ({
              lstat: (path) =>
                path === lock && checks++ >= 2 ? Effect.delay(fs.lstat(path), Duration.seconds(5)) : fs.lstat(path)
            }),
            Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"], wait: Duration.seconds(2) })
          )
        )
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          `the key file ${join(directory, KeyFile.fileName)} cannot be used: there is none`
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "has findOrStart drop a key file problem once a later look reads the key file",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // Nothing listens at the record's URL, so every look that reads the key file is refused at once.
        const reason = yield* keyBackThenNoAnswer(directory, "http://127.0.0.1:2", Duration.millis(600))
        assert.include(reason, "was not found running in time")
        assert.notInclude(reason, "key file")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "has findOrStart drop a key file problem once a later look reads the key file, though its bound ends it after",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const { port, requests } = yield* silentListener
        // The wait is under the proof request's own 2 s, so that the look's bound, not that request's timeout,
        // ends each look after the first once it has read the key file; and long enough that the first look ends
        // by itself under load and the next reaches the key file's read.
        const reason = yield* keyBackThenNoAnswer(directory, `http://127.0.0.1:${port}`, Duration.millis(1500))
        assert.include(reason, "was not found running in time")
        assert.notInclude(reason, "key file")
        assert.include(requests, "POST /v1/engine/proof")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "takes a look that the end it is given cuts short after it read the key file for one that read it",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const { port, requests } = yield* silentListener
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: process.pid, url: `http://127.0.0.1:${port}` })
        writeFileSync(join(directory, KeyFile.fileName), `${Redacted.value(makeEngineKey())}\n`, { mode: 0o600 })
        // The end comes while the look waits for the Engine's proof, well within its bound and the request's 2 s,
        // as the exit of an Engine `findOrStart` started ends a look.
        const found = yield* Finder.look(directory, Duration.seconds(5), Effect.sleep(Duration.millis(500)))
        assert.deepStrictEqual(found, { _tag: "Starting", keyRead: true })
        assert.include(requests, "POST /v1/engine/proof")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )
})
