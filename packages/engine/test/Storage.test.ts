// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Context, Effect, Exit, FileSystem, Layer, Logger, Path, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { execFile } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { kind } from "../src/Batcher.ts"
import * as Storage from "../src/Storage.ts"

// Steps that record, in a table the first creates, the order they ran in.
const steps: ReadonlyArray<Storage.Migration> = [1, 2, 3].map((step) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    if (step === 1) yield* sql`CREATE TABLE ran (step INTEGER NOT NULL)`
    yield* sql`INSERT INTO ran (step) VALUES (${step})`
  })
)

const StepRows = Schema.Array(Schema.Struct({ step: Schema.Int }))
const VersionRows = Schema.Tuple([Schema.Struct({ user_version: Schema.Int })])
const SchemaRows = Schema.Array(
  Schema.Struct({ type: Schema.String, name: Schema.String, sql: Schema.NullOr(Schema.String) })
)

/** The steps that ran in the database, in the order they ran. */
const ran = (storage: Storage.Storage["Service"]) =>
  storage.sql`SELECT step FROM ran ORDER BY rowid`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StepRows)),
    Effect.map((rows) => rows.map((row) => row.step))
  )

const versionOf = (storage: Storage.Storage["Service"]) =>
  storage.sql`PRAGMA user_version`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(VersionRows)),
    Effect.map(([row]) => row.user_version)
  )

/** Every table, index, view and trigger, as SQLite records it. */
const schemaOf = (storage: Storage.Storage["Service"]) =>
  storage.sql`SELECT type, name, sql FROM sqlite_schema ORDER BY type, name`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SchemaRows))
  )

/** Migrates the database the Storage holds with `migrations`. */
const migrateAgain = (storage: Storage.Storage["Service"], migrations: ReadonlyArray<Storage.Migration>) =>
  Storage.migrate(migrations).pipe(Effect.provideService(SqlClient.SqlClient, storage.sql))

