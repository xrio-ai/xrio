// SPDX-License-Identifier: AGPL-3.0-only
import { Scopes, StorageOwnership } from "@xrio/driver"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Context, Effect, Layer, Schema } from "effect"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  type Stats
} from "node:fs"
import { DatabaseSync } from "node:sqlite"

const rootFields = {
  rootId: NodeBrowserOwner.OwnedRun.fields.rootId,
  rootPath: NodeBrowserOwner.OwnedRun.fields.rootPath
}
const Root = Schema.Struct(rootFields)
const Pending = Schema.Struct({
  ...NodeBrowserOwner.OwnedRun.fields,
  phase: Schema.Literals(["Reserved", "LaunchRequested"])
})
const RemovalRecorded = Schema.Struct({
  ...NodeBrowserOwner.OwnedRun.fields,
  phase: Schema.Literal("RemovalRecorded"),
  browserStatus: StorageOwnership.TerminalStatus
})
/** Validated retained ownership state; status belongs only to an observed removal. */
export const Record = Schema.Union([Pending, RemovalRecorded])
const Row = Schema.Union([
  Schema.Struct({
    runId: NodeBrowserOwner.OwnedRun.fields.runId,
    phase: Pending.fields.phase,
    browserStatus: Schema.Null
  }),
  Schema.Struct({
    runId: NodeBrowserOwner.OwnedRun.fields.runId,
    phase: RemovalRecorded.fields.phase,
    browserStatus: StorageOwnership.TerminalStatus
  })
])
const rootTable = "CREATE TABLE root (rootId TEXT NOT NULL, rootPath TEXT NOT NULL) STRICT"
const runTable =
  "CREATE TABLE runs (runId TEXT PRIMARY KEY NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('Reserved', 'LaunchRequested', 'RemovalRecorded')), browserStatus INTEGER, CHECK ((phase = 'RemovalRecorded' AND browserStatus IS NOT NULL) OR (phase != 'RemovalRecorded' AND browserStatus IS NULL))) STRICT"
const maximumRecords = 10_000
const maximumBytes = 16 * 1024 * 1024

/** A retained allocation/launch obligation or durable removal awaiting proof acknowledgment. */
export type Record = typeof Record.Type

/** Configuration for private, local ownership state. The directory must already exist. */
export const Options = Schema.Struct({
  directory: NodeBrowserOwner.OwnedRun.fields.rootPath,
  maximumRuns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumRecords })))
})

/** Durable caller state could not be admitted or committed; retain all existing obligations. */
export class StorageStateUnavailable extends Schema.TaggedError<StorageStateUnavailable>()("StorageStateUnavailable", {
  reason: Schema.String
}) {}

/** SQLite ownership obligations, separate from native filesystem and writer authority. */
export class StorageState extends Context.Service<StorageState, {
  /** Stable Root identity and location, recorded before native initialization. */
  readonly root: typeof Root.Type
  /** Commit a fresh Run obligation before native allocation or browser birth. */
  readonly reserve: () => Effect.Effect<typeof NodeBrowserOwner.OwnedRun.Type, StorageStateUnavailable>
  /** Read retained obligations, including after caller restart. */
  readonly list: () => Effect.Effect<ReadonlyArray<Record>, StorageStateUnavailable>
  /** Commit launch intent before invoking any browser owner; repeatable while pending. */
  readonly requestLaunch: (runId: string) => Effect.Effect<void, StorageStateUnavailable>
  /**
   * Check native removal, commit its result, confirm proof acknowledgment and
   * only then forget the obligation. Resume recorded removals without re-removal.
   */
  readonly retire: (
    runId: string,
    ownerPath: string
  ) => Effect.Effect<
    number,
    | StorageStateUnavailable
    | StorageOwnership.StorageOwnershipRetainedError
    | NodeStorageOwnership.StorageOwnershipConfigurationError
  >
}>()("xrio/engine/StorageState") {}

