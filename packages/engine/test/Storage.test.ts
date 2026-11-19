// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { execFile } from "node:child_process"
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