describe("Storage, in memory", () => {
  it.effect("migrates an empty database through every step, in order", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(steps)
      assert.deepStrictEqual(yield* ran(storage), [1, 2, 3])
      assert.strictEqual(yield* versionOf(storage), 3)
    }).pipe(Effect.scoped))

  it.effect("migrates a database at each earlier version through only the steps after it", () =>
    Effect.gen(function*() {
      for (let version = 0; version <= steps.length; version++) {
        const storage = yield* Storage.connectMemory(steps.slice(0, version))
        assert.strictEqual(yield* versionOf(storage), version)
        assert.strictEqual(yield* migrateAgain(storage, steps), steps.length - version)
        assert.deepStrictEqual(yield* ran(storage), [1, 2, 3], `from version ${version}`)
        assert.strictEqual(yield* versionOf(storage), 3)
      }
    }).pipe(Effect.scoped))

  it.effect("brings the Engine's schema from an empty database and from each earlier version to the same place", () =>
    Effect.gen(function*() {
      const fresh = yield* Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      assert.strictEqual(yield* versionOf(fresh), Storage.migrations.length)
      const expected = yield* schemaOf(fresh)
      for (let version = 0; version <= Storage.migrations.length; version++) {
        const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, version))
        yield* migrateAgain(storage, Storage.migrations)
        assert.strictEqual(yield* versionOf(storage), Storage.migrations.length)
        assert.deepStrictEqual(yield* schemaOf(storage), expected, `from version ${version}`)
      }
    }).pipe(Effect.scoped))

  it.effect("leaves the database at the version it had when a step fails, without any step's changes", () =>
    Effect.gen(function*() {
      const failing = Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO ran (step) VALUES (3)`
        yield* sql`INSERT INTO missing (step) VALUES (3)`
      })
      const storage = yield* Storage.connectMemory(steps.slice(0, 1))
      const error = yield* migrateAgain(storage, [...steps.slice(0, 2), failing]).pipe(Effect.flip)
      assert.strictEqual(error._tag, "MigrationFailed")
      assert.include(error.reason, "step 3 failed")
      assert.include(error.reason, "no such table: missing")
      assert.deepStrictEqual(yield* ran(storage), [1])
      assert.strictEqual(yield* versionOf(storage), 1)
    }).pipe(Effect.scoped))

  it.effect("refuses a database from a newer Engine and leaves it as it was", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(steps)
      const error = yield* migrateAgain(storage, steps.slice(0, 2)).pipe(Effect.flip)
      assert.strictEqual(error.reason, "it is at version 3, from a newer Engine; this one knows 2")
      assert.deepStrictEqual(yield* ran(storage), [1, 2, 3])
      assert.strictEqual(yield* versionOf(storage), 3)
    }).pipe(Effect.scoped))
})

describe("Storage, in a process of its own", () => {
  // Node 24.14 and earlier warn, as SQLite loads, that it is experimental;
  // 24.15, the oldest Node the packages accept, and later do not.
  it.effect("opens a database without writing anything to standard error, on this Node", () =>
    Effect.gen(function*() {
      const script = `
        import { Effect } from "effect"
        import * as Storage from ${JSON.stringify(new URL("../src/Storage.ts", import.meta.url).href)}
        await Effect.runPromise(Effect.scoped(Storage.connectMemory(Storage.migrations)))
        console.log("opened")`
      const written = yield* Effect.callback<{ readonly stdout: string; readonly stderr: string }, Error>(
        (resume) => {
          execFile(
            process.execPath,
            ["--input-type=module", "--eval", script],
            { cwd: new URL("..", import.meta.url) },
            (error, out, err) =>
              resume(error === null ? Effect.succeed({ stdout: out, stderr: err }) : Effect.fail(error))
          )
        }
      )
      assert.deepStrictEqual([written.stdout, written.stderr], ["opened\n", ""])
    }))
})

/** Storage in `directory`, open until the scope closes. */
const open = (directory: string) => Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** The permission bits of a file or directory. */
const modeOf = (path: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    return (yield* fileSystem.stat(path)).mode & 0o777
  })

layer(NodeServices.layer, { excludeTestServices: true })("Storage, on disk", (it) => {
  it.effect("creates the state directory and its database, readable and writable by this user only", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.join(yield* fileSystem.makeTempDirectoryScoped(), "state", "xrio")
      const storage = yield* open(directory)
      // A write makes SQLite create its write-ahead log and shared memory files.
      yield* storage.sql`CREATE TABLE kept (value TEXT NOT NULL)`
      assert.strictEqual(yield* modeOf(directory), 0o700)
      const files = yield* fileSystem.readDirectory(directory)
      assert.includeMembers(files, [Storage.databaseFile, `${Storage.databaseFile}-wal`, `${Storage.databaseFile}-shm`])
      for (const file of files) assert.strictEqual(yield* modeOf(path.join(directory, file)), 0o600, file)
    }).pipe(Effect.scoped))

  it.effect("makes a state directory and database that others could read private to this user", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      const file = path.join(directory, Storage.databaseFile)
      yield* fileSystem.chmod(directory, 0o755)
      yield* fileSystem.writeFile(file, new Uint8Array())
      yield* fileSystem.chmod(file, 0o666)
      yield* open(directory)
      assert.strictEqual(yield* modeOf(directory), 0o700)
      assert.strictEqual(yield* modeOf(file), 0o600)
    }).pipe(Effect.scoped))

  it.effect("keeps what the database holds from one opening to the next", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      yield* Effect.scoped(Effect.gen(function*() {
        const storage = yield* open(directory)
        yield* storage.sql`CREATE TABLE kept (value TEXT NOT NULL)`
        yield* storage.sql`INSERT INTO kept (value) VALUES ('across openings')`
      }))
      const storage = yield* open(directory)
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM kept`, [{ value: "across openings" }])
    }).pipe(Effect.scoped))

  it.effect("refuses a database file that is not a SQLite database", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      const file = path.join(directory, Storage.databaseFile)
      yield* fileSystem.writeFileString(file, "These are not the pages of a SQLite database. ".repeat(100))
      const error = yield* Effect.flip(open(directory))
      assert.instanceOf(error, Storage.StorageUnavailable)
      assert.strictEqual(error.path, file)
      assert.include(error.reason, "file is not a database")
    }).pipe(Effect.scoped))

  it.effect("refuses a state directory it cannot create", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "a file")
      yield* fileSystem.writeFileString(file, "")
      const directory = path.join(file, "xrio")
      const error = yield* Effect.flip(open(directory))
      assert.instanceOf(error, Storage.StorageUnavailable)
      assert.strictEqual(error.path, directory)
    }).pipe(Effect.scoped))
})

/** Which of the database's files, `engine.db`, its write-ahead log and its shared memory, hold `text`. */
const filesHolding = (directory: string, text: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const holding: Array<string> = []
    for (const name of [Storage.databaseFile, `${Storage.databaseFile}-wal`, `${Storage.databaseFile}-shm`]) {
      const file = path.join(directory, name)
      if (!(yield* fileSystem.exists(file))) continue
      if (Buffer.from(yield* fileSystem.readFile(file)).includes(text)) holding.push(name)
    }
    return holding
  })

