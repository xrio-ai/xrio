// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Schema } from "effect"
import { execFileSync } from "node:child_process"
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import * as StorageState from "../src/StorageState.ts"
import * as Version1Fixture from "./StorageStateVersion1Fixture.ts"

const temporaryState = Effect.fn("StorageStateTest.temporaryState")(() =>
  Effect.acquireRelease(
    Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "xrio-state-")))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
  )
)
const probe = Effect.fn("StorageStateTest.probe")(function*(directory: string) {
  const output = yield* Effect.sync(() =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("./StorageStateProcess.ts", import.meta.url)), directory, "probe"],
      { env: {}, encoding: "utf8", timeout: 5_000, maxBuffer: 4_096 }
    )
  )
  return yield* Schema.decodeUnknownEffect(
    Schema.Union([
      Schema.Struct({ errorTag: Schema.Literal("StorageStateUnavailable") }),
      Schema.Struct({ root: Schema.Struct({ rootId: Schema.String, rootPath: Schema.String }) })
    ]),
    { onExcessProperty: "error" }
  )(JSON.parse(output))
})

describe.skipIf(process.getuid === undefined)("durable storage ownership state", () => {
  it.effect("releases native admission after holder and queued caller interruption", () =>
    Effect.scoped(Effect.gen(function*() {
      const state = yield* StorageState.make({ directory: yield* temporaryState() })
      const entered = yield* Deferred.make<void>()
      const holder = yield* state.withNativeAdmission(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
      ).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      let invoked = false
      const waiting = yield* Deferred.make<void>()
      const queued = yield* Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(state.withNativeAdmission(Effect.sync(() => {
          invoked = true
        }))),
        Effect.forkChild
      )
      yield* Deferred.await(waiting)
      yield* Effect.yieldNow
      assert.isFalse(invoked)
      yield* Fiber.interrupt(queued)
      yield* Fiber.interrupt(holder)
      assert.isFalse(invoked)
      assert.strictEqual(yield* state.withNativeAdmission(Effect.succeed("admitted")), "admitted")
      const failure = yield* state.withNativeAdmission(
        new StorageState.StorageStateUnavailable({ reason: "fixture admission failure" })
      ).pipe(Effect.result)
      assert.strictEqual(failure._tag, "Failure")
      assert.strictEqual(yield* state.withNativeAdmission(Effect.succeed("admitted again")), "admitted again")
    })))
  it.effect("admits recorded discard without any fabricated browser status", () =>
    Effect.gen(function*() {
      const record = {
        rootId: "0".repeat(32),
        rootPath: "/private/storage",
        runId: "1".repeat(32),
        phase: "DiscardRecorded"
      }
      assert.deepStrictEqual(
        yield* Schema.decodeUnknownEffect(StorageState.Record, { onExcessProperty: "error" })(record),
        record
      )
      assert.strictEqual(
        (yield* Schema.decodeUnknownEffect(StorageState.Record, { onExcessProperty: "error" })({
          ...record,
          browserStatus: 0
        }).pipe(Effect.result))._tag,
        "Failure"
      )
    }))
  it.effect("requires explicit version-1 migration and preserves every admitted obligation", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const fixture = yield* Version1Fixture.create(directory, [
        { runId: "1".repeat(32), phase: "Reserved", browserStatus: null },
        { runId: "2".repeat(32), phase: "LaunchRequested", browserStatus: null },
        { runId: "3".repeat(32), phase: "RemovalRecorded", browserStatus: 9 * 256 }
      ])
      const before = yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`))
      assert.strictEqual((yield* Effect.flip(StorageState.make({ directory })))._tag, "StorageStateUnavailable")
      assert.deepStrictEqual(yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`)), before)
      yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory, migration: "Version1" })
        assert.deepStrictEqual(state.root, fixture.root)
        assert.deepStrictEqual(yield* state.list(), fixture.records)
      }))
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(state.root, fixture.root)
      assert.deepStrictEqual(yield* state.list(), fixture.records)
    })))
  it.effect.each([
    "application",
    "version",
    "extra-schema",
    "invalid-root",
    "second-root",
    "discard-phase",
    "pending-status",
    "missing-status",
    "invalid-status",
    "wal"
  ])(
    "refuses incompatible version-1 migration without changing bytes: %s",
    (kind) =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* temporaryState()
        yield* Version1Fixture.create(directory, [
          { runId: "1".repeat(32), phase: "Reserved", browserStatus: null },
          { runId: "2".repeat(32), phase: "RemovalRecorded", browserStatus: 9 * 256 }
        ])
        yield* Effect.sync(() => {
          const fixture = new DatabaseSync(`${directory}/storage-state.sqlite`)
          try {
            if (kind === "application") fixture.exec("PRAGMA application_id = 0")
            else if (kind === "version") fixture.exec("PRAGMA user_version = 3")
            else if (kind === "extra-schema") fixture.exec("CREATE TABLE unrelated (value TEXT) STRICT")
            else if (kind === "invalid-root") fixture.exec("UPDATE root SET rootPath = '/unrelated'")
            else if (kind === "second-root") fixture.exec("INSERT INTO root SELECT * FROM root")
            else if (kind === "wal") fixture.exec("PRAGMA journal_mode = WAL")
            else {
              fixture.exec("PRAGMA ignore_check_constraints = ON")
              if (kind === "discard-phase") {
                fixture.exec("UPDATE runs SET phase = 'DiscardRecorded' WHERE phase = 'Reserved'")
              } else if (kind === "pending-status") {
                fixture.exec("UPDATE runs SET browserStatus = 9 WHERE phase = 'Reserved'")
              } else if (kind === "missing-status") {
                fixture.exec("UPDATE runs SET browserStatus = NULL WHERE phase = 'RemovalRecorded'")
              } else fixture.exec("UPDATE runs SET browserStatus = 65 WHERE phase = 'RemovalRecorded'")
            }
          } finally {
            fixture.close()
          }
        })
        const before = yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`))
        assert.strictEqual(
          (yield* Effect.flip(StorageState.make({ directory, migration: "Version1" })))._tag,
          "StorageStateUnavailable"
        )
        assert.deepStrictEqual(yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`)), before)
      }))
  )
  it.effect("retains every version-1 obligation when its record count exceeds admission", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      yield* Version1Fixture.create(
        directory,
        Array.from({ length: 10_001 }, (_, index) => ({
          runId: index.toString(16).padStart(32, "0"),
          phase: "Reserved" as const,
          browserStatus: null
        }))
      )
      const before = yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`))
      assert.strictEqual(
        (yield* Effect.flip(StorageState.make({ directory, migration: "Version1" })))._tag,
        "StorageStateUnavailable"
      )
      assert.deepStrictEqual(yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`)), before)
    })))
  it.effect("reads a single retained Run without supplying historical status for absence", () =>
    Effect.scoped(Effect.gen(function*() {
      const state = yield* StorageState.make({ directory: yield* temporaryState() })
      const first = yield* state.reserve()
      const second = yield* state.reserve()
      yield* state.requestLaunch(second.runId)
      assert.deepStrictEqual(yield* state.get(first.runId), { ...first, phase: "Reserved" })
      assert.deepStrictEqual(yield* state.get(second.runId), { ...second, phase: "LaunchRequested" })
      assert.strictEqual(yield* state.get("f".repeat(32)), undefined)
      assert.strictEqual((yield* Effect.flip(state.get("invalid")))._tag, "StorageStateUnavailable")
      assert.strictEqual((yield* state.list()).length, 2)
    })))
  it.effect("reopens the same Root and reserved obligation after the caller closes", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const first = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const run = yield* state.reserve()
        assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "Reserved" }])
        return { root: state.root, run }
      }))
      const reopened = yield* StorageState.make({ directory })
      assert.deepStrictEqual(reopened.root, first.root)
      assert.deepStrictEqual(yield* reopened.list(), [{ ...first.run, phase: "Reserved" }])
    })))
  it.effect("records launch intent durably and refuses an unknown Run", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const allocated = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const run = yield* state.reserve()
        yield* state.requestLaunch(run.runId)
        yield* state.requestLaunch(run.runId)
        assert.strictEqual((yield* Effect.flip(state.requestLaunch("f".repeat(32))))._tag, "StorageStateUnavailable")
        return run
      }))
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(yield* state.list(), [{ ...allocated, phase: "LaunchRequested" }])
    })))
  it.effect("refuses replacement state when the previous Root survives missing metadata", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const run = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const reserved = yield* state.reserve()
        yield* state.requestLaunch(reserved.runId)
        return reserved
      }))
      yield* Effect.promise(() => mkdir(run.rootPath, { mode: 0o700 }))
      yield* Effect.promise(() => writeFile(`${run.rootPath}/sentinel`, "retained ownership"))
      yield* Effect.promise(() => rename(`${directory}/storage-state.sqlite`, `${directory}/previous.sqlite`))
      const preserved = yield* Effect.promise(() => readFile(`${directory}/previous.sqlite`))
      assert.strictEqual((yield* Effect.flip(StorageState.make({ directory })))._tag, "StorageStateUnavailable")
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${run.rootPath}/sentinel`, "utf8")),
        "retained ownership"
      )
      assert.deepStrictEqual(yield* Effect.promise(() => readFile(`${directory}/previous.sqlite`)), preserved)
      assert.strictEqual(
        yield* Effect.promise(() =>
          stat(`${directory}/storage-state.sqlite`).then(
            () => "present",
            (failure: unknown) => failure instanceof Error && "code" in failure ? failure.code : "unknown"
          )
        ),
        "ENOENT"
      )
    })))
  it.effect("rejects a corrupt pending record instead of dropping its unexpected status", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        yield* state.reserve()
      }))
      yield* Effect.sync(() => {
        const fixture = new DatabaseSync(`${directory}/storage-state.sqlite`)
        try {
          fixture.exec("PRAGMA ignore_check_constraints = ON; UPDATE runs SET browserStatus = 9")
        } finally {
          fixture.close()
        }
      })
      assert.strictEqual((yield* Effect.flip(StorageState.make({ directory })))._tag, "StorageStateUnavailable")
    })))
  it.effect("rejects a foreign WAL format without changing its database bytes", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const path = `${directory}/storage-state.sqlite`
      yield* Effect.sync(() => {
        const fixture = new DatabaseSync(path)
        try {
          fixture.exec(
            "PRAGMA journal_mode = WAL; CREATE TABLE unrelated (value TEXT) STRICT; INSERT INTO unrelated VALUES ('preserved')"
          )
        } finally {
          fixture.close()
        }
      })
      yield* Effect.promise(() => chmod(path, 0o600))
      const preserved = yield* Effect.promise(() => readFile(path))
      assert.strictEqual((yield* Effect.flip(StorageState.make({ directory })))._tag, "StorageStateUnavailable")
      assert.deepStrictEqual(yield* Effect.promise(() => readFile(path)), preserved)
    })))
  it.effect("bounds new obligations without dropping existing ones when capacity is lower", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const runs = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory, maximumRuns: 2 })
        const first = yield* state.reserve()
        const second = yield* state.reserve()
        assert.strictEqual((yield* Effect.flip(state.reserve()))._tag, "StorageStateUnavailable")
        return [first.runId, second.runId].toSorted()
      }))
      const state = yield* StorageState.make({ directory, maximumRuns: 1 })
      assert.deepStrictEqual((yield* state.list()).map((entry) => entry.runId), runs)
      assert.strictEqual((yield* Effect.flip(state.reserve()))._tag, "StorageStateUnavailable")
    })))

  it.effect.each([0, -1, 1.5, 10_001, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid capacity before file creation: %s",
    (maximumRuns) =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* temporaryState()
        assert.strictEqual(
          (yield* Effect.flip(StorageState.make({ directory, maximumRuns })))._tag,
          "StorageStateUnavailable"
        )
        assert.strictEqual(
          yield* Effect.promise(() =>
            stat(`${directory}/storage-state.sqlite`).then(
              () => "present",
              (failure: unknown) => failure instanceof Error && "code" in failure ? failure.code : "unknown"
            )
          ),
          "ENOENT"
        )
      }))
  )
  it.effect("rejects excess configuration before creating state", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const configuration = { directory, ignored: true }
      assert.strictEqual((yield* Effect.flip(StorageState.make(configuration)))._tag, "StorageStateUnavailable")
      assert.strictEqual(
        yield* Effect.promise(() =>
          stat(`${directory}/storage-state.sqlite`).then(() => "present", (failure: unknown) =>
            failure instanceof Error && "code" in failure ? failure.code : "unknown")
        ),
        "ENOENT"
      )
    })))
  it.effect("checks the generated Root byte bound before filesystem admission", () =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flip(StorageState.make({ directory: "/" + "x".repeat(4_047) }))
      assert.strictEqual(error.reason, "Ownership Root path exceeds the native path contract")
    })))
  it.effect("excludes a second caller and releases its SQLite lock on close", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const first = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        const error = yield* Effect.flip(StorageState.make({ directory }))
        assert.strictEqual(error._tag, "StorageStateUnavailable")
        const run = yield* state.reserve()
        return { root: state.root, run }
      }))
      const state = yield* StorageState.make({ directory })
      assert.deepStrictEqual(state.root, first.root)
      assert.deepStrictEqual(yield* state.list(), [{ ...first.run, phase: "Reserved" }])
    })))
  it.effect("keeps external callers excluded after rejecting a second local owner", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const root = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        assert.deepStrictEqual(yield* probe(directory), { errorTag: "StorageStateUnavailable" })
        assert.strictEqual((yield* Effect.flip(StorageState.make({ directory })))._tag, "StorageStateUnavailable")
        assert.deepStrictEqual(yield* probe(directory), { errorTag: "StorageStateUnavailable" })
        yield* state.reserve()
        return state.root
      }))
      assert.deepStrictEqual(yield* probe(directory), { root })
    })))
  it.effect("does not infer retirement from an absent directory or an unstarted Run", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      const state = yield* StorageState.make({ directory })
      const run = yield* state.reserve()
      assert.strictEqual((yield* Effect.flip(state.retire(run.runId, "/absent-owner")))._tag, "StorageStateUnavailable")
      yield* state.requestLaunch(run.runId)
      const error = yield* Effect.flip(state.retire(run.runId, "/absent-owner"))
      assert.strictEqual(error._tag, "StorageOwnershipRetainedError")
      assert.deepStrictEqual(yield* state.list(), [{ ...run, phase: "LaunchRequested" }])
    })))
  it.effect.each([
    "directory-permission",
    "directory-symlink",
    "empty",
    "garbage",
    "file-permission",
    "file-symlink",
    "dangling-file-symlink",
    "hardlink",
    "journal-symlink",
    "wal",
    "shm"
  ])(
    "rejects unsafe state admission without erasing fixture bytes: %s",
    (kind) =>
      Effect.scoped(Effect.gen(function*() {
        const directory = yield* temporaryState()
        const path = `${directory}/storage-state.sqlite`
        const sentinel = `${directory}/sentinel`
        yield* Effect.promise(() => writeFile(sentinel, "preserved", { mode: 0o600 }))
        let configured = directory
        if (kind === "directory-permission") yield* Effect.promise(() => chmod(directory, 0o750))
        else if (kind === "directory-symlink") {
          configured = `${directory}/alias`
          yield* Effect.promise(() => symlink(directory, configured))
        } else if (kind === "file-symlink" || kind === "dangling-file-symlink") {
          yield* Effect.promise(() => symlink(kind === "file-symlink" ? sentinel : `${directory}/absent`, path))
        } else if (kind === "hardlink") yield* Effect.promise(() => link(sentinel, path))
        else if (kind === "journal-symlink") yield* Effect.promise(() => symlink(sentinel, path + "-journal"))
        else if (kind === "wal" || kind === "shm") {
          yield* Effect.promise(() => writeFile(path + "-" + kind, "preserved", { mode: 0o600 }))
        } else {yield* Effect.promise(() =>
            writeFile(path, kind === "empty" ? "" : "preserved", { mode: kind === "file-permission" ? 0o640 : 0o600 })
          )}
        assert.strictEqual(
          (yield* Effect.flip(StorageState.make({ directory: configured })))._tag,
          "StorageStateUnavailable"
        )
        assert.strictEqual(yield* Effect.promise(() => readFile(sentinel, "utf8")), "preserved")
      }))
  )
  it.effect.each([
    "version",
    "application",
    "extra-schema",
    "missing-root",
    "second-root",
    "invalid-root",
    "invalid-run"
  ])("retains incompatible persisted state: %s", (kind) =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        yield* state.reserve()
      }))
      yield* Effect.sync(() => {
        const fixture = new DatabaseSync(`${directory}/storage-state.sqlite`)
        try {
          if (kind === "version") fixture.exec("PRAGMA user_version = 3")
          else if (kind === "application") fixture.exec("PRAGMA application_id = 0")
          else if (kind === "extra-schema") fixture.exec("CREATE TABLE other (value TEXT)")
          else if (kind === "missing-root") fixture.exec("DELETE FROM root")
          else if (kind === "second-root") fixture.exec("INSERT INTO root SELECT * FROM root")
          else if (kind === "invalid-root") fixture.exec("UPDATE root SET rootPath = '/unrelated'")
          else fixture.exec("UPDATE runs SET runId = 'invalid'")
        } finally {
          fixture.close()
        }
      })
      const before = yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`))
      const result = yield* Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory })
        return yield* state.list()
      })).pipe(Effect.flip)
      assert.strictEqual(result._tag, "StorageStateUnavailable")
      assert.deepStrictEqual(yield* Effect.promise(() => readFile(`${directory}/storage-state.sqlite`)), before)
    })))
  it.effect("rejects a copied state directory and changed live file identity", () =>
    Effect.scoped(Effect.gen(function*() {
      const original = yield* temporaryState()
      const copied = yield* temporaryState()
      yield* Effect.scoped(StorageState.make({ directory: original }))
      yield* Effect.promise(() => copyFile(`${original}/storage-state.sqlite`, `${copied}/storage-state.sqlite`))
      assert.strictEqual((yield* Effect.flip(StorageState.make({ directory: copied })))._tag, "StorageStateUnavailable")
      const state = yield* StorageState.make({ directory: original })
      yield* Effect.promise(() => rename(`${original}/storage-state.sqlite`, `${original}/old.sqlite`))
      yield* Effect.promise(() => writeFile(`${original}/storage-state.sqlite`, "replacement", { mode: 0o600 }))
      assert.strictEqual((yield* Effect.flip(state.reserve()))._tag, "StorageStateUnavailable")
      assert.strictEqual(
        yield* Effect.promise(() => readFile(`${original}/storage-state.sqlite`, "utf8")),
        "replacement"
      )
    })))
  it.effect("creates private state and leaves the caller's unrelated bytes intact", () =>
    Effect.scoped(Effect.gen(function*() {
      const directory = yield* temporaryState()
      yield* Effect.promise(() => mkdir(`${directory}/neighbor`, { mode: 0o700 }))
      yield* Effect.promise(() => writeFile(`${directory}/neighbor/sentinel`, "preserved"))
      const state = yield* StorageState.make({ directory })
      const first = yield* state.reserve()
      const second = yield* state.reserve()
      assert.notStrictEqual(first.runId, second.runId)
      assert.match(first.runId, /^[0-9a-f]{32}$/)
      assert.strictEqual((yield* Effect.promise(() => stat(`${directory}/storage-state.sqlite`))).mode & 0o7777, 0o600)
      assert.strictEqual(yield* Effect.promise(() => readFile(`${directory}/neighbor/sentinel`, "utf8")), "preserved")
    })))
  it.effect.prop("retained record parsing admits status only after removal", [
    Schema.Literals(["Reserved", "LaunchRequested", "RemovalRecorded", "DiscardRecorded", "Unknown"]),
    Schema.Int
  ], ([phase, browserStatus]) =>
    Effect.gen(function*() {
      const result = yield* Schema.decodeUnknownEffect(StorageState.Record, { onExcessProperty: "error" })({
        rootId: "0".repeat(32),
        rootPath: "/private/storage",
        runId: "1".repeat(32),
        phase,
        browserStatus
      }).pipe(Effect.result)
      const terminal = new Set(Array.from({ length: 256 }, (_, code) => code * 256))
      for (let signal = 1; signal <= 64; signal++) {
        terminal.add(signal)
        terminal.add(signal + 128)
      }
      assert.strictEqual(
        result._tag,
        phase === "RemovalRecorded" && terminal.has(browserStatus) ? "Success" : "Failure"
      )
    }))
})

it.effect.skipIf(process.getuid !== undefined)(
  "rejects unsupported ownership before opening a filesystem path",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flip(StorageState.make({ directory: "/private/state" }))
      assert.strictEqual(error.reason, "Private ownership state requires POSIX file ownership")
    }))
)

it.effect.prop(
  "admits only an explicit known migration choice",
  [Schema.String],
  ([migration]) =>
    Effect.gen(function*() {
      const result = yield* Schema.decodeUnknownEffect(StorageState.Options, { onExcessProperty: "error" })({
        directory: "/private",
        migration
      }).pipe(Effect.result)
      assert.strictEqual(result._tag, ["Refuse", "Version1"].includes(migration) ? "Success" : "Failure")
    })
)