const unavailable = (reason: string) => new StorageStateUnavailable({ reason })
const sql = Effect.fn("StorageState.sql")(<A>(operation: () => A) =>
  Effect.try({ try: operation, catch: () => unavailable("Ownership state could not be read or durably committed") })
)
const decodeRoot = Schema.decodeUnknownEffect(Root, { onExcessProperty: "error" })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row).check(Schema.isMaxLength(maximumRecords)), {
  onExcessProperty: "error"
})
const sameIdentity = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino
const privateDirectory = (entry: Stats, uid: number) =>
  entry.isDirectory() && entry.uid === uid && (entry.mode & 0o7777) === 0o700
const privateFile = (entry: Stats, uid: number) =>
  entry.isFile() && entry.uid === uid && entry.nlink === 1 && (entry.mode & 0o7777) === 0o600

/** Open one scoped, exclusive SQLite owner. Closing releases its cooperating caller lock. */
export const make = Effect.fn("StorageState.make")(function*(input: typeof Options.Type) {
  const { directory, maximumRuns = maximumRecords } = yield* Schema.decodeUnknownEffect(Options, {
    onExcessProperty: "error"
  })(input).pipe(
    Effect.mapError(() => unavailable("Invalid ownership state configuration"))
  )
  if (process.getuid === undefined) return yield* unavailable("Private ownership state requires POSIX file ownership")
  const uid = process.getuid()
  const rootId = yield* sql(() => randomBytes(16).toString("hex"))
  const candidate = yield* decodeRoot({ rootId, rootPath: `${directory}/browser-storage-${rootId}` }).pipe(
    Effect.mapError(() => unavailable("Ownership Root path exceeds the native path contract"))
  )
  const path = `${directory}/storage-state.sqlite`
  const directoryEntry = yield* sql(() => lstatSync(directory))
  if (!privateDirectory(directoryEntry, uid) || (yield* sql(() => realpathSync(directory))) !== directory) {
    return yield* unavailable("Ownership state requires a canonical private directory owned by this account")
  }
  const initial = yield* sql(() => lstatSync(path, { throwIfNoEntry: false }))
  if (initial !== undefined && (!privateFile(initial, uid) || initial.size === 0 || initial.size > maximumBytes)) {
    return yield* unavailable("Existing ownership state is unsafe or uninitialized; it cannot be replaced")
  }
  if (initial === undefined) {
    const names = yield* sql(() => readdirSync(directory))
    if (names.some((name) => name.startsWith("browser-storage-") || name.startsWith("storage-state.sqlite"))) {
      return yield* unavailable(
        "Missing ownership state has retained storage or metadata residue; no replacement is allowed"
      )
    }
  }
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const entry = yield* sql(() => lstatSync(path + suffix, { throwIfNoEntry: false }))
    if (entry !== undefined && (suffix !== "-journal" || !privateFile(entry, uid))) {
      return yield* unavailable("Existing SQLite sidecar is incompatible or unsafe")
    }
  }
  // Ordinary close() of an existing SQLite inode cancels every POSIX lock
  // held by this process. SQLite alone manages its existing descriptors.
  const fileEntry = initial === undefined
    ? yield* sql(() => {
      const descriptor = openSync(
        path,
        constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL,
        0o600
      )
      try {
        const entry = fstatSync(descriptor)
        fsyncSync(descriptor)
        return entry
      } finally {
        closeSync(descriptor)
      }
    })
    : initial
  if (!privateFile(fileEntry, uid) || (initial !== undefined && !sameIdentity(initial, fileEntry))) {
    return yield* unavailable("Ownership state identity changed during admission")
  }
  const synchronizeDirectory = () => {
    const descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
  }
  if (initial === undefined) yield* sql(synchronizeDirectory)
  const database = yield* Effect.acquireRelease(
    sql(() => new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false, timeout: 0 })),
    (connection) => sql(() => connection.close()).pipe(Effect.orDie)
  )
  const checkIdentity = Effect.fn("StorageState.checkIdentity")(function*() {
    const currentDirectory = yield* sql(() => lstatSync(directory))
    const currentFile = yield* sql(() => lstatSync(path))
    if (
      !privateDirectory(currentDirectory, uid) || !privateFile(currentFile, uid) ||
      !sameIdentity(directoryEntry, currentDirectory) || !sameIdentity(fileEntry, currentFile) || (yield* sql(() =>
          realpathSync(directory)
        )) !== directory
    ) {
      return yield* unavailable("Ownership state physical identity or private permissions changed")
    }
    return yield* Effect.void
  })
  yield* checkIdentity()
  yield* sql(() => database.enableDefensive(true))
  const journalMode = yield* sql(() => database.prepare("PRAGMA journal_mode").get())
  yield* Schema.decodeUnknownEffect(Schema.Struct({ journal_mode: Schema.Literal("delete") }))(journalMode).pipe(
    Effect.mapError(() =>
      unavailable("Ownership state journal mode is incompatible; no automatic conversion is allowed")
    )
  )
  yield* sql(() =>
    database.exec(
      "PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;"
    )
  )
  if (initial === undefined) {
    yield* sql(() => {
      database.exec(`${rootTable}; ${runTable}; PRAGMA application_id = 1481787727; PRAGMA user_version = 1;`)
      database.prepare("INSERT INTO root (rootId, rootPath) VALUES (?, ?)").run(candidate.rootId, candidate.rootPath)
    })
  }
  const metadata = yield* sql(() => ({
    application: database.prepare("PRAGMA application_id").get(),
    version: database.prepare("PRAGMA user_version").get()
  }))
  yield* Schema.decodeUnknownEffect(Schema.Struct({
    application: Schema.Struct({ application_id: Schema.Literal(1481787727) }),
    version: Schema.Struct({ user_version: Schema.Literal(1) })
  }))(metadata).pipe(
    Effect.mapError(() => unavailable("Ownership state format is incompatible; no automatic replacement is allowed"))
  )
  const schema = yield* sql(() =>
    database.prepare("SELECT name, type, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
  )
  yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({ name: Schema.Literal("root"), type: Schema.Literal("table"), sql: Schema.Literal(rootTable) }),
      Schema.Struct({ name: Schema.Literal("runs"), type: Schema.Literal("table"), sql: Schema.Literal(runTable) })
    ]),
    { onExcessProperty: "error" }
  )(schema).pipe(Effect.mapError(() => unavailable("Ownership state schema is incompatible")))
  const pageSize = yield* sql(() => database.prepare("PRAGMA page_size").get())
  yield* Schema.decodeUnknownEffect(Schema.Struct({ page_size: Schema.Literal(4096) }))(pageSize).pipe(
    Effect.mapError(() => unavailable("Ownership state page size is incompatible"))
  )
  const limit = yield* sql(() => database.prepare("PRAGMA max_page_count = 4096").get())
  yield* Schema.decodeUnknownEffect(Schema.Struct({ max_page_count: Schema.Literal(4096) }))(limit).pipe(
    Effect.mapError(() => unavailable("Ownership state exceeds its file bound"))
  )
  const roots = yield* sql(() => database.prepare("SELECT rootId, rootPath FROM root LIMIT 2").all())
  if (roots.length !== 1) return yield* unavailable("Ownership state must contain exactly one Root")
  const root = yield* decodeRoot(roots[0]).pipe(Effect.mapError(() => unavailable("Stored ownership Root is invalid")))
  if (root.rootPath !== `${directory}/browser-storage-${root.rootId}`) {
    return yield* unavailable("Stored Root does not belong to this state directory")
  }
  const initialRows = yield* sql(() =>
    database.prepare("SELECT runId, phase, browserStatus FROM runs ORDER BY runId LIMIT 10001").all()
  )
  yield* decodeRows(initialRows).pipe(
    Effect.mapError(() => unavailable("Stored ownership obligations are invalid or exceed the record bound"))
  )
  yield* sql(() => database.exec("COMMIT"))
  const reserve = Effect.fn("StorageState.reserve")(function*() {
    yield* checkIdentity()
    const runId = yield* sql(() => randomBytes(16).toString("hex"))
    const inserted = yield* sql(() =>
      database.prepare("INSERT INTO runs (runId, phase) SELECT ?, 'Reserved' WHERE (SELECT COUNT(*) FROM runs) < ?")
        .run(runId, maximumRuns)
    )
    if (inserted.changes !== 1) return yield* unavailable("Ownership state has no capacity for another retained Run")
    return { ...root, runId }
  })
  const list = Effect.fn("StorageState.list")(function*() {
    yield* checkIdentity()
    const rows = yield* sql(() =>
      database.prepare("SELECT runId, phase, browserStatus FROM runs ORDER BY runId LIMIT 10001").all()
    )
    const records = yield* decodeRows(rows).pipe(
      Effect.mapError(() => unavailable("Stored ownership obligations are invalid or exceed the record bound"))
    )
    return records.map((row): Record =>
      row.phase === "RemovalRecorded"
        ? {
          rootId: root.rootId,
          rootPath: root.rootPath,
          runId: row.runId,
          phase: row.phase,
          browserStatus: row.browserStatus
        }
        : { rootId: root.rootId, rootPath: root.rootPath, runId: row.runId, phase: row.phase }
    )
  })
  const requestLaunch = Effect.fn("StorageState.requestLaunch")(function*(runIdInput: string) {
    const runId = yield* Schema.decodeUnknownEffect(NodeBrowserOwner.OwnedRun.fields.runId)(runIdInput).pipe(
      Effect.mapError(() => unavailable("Invalid Run identity"))
    )
    yield* checkIdentity()
    const result = yield* sql(() =>
      database.prepare("UPDATE runs SET phase = 'LaunchRequested' WHERE runId = ? AND phase = 'Reserved'").run(runId)
    )
    if (result.changes === 1) return yield* Effect.void
    const row = yield* sql(() => database.prepare("SELECT runId, phase FROM runs WHERE runId = ?").get(runId))
    const record = yield* Schema.decodeUnknownEffect(Pending)({ ...root, ...row }).pipe(
      Effect.mapError(() => unavailable("The Run has no pending launch obligation"))
    )
    if (record.phase !== "LaunchRequested") return yield* unavailable("The Run has no pending launch obligation")
    return yield* Effect.void
  })
  const retire = Effect.fn("StorageState.retire")(function*(runIdInput: string, ownerPath: string) {
    const runId = yield* Schema.decodeUnknownEffect(NodeBrowserOwner.OwnedRun.fields.runId)(runIdInput).pipe(
      Effect.mapError(() => unavailable("Invalid Run identity"))
    )
    const records = yield* list()
    const record = records.find((entry) => entry.runId === runId)
    if (record === undefined || record.phase === "Reserved") {
      return yield* unavailable("The Run has no recorded launch or removal obligation")
    }
    const request = { ...root, runId }
    let browserStatus: number
    if (record.phase === "RemovalRecorded") {
      browserStatus = record.browserStatus
    } else {
      const removed = yield* NodeStorageOwnership.execute({ ownerPath, request: { ...request, action: "remove-run" } })
      if (removed.outcome !== "removed" || !("browserStatus" in removed)) {
        return yield* unavailable("The native command did not admit removal")
      }
      browserStatus = removed.browserStatus
      yield* checkIdentity()
      yield* sql(() =>
        database.prepare(
          "UPDATE runs SET phase = 'RemovalRecorded', browserStatus = ? WHERE runId = ? AND phase = 'LaunchRequested'"
        ).run(browserStatus, runId)
      )
      // Read-back admission precedes consumption even when another caller made
      // the same transition. A conflicting result can never erase recovery proof.
      const persisted = (yield* list()).find((entry) => entry.runId === runId)
      if (persisted?.phase !== "RemovalRecorded" || persisted.browserStatus !== browserStatus) {
        return yield* unavailable("The removal result was not durably recorded")
      }
    }
    yield* NodeStorageOwnership.execute({ ownerPath, request: { ...request, action: "acknowledge-run" } })
    yield* checkIdentity()
    yield* sql(() =>
      database.prepare("DELETE FROM runs WHERE runId = ? AND phase = 'RemovalRecorded' AND browserStatus = ?").run(
        runId,
        browserStatus
      )
    )
    if ((yield* list()).some((entry) => entry.runId === runId)) {
      return yield* unavailable("The acknowledged ownership obligation was not durably resolved")
    }
    return browserStatus
  })
  return StorageState.of({ root, reserve, list, requestLaunch, retire })
}, (effect) => Scopes.releaseOnFailure(effect))

/** The opt-in ownership state Layer; the production Engine does not provide it yet. */
export const layer = (options: typeof Options.Type) => Layer.effect(StorageState, make(options))