/**
 * A logger that counts the warnings logged with `message`, and a way to read
 * the count.
 */
const warningsOf = (message: string) => {
  let count = 0
  const logger = Logger.make(({ logLevel, message: logged }) => {
    if (logLevel === "Warn" && (Array.isArray(logged) ? logged[0] : logged) === message) count++
  })
  return { logger, count: Effect.sync(() => count) }
}

const OutcomeRows = Schema.Array(Schema.Struct({ outcome: Schema.String }))

// As an Engine before the step stored a Batch page's error: the status only in its message.
const blockedBefore = (url: string, status: number) =>
  JSON.stringify({
    _tag: "Failed",
    error: {
      requestId: `r-${status}`,
      error: { _tag: "Blocked", message: `The site refused ${url} (HTTP ${status})`, verdict: "captcha", attempts: 4 }
    }
  })
const failedOtherwise = JSON.stringify({
  _tag: "Failed",
  error: {
    requestId: "r-nav",
    error: {
      _tag: "NavigationFailed",
      message: "http://a.test/ could not be loaded",
      reason: "ERR_NAME_NOT_RESOLVED"
    }
  }
})

describe("Storage, the step that gives a stored Blocked its status", () => {
  it.effect("reads each one's status from its message, once, so that every page of the Batch decodes", () =>
    Effect.gen(function*() {
      const stepsBefore = Storage.migrations.slice(0, 7)
      const storage = yield* Storage.connectMemory(stepsBefore)
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('b1', 'batch', 'running', 0)`
      // A URL whose own text holds a status, which the step must not take for the page's.
      const outcomes = [
        blockedBefore("https://a.test/(HTTP 500)/listings", 403),
        blockedBefore("https://b.test/", 429),
        failedOtherwise
      ]
      for (const [position, outcome] of outcomes.entries()) {
        yield* sql`INSERT INTO job_items (job_id, position, input, status, outcome)
          VALUES ('b1', ${position}, '{}', 'failed', ${outcome})`
      }
      const decode = Schema.decodeUnknownEffect(kind.outcomeJson)
      const read = sql`SELECT outcome FROM job_items ORDER BY position`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(OutcomeRows)),
        Effect.map((rows) => rows.map((row) => row.outcome))
      )
      // Before the step, a stored Blocked does not decode, and with it the Batch's pages.
      const [unread] = yield* read
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(unread))))

      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 7)
      const pages = yield* Effect.forEach(yield* read, (outcome) => decode(outcome))
      const errors = pages.map((page) => page._tag === "Failed" ? page.error.error : undefined)
      assert.deepStrictEqual(
        errors.map((error) => error?._tag === "Blocked" ? [error.status, error.verdict, error.attempts] : error?._tag),
        [[403, "captcha", 4], [429, "captcha", 4], "NavigationFailed"]
      )
      // Once only: a database at the last version runs no step again.
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), 0)
    }).pipe(Effect.scoped))
})

const StoredRows = Schema.Array(Schema.Struct({
  id: Schema.String,
  stored_bytes: Schema.Int,
  max_stored_bytes: Schema.NullOr(Schema.Int),
  bounded: Schema.Int
}))

describe("Storage, the step that counts what each job keeps", () => {
  it.effect("counts each job's inputs and its handlers' outcomes in bytes of UTF-8, not the queue's own, gives a job queued before it no bound of its own, and counts each of its items as started", () =>
    Effect.gen(function*() {
      const stepsBefore = Storage.migrations.slice(0, 8)
      const storage = yield* Storage.connectMemory(stepsBefore)
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('kept', 'batch', 'running', 0)`
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('empty', 'batch', 'completed', 0)`
      // Three bytes of UTF-8 for each of these characters, and an item with no outcome yet.
      yield* sql`INSERT INTO job_items (job_id, position, input, status, outcome)
        VALUES ('kept', 0, '"狐狸"', 'succeeded', '{"result":"狗"}')`
      yield* sql`INSERT INTO job_items (job_id, position, input, status) VALUES ('kept', 1, '"ab"', 'queued')`
      // The queue gave up on this one: its input counts, and its outcome,
      // the queue's own, does not, as for a job queued after the step.
      yield* sql`INSERT INTO job_items (job_id, position, input, status, outcome)
        VALUES ('kept', 2, '"c"', 'abandoned', '{"_tag":"Abandoned","reason":"it died"}')`
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 8)
      const rows = yield* sql`SELECT id, stored_bytes, max_stored_bytes, bounded FROM jobs ORDER BY id`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(StoredRows))
      )
      assert.deepStrictEqual(rows, [
        { id: "empty", stored_bytes: 0, max_stored_bytes: null, bounded: 0 },
        { id: "kept", stored_bytes: 8 + 16 + 4 + 3, max_stored_bytes: null, bounded: 0 }
      ])
      // Every item from before the step counts as started: a start handed
      // back left no trace, so none can be said never to have been fetched.
      const items = yield* sql<{ readonly started: number }>`SELECT started FROM job_items ORDER BY position`
      assert.deepStrictEqual(items.map((item) => item.started), [1, 1, 1])
    }).pipe(Effect.scoped))

  it.effect("adds the mark of each item's start without rewriting the items, so it runs on a full disk", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 8))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('kept', 'batch', 'running', 0)`
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999)
        INSERT INTO job_items (job_id, position, input, status) SELECT 'kept', i, '"a page"', 'queued' FROM n`
      // No page more than the database has: a step that rewrote each item,
      // one byte longer, would need more of them.
      const [counted] = yield* sql<{ readonly pages: number }>`SELECT page_count AS pages FROM pragma_page_count`
      yield* sql.unsafe(`PRAGMA max_page_count = ${counted?.pages ?? 0}`)
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 8)
      const [started] = yield* sql<
        { readonly items: number }
      >`SELECT COUNT(*) AS items FROM job_items WHERE started = 1`
      assert.strictEqual(started?.items, 2000)
    }).pipe(Effect.scoped))
})

const DataVersionRows = Schema.Tuple([Schema.Struct({ data_version: Schema.Int })])

describe("Storage, removing", () => {
  it.effect("leaves a removed row's text in none of the database's files, its write-ahead log included", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const storage = yield* open(directory)
      const text = "a-site-the-user-fetched.example"
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      yield* storage.sql`CREATE INDEX notes_value ON notes (value)`
      yield* storage.sql`INSERT INTO notes (value) VALUES ('kept')`
      yield* storage.sql`INSERT INTO notes (value) VALUES (${text})`
      // The log is emptied into the database once a minute, from the opening.
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* filesHolding(directory, text), [Storage.databaseFile])

      yield* storage.sql`DELETE FROM notes WHERE value = ${text}`
      // The removal is in the log; the database keeps the page as it was
      // until the log is next emptied.
      assert.deepStrictEqual(yield* filesHolding(directory, text), [Storage.databaseFile])
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* filesHolding(directory, text), [])
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [{ value: "kept" }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("changes nothing another Engine reads while no one writes", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      yield* open(directory)
      const other = yield* open(directory)
      // Another Engine's job queue reads this as a commit of someone else's.
      const dataVersion = other.sql`PRAGMA data_version`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(DataVersionRows)),
        Effect.map(([row]) => row.data_version)
      )
      yield* TestClock.adjust("1 minute")
      const before = yield* dataVersion
      yield* TestClock.adjust("3 minutes")
      assert.strictEqual(yield* dataVersion, before)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("logs a checkpoint another connection's lock keeps from finishing, fails nothing, and empties the log at the next", () =>
    Effect.gen(function*() {
      const warnings = warningsOf("Storage could not checkpoint its write-ahead log while another connection used it")
      const failures = warningsOf("Storage could not checkpoint its write-ahead log")
      const path = yield* Path.Path
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const storage = yield* open(directory).pipe(Effect.provide(Logger.layer([warnings.logger, failures.logger])))
      // The SQLite client waits 5 seconds for a lock by default; a short
      // wait keeps the test fast, since the other connection holds the lock
      // for longer than any.
      yield* storage.sql`PRAGMA busy_timeout = 100`
      const text = "a-site-the-user-fetched.example"
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      // The checkpoint from the opening has run.
      yield* TestClock.adjust("1 minute")
      // Written and removed within one minute, so the log holds the page
      // with the row and the page without it.
      yield* storage.sql`INSERT INTO notes (value) VALUES (${text})`
      yield* storage.sql`DELETE FROM notes`
      // Another connection, which runs no checkpoint of its own, holds the
      // write lock for longer than SQLite waits.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      yield* TestClock.adjust("1 minute")
      // The passive checkpoint, which needs no write lock, copied the page
      // without the row into the database; truncating the log waited for
      // the other connection, gave up, and was logged.
      assert.strictEqual(yield* warnings.count, 1)
      assert.strictEqual(yield* failures.count, 0)
      assert.deepStrictEqual(yield* filesHolding(directory, text), [`${Storage.databaseFile}-wal`])
      other.exec("ROLLBACK")
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* filesHolding(directory, text), [])
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
