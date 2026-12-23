// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  PlatformError,
  Schema,
  Scope,
  Tracer
} from "effect"
import { MaxOpsBeforeYield } from "effect/Scheduler"
import * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, realpathSync, rmdirSync, statfsSync, statSync, symlinkSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { FetchRequest, HttpUrl } from "xrio-contract"
import * as AccessList from "../src/AccessList.ts"
import { kind } from "../src/Batcher.ts"
import * as Engine from "../src/Engine.ts"
import * as JobQueue from "../src/JobQueue.ts"
import * as Monotonic from "../src/Monotonic.ts"
import { maxSiteBytes } from "../src/Site.ts"
import * as Storage from "../src/Storage.ts"
import { errorsLogged, migrateAsNewer, readAsNewer, refusal } from "./NewerEngine.ts"
import { newStateDirectory, openedStateDirectory, systemPath } from "./Paths.ts"
import { middle } from "./ProcessorTime.ts"
import { hour, steppingBy, withMonotonicTime } from "./WallClock.ts"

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
  // 24.15 and later, every Node the packages accept among them, do not.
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

/**
 * The machine's file system, with `makeDirectory` and `chmod`, the two calls
 * `openStateDirectory` writes with, failing as a defect: every other call writes
 * as the machine's does.
 */
const makingNoFolder = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (real) =>
    FileSystem.FileSystem.of({
      ...real,
      makeDirectory: () => Effect.die("a test that should write nothing made a folder"),
      chmod: () => Effect.die("a test that should write nothing changed a mode")
    }))
)

/** Storage in `directory`, open until the scope closes. */
const open = (directory: string) => Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** The permission bits of a file or directory. */
const modeOf = (path: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    return (yield* fileSystem.stat(path)).mode & 0o777
  })

/**
 * That `directory` and `files` in it are private as the Engine holds them:
 * by their modes, 0700 and 0600; or on Windows, where Node gives modes that
 * keep no one out, by the access lists of the folder and of what it holds,
 * as `AccessList.requirePrivate` reads them: in the one private form, which
 * gives this user every right and no other account any but the system and
 * the administrators. Storage reads the folder's owner apart from them.
 */
const assertPrivate = (directory: string, files: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    if (process.platform === "win32") {
      yield* AccessList.requirePrivate(directory)
      return
    }
    assert.strictEqual(yield* modeOf(directory), 0o700)
    for (const file of files) assert.strictEqual(yield* modeOf(join(directory, file)), 0o600, file)
  })

// On Windows, which reads a `..` in an ordinary path, one not in the
// extended form `\\?\`, by the path's text before any folder is looked for,
// as "opens a state directory written with .. after a symbolic link" holds
// there.
const readsUpByText = process.platform === "win32"

/** The folders in `folder`, by their full paths; none where it cannot be read. */
const foldersIn = (folder: string): Array<string> => {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) =>
      join(folder, entry.name)
    )
  } catch {
    return []
  }
}

/**
 * A folder, as the system resolves it, on a read-only file system, where a
 * plain `mkdir` is refused with `EROFS`: a container's `/sys`, or a snap's
 * own folder, `/snap/<name>/<revision>`, on a Linux machine with snaps; none
 * elsewhere. A folder a probe did make is removed.
 */
const readOnlyFolder = ((): string | undefined => {
  if (process.platform !== "linux") return undefined
  for (const folder of ["/sys", ...foldersIn("/snap").flatMap(foldersIn)]) {
    const probe = join(folder, `xrio-probe-${randomUUID()}`)
    try {
      mkdirSync(probe)
      rmdirSync(probe)
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EROFS") return realpathSync(folder)
    }
  }
  return undefined
})()

layer(NodeServices.layer, { excludeTestServices: true })("Storage, on disk", (it) => {
  it.effect("creates the state directory and its database private to this user, as the system keeps a folder private", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.join(yield* fileSystem.makeTempDirectoryScoped(), "state", "xrio")
      const storage = yield* open(directory)
      // A write makes SQLite create its write-ahead log and shared memory files.
      yield* storage.sql`CREATE TABLE kept (value TEXT NOT NULL)`
      const files = yield* fileSystem.readDirectory(directory)
      assert.includeMembers(files, [Storage.databaseFile, `${Storage.databaseFile}-wal`, `${Storage.databaseFile}-shm`])
      yield* assertPrivate(directory, files)
    }).pipe(Effect.scoped))

  // On Windows a folder that was there is refused unless it is private already, and changed in nothing, as
  // AccessList.test.ts holds there.
  it.effect.skipIf(process.platform === "win32")(
    "makes a state directory and database that others could read private to this user",
    () =>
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
      }).pipe(Effect.scoped)
  )

  it.effect("keeps what the database holds from one opening to the next", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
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
      // As Storage resolves it, since a temporary folder may be under a link, as on macOS.
      const directory = yield* openedStateDirectory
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
      // As the system resolves it, as Storage names it: on Windows in its long form, not as the 8.3 name of a
      // temporary folder.
      const file = path.join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "a file")
      yield* fileSystem.writeFileString(file, "")
      const directory = path.join(file, "xrio")
      const error = yield* Effect.flip(open(directory))
      assert.instanceOf(error, Storage.StorageUnavailable)
      assert.strictEqual(error.path, directory)
    }).pipe(Effect.scoped))

  it.effect("opens a state directory written with .. after a symbolic link where the system reads it, the database and the private folder one folder", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      // `link/..` is `inner/..`, the folder `outer`, for Linux and macOS, but `folder` for the path's text, which is
      // how Windows reads it.
      yield* fileSystem.makeDirectory(path.join(folder, "outer", "inner"), { recursive: true })
      yield* fileSystem.symlink(path.join(folder, "outer", "inner"), path.join(folder, "link"))
      const given = path.join(folder, "link") + path.sep + ".." + path.sep + "state"
      const [outer, plain] = [path.join(folder, "outer", "state"), path.join(folder, "state")]
      const [resolved, notMade] = readsUpByText ? [plain, outer] : [outer, plain]
      assert.strictEqual(yield* Storage.openStateDirectory(given), resolved)
      const storage = yield* open(given)
      yield* storage.sql`CREATE TABLE kept (value TEXT NOT NULL)`
      const files = yield* fileSystem.readDirectory(resolved)
      assert.includeMembers(files, [Storage.databaseFile])
      yield* assertPrivate(resolved, files)
      assert.isFalse(yield* fileSystem.exists(notMade))
    }).pipe(Effect.scoped))

  // On Windows a folder that was there is found only where its access list is private, whatever its mode, and no user
  // id says whose it is: AccessList.test.ts holds that there, and the case above how Windows reads the `..`.
  it.effect.skipIf(process.platform === "win32")(
    "finds a state directory where the system reads it without creating it or changing its mode",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        yield* fileSystem.makeDirectory(path.join(folder, "outer", "inner"), { recursive: true })
        yield* fileSystem.symlink(path.join(folder, "outer", "inner"), path.join(folder, "link"))
        const given = path.join(folder, "link") + path.sep + ".." + path.sep + "state"
        assert.isUndefined(yield* Storage.findStateDirectory(given))
        assert.isFalse(yield* fileSystem.exists(path.join(folder, "outer", "state")))
        const resolved = path.join(folder, "outer", "state")
        yield* fileSystem.makeDirectory(resolved)
        yield* fileSystem.chmod(resolved, 0o755)
        assert.strictEqual(yield* Storage.findStateDirectory(given), resolved)
        assert.strictEqual(yield* modeOf(resolved), 0o755)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(resolved), [])
        const owner = process.geteuid?.() ?? 0
        const another = yield* Effect.flip(Storage.findStateDirectory(given, { owner: owner + 1 }))
        assert.include(another.reason, "it belongs to another user")
        const file = path.join(folder, "file")
        yield* fileSystem.writeFileString(file, "")
        assert.strictEqual((yield* Effect.flip(Storage.findStateDirectory(file))).reason, "it is not a folder")
      }).pipe(Effect.scoped)
  )

  // On Windows one handle on the folder gives its kind and its access list, and no `stat`, which this stand-in takes
  // the folder away from.
  it.effect.skipIf(process.platform === "win32")(
    "takes a state directory gone between its resolving and its check for none, and refuses to open it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // The folder's `stat` finds nothing, as after a removal once `realpath` resolved it.
        const gone: FileSystem.FileSystem = {
          ...fileSystem,
          stat: (path) =>
            path === folder
              ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "stat",
                  pathOrDescriptor: path
                })
              )
              : fileSystem.stat(path)
        }
        const found = yield* Storage.findStateDirectory(folder).pipe(Effect.provideService(FileSystem.FileSystem, gone))
        assert.isUndefined(found)
        const refused = yield* Effect.flip(
          Storage.openStateDirectory(folder).pipe(Effect.provideService(FileSystem.FileSystem, gone))
        )
        assert.strictEqual(refused.reason, "it was gone once resolved")
        const own = yield* Storage.findOwnFolder(folder).pipe(Effect.provideService(FileSystem.FileSystem, gone))
        assert.isTrue(Option.isNone(own))
      }).pipe(Effect.scoped)
  )

  // On Windows the door refuses a link or a junction at the nearest part of the path that is there, and the resolve
  // refuses one that appears after it rather than follow it: StorageWindowsPaths.test.ts holds both there.
  it.effect.skipIf(process.platform === "win32")(
    "reads again, and follows, a link whose target is made between the read that found it missing and the next",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const gone = path.join(folder, "gone")
        const link = path.join(folder, "link")
        symlinkSync(gone, link, "dir")
        // The target is made as the link is read, after `realpath` found nothing there.
        let made = false
        const appearing: FileSystem.FileSystem = {
          ...fileSystem,
          readLink: (at) =>
            Effect.suspend(() => {
              if (at === link && !made) {
                made = true
                mkdirSync(gone)
              }
              return fileSystem.readLink(at)
            })
        }
        const resolved = yield* Storage.systemPath(path.join(link, "new")).pipe(
          Effect.provideService(FileSystem.FileSystem, appearing)
        )
        assert.isTrue(made)
        assert.strictEqual(resolved, path.join(yield* systemPath(gone), "new"))
      }).pipe(Effect.scoped)
  )

  // On Windows the door refuses a link at the folder that holds the path rather than follow it, as
  // StorageWindowsPaths.test.ts holds there.
  it.effect.skipIf(process.platform === "win32")(
    "reads a .. in a link's own target where the system reads it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        yield* fileSystem.makeDirectory(path.join(folder, "outer", "inner"), { recursive: true })
        yield* fileSystem.symlink(path.join(folder, "outer", "inner"), path.join(folder, "entry"))
        // `alias` leads to `entry/..`: the system follows `entry` first, to `outer/inner`, and goes up from there.
        yield* fileSystem.symlink(`entry${path.sep}..`, path.join(folder, "alias"))
        const outerState = path.join(folder, "outer", "state")
        assert.strictEqual(yield* Storage.openStateDirectory(path.join(folder, "alias", "state")), outerState)
        assert.isFalse(yield* fileSystem.exists(path.join(folder, "state")))
      }).pipe(Effect.scoped)
  )

  // On Windows a folder's owner and its access list, which Storage reads apart, say whose it is and who may write in
  // it, not its mode or a user id, as AccessList.test.ts holds there.
  it.effect.skipIf(process.platform === "win32")(
    "finds a folder of this user's own without creating it, refusing one others may write in or another user's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const missing = path.join(folder, "missing")
        assert.deepStrictEqual(yield* Storage.findOwnFolder(missing), Option.none())
        assert.isFalse(yield* fileSystem.exists(missing))
        const own = path.join(folder, "own")
        yield* fileSystem.makeDirectory(own)
        yield* fileSystem.chmod(own, 0o700)
        assert.deepStrictEqual(yield* Storage.findOwnFolder(own), Option.some(own))
        const owner = process.geteuid?.() ?? 0
        assert.include((yield* Effect.flip(Storage.findOwnFolder(own, { owner: owner + 1 }))).reason, "another user")
        yield* fileSystem.chmod(own, 0o770)
        assert.include((yield* Effect.flip(Storage.findOwnFolder(own))).reason, "other users may write in it")
        const file = path.join(folder, "file")
        yield* fileSystem.writeFileString(file, "")
        assert.include((yield* Effect.flip(Storage.findOwnFolder(file))).reason, "it is not a folder")
        // Opened as the state directory, with others refused, it is refused before it is made private.
        const refused = yield* Effect.flip(Storage.openStateDirectory(own, { refuseShared: true }))
        assert.include(refused.reason, "other users may write in it")
        assert.strictEqual((yield* fileSystem.stat(own)).mode & 0o777, 0o770)
      }).pipe(Effect.scoped)
  )

  // On Windows a mode keeps no one out, and a folder is made private in the one call that makes it: AccessList.test.ts
  // holds there a folder already in the place, which the private making leaves as it is.
  it.effect.skipIf(process.platform === "win32")(
    "refuses a folder another process makes open to others between the look and its making, leaving it as it is",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const directory = path.join(folder, "browsers")
        // Missing at the look; just before it is made, another process of this user makes it, open to others, so the
        // making, of every missing part, makes nothing.
        const racing = FileSystem.make({
          ...fileSystem,
          makeDirectory: (made, options) =>
            Effect.andThen(
              Effect.andThen(fileSystem.makeDirectory(made), fileSystem.chmod(made, 0o777)),
              fileSystem.makeDirectory(made, options)
            )
        })
        const refused = yield* Effect.flip(
          Storage.openStateDirectory(directory, { refuseShared: true }).pipe(
            Effect.provideService(FileSystem.FileSystem, racing)
          )
        )
        assert.include(refused.reason, "other users may write in it")
        assert.strictEqual((yield* fileSystem.stat(directory)).mode & 0o777, 0o777)
      }).pipe(Effect.scoped)
  )

  // On Windows such a name is in the extended form, which StorageWindowsPaths.test.ts holds there.
  it.effect.skipIf(process.platform === "win32")(
    "reads a name that begins as Windows' extended form, holding a . or a .., as an ordinary name off Windows",
    () =>
      Effect.gen(function*() {
        const path = yield* Path.Path
        const here = yield* Effect.promise(() => realpath(process.cwd()))
        // Relative, as such a text is here, and missing: read, and nothing made.
        assert.strictEqual(yield* Storage.systemPath("\\\\?\\x/./y"), path.join(here, "\\\\?\\x", "y"))
        const up = yield* Effect.flip(Storage.systemPath("\\\\?\\x/../y"))
        assert.include(up.reason, "it goes up from")
        assert.notInclude(up.reason, "extended form")
      })
  )

  // On Windows the resolve refuses a link or a junction that appears at a part the door found missing rather than follow
  // it, as StorageWindowsPaths.test.ts holds there.
  it.effect.skipIf(process.platform === "win32")(
    "follows a link whose folder appears between the look and its reading, and judges that folder as any other",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const target = path.join(folder, "target")
        const link = path.join(folder, "link")
        symlinkSync(target, link)
        // The link leads to nothing at the look; just before it is read, the folder it names is made, open to others.
        const appearing = FileSystem.make({
          ...fileSystem,
          readLink: (read) =>
            Effect.andThen(
              Effect.andThen(fileSystem.makeDirectory(target), fileSystem.chmod(target, 0o777)),
              fileSystem.readLink(read)
            )
        })
        const resolved = yield* Storage.systemPath(link).pipe(Effect.provideService(FileSystem.FileSystem, appearing))
        assert.strictEqual(resolved, target)
        // Judged as any folder that was there: open to others, it is refused for builds, and left as it is.
        const refused = yield* Effect.flip(Storage.openStateDirectory(resolved, { refuseShared: true }))
        assert.include(refused.reason, "other users may write in it")
        assert.strictEqual((yield* fileSystem.stat(target)).mode & 0o777, 0o777)
      }).pipe(Effect.scoped)
  )

  // Windows reads a `..` in an ordinary path by the path's text, before any part of it is looked for (`readsUpByText`).
  it.effect.skipIf(readsUpByText)(
    "refuses a path that goes up from a folder still missing, creating nothing, as one that would lead into another user's folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const owner = process.geteuid?.() ?? 0
        // `folder/scratch/..` is `folder` once `scratch` exists: made first, it would be written in a folder that,
        // given as another user's, is refused only after.
        const given = path.join(folder, "scratch") + path.sep + ".."
        const error = yield* Effect.flip(Storage.openStateDirectory(given, { owner: owner + 1 }))
        assert.instanceOf(error, Storage.StorageUnavailable)
        assert.include(error.reason, "does not exist")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(folder), [])
        const further = ["missing", "..", "state"].join(path.sep)
        yield* Effect.flip(Storage.openStateDirectory(`${folder}${path.sep}${further}`))
        assert.deepStrictEqual(yield* fileSystem.readDirectory(folder), [])
        // The refusal names the path as written, up to the `..`, not as its text would read a `..` before it.
        yield* fileSystem.makeDirectory(path.join(folder, "outer", "inner"), { recursive: true })
        yield* fileSystem.symlink(path.join(folder, "outer", "inner"), path.join(folder, "link"))
        const afterLink = ["link", "..", "new", "..", "state"].join(path.sep)
        const named = yield* Effect.flip(Storage.openStateDirectory(`${folder}${path.sep}${afterLink}`))
        assert.include(
          named.reason,
          `it goes up from ${[folder, "link", "..", "new"].join(path.sep)}, which does not exist`
        )
        assert.isFalse(yield* fileSystem.exists(path.join(folder, "outer", "new")))
        // At the root, with one separator before the missing part, not two. A file system that makes no folder and
        // changes no mode, should a folder of that name exist after all, keeps the case from changing the root.
        const name = `xrio-missing-${randomUUID()}`
        const atRoot = yield* Effect.flip(
          Storage.openStateDirectory(`${path.sep}${name}${path.sep}..${path.sep}state`).pipe(
            Effect.provide(makingNoFolder)
          )
        )
        assert.include(atRoot.reason, `it goes up from ${path.sep}${name}, which does not exist`)
      }).pipe(Effect.scoped)
  )

  it.effect("creates a missing state directory whose missing parts hold a .", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      const given = ["new", ".", "state"].join(path.sep)
      assert.strictEqual(
        yield* Storage.openStateDirectory(`${folder}${path.sep}${given}`),
        path.join(folder, "new", "state")
      )
    }).pipe(Effect.scoped))

  // The case's folder is named with the raw byte 0xFF, which a Linux name may hold: macOS takes only UTF-8 names, and
  // Windows takes a name as UTF-16 units, which Node gives it from UTF-8.
  it.effect.skipIf(process.platform !== "linux")(
    "refuses a link to a folder whose name is not UTF-8, as Node could give back only another path",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        // `state\xff`, a name Linux takes, which UTF-8 cannot hold: Node would read it as `state\ufffd`.
        const target = Buffer.concat([Buffer.from(path.join(folder, "state")), Buffer.from([0xff])])
        mkdirSync(target)
        symlinkSync(target, path.join(folder, "link"))
        // Its stand-in, the folder Node's reading would name, exists, is this user's, and is not yet private.
        const standIn = path.join(folder, "state\ufffd")
        yield* fileSystem.makeDirectory(standIn)
        yield* fileSystem.chmod(standIn, 0o755)
        const error = yield* Effect.flip(Storage.openStateDirectory(path.join(folder, "link")))
        assert.instanceOf(error, Storage.StorageUnavailable)
        assert.include(error.reason, "is not UTF-8")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(standIn), [])
        assert.strictEqual(yield* modeOf(standIn), 0o755)
      }).pipe(Effect.scoped)
  )

  it.effect("refuses a path Node itself refuses, as one with a NUL in it, with Node's own reason, or on Windows its own", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const given = `${yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())}\0${path.sep}state`
      const nodesReason = yield* Effect.flip(Effect.tryPromise({
        try: () => realpath(given),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause))
      }))
      const error = yield* Effect.flip(Storage.openStateDirectory(given))
      assert.instanceOf(error, Storage.StorageUnavailable)
      // Windows reads a path only up to its first NUL, so there it is refused before that reading, naming the NUL.
      assert.strictEqual(
        error.reason,
        process.platform === "win32" ? "it holds a NUL character, which no path may hold" : nodesReason
      )
    }).pipe(Effect.scoped))

  // Windows reads a `..` in an ordinary path by the path's text, before any part of it is looked for (`readsUpByText`).
  it.effect.skipIf(readsUpByText)(
    "refuses a path that goes up from a file, changing nothing in the folder the file is in",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        yield* fileSystem.chmod(folder, 0o755)
        yield* fileSystem.writeFileString(path.join(folder, "a file"), "")
        const error = yield* Effect.flip(Storage.openStateDirectory(path.join(folder, "a file") + path.sep + ".."))
        assert.instanceOf(error, Storage.StorageUnavailable)
        assert.include(error.reason, "ENOTDIR")
        assert.strictEqual(yield* modeOf(folder), 0o755)
      }).pipe(Effect.scoped)
  )

  // Windows gives no user id: there a folder's owner is read by its security identifier, as AccessList.test.ts holds.
  it.effect.skipIf(process.geteuid === undefined)(
    "refuses a state directory another user owns before it changes anything there, naming it and its owner",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        yield* fileSystem.chmod(directory, 0o755)
        const owner = process.geteuid?.() ?? 0
        // Another user's folder cannot be made without being root, so this user's own folder stands for one,
        // with the user it must belong to given as another.
        const error = yield* Effect.flip(Storage.openStateDirectory(directory, { owner: owner + 1 }))
        assert.instanceOf(error, Storage.StorageUnavailable)
        assert.strictEqual(error.path, directory)
        assert.include(error.reason, `it belongs to another user (uid ${owner}), not to this one (uid ${owner + 1})`)
        assert.strictEqual(yield* modeOf(directory), 0o755)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      }).pipe(Effect.scoped)
  )

  it.effect("refuses a state directory that is a file", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "a file")
      yield* fileSystem.writeFileString(file, "")
      const error = yield* Effect.flip(Storage.openStateDirectory(file))
      assert.instanceOf(error, Storage.StorageUnavailable)
      assert.strictEqual(error.path, file)
      assert.strictEqual(error.reason, "it is not a folder")
    }).pipe(Effect.scoped))

  // Node's recursive `mkdir` gave `ENOENT` for a part a read-only file system refuses before Node 26.15, `EROFS`
  // since, and Effect's file system names neither code as the system does.
  it.effect.skipIf(readOnlyFolder === undefined)(
    "names the part a read-only file system refuses to make, and why, on every Node",
    () =>
      Effect.gen(function*() {
        const folder = readOnlyFolder ?? ""
        const absent = join(folder, `xrio-absent-${randomUUID()}`)
        const error = yield* Effect.flip(Storage.openStateDirectory(join(absent, "state")))
        assert.instanceOf(error, Storage.StorageUnavailable)
        assert.strictEqual(error.path, join(absent, "state"))
        assert.strictEqual(error.reason, `${absent} could not be made: its file system can only be read (EROFS)`)
      })
  )

  // The other codes a user can act on mostly cannot be had from a real `mkdir` here: `realpath` refuses a path too long,
  // through a file or through a loop before anything is made, so these stand in for the call that makes the folder.
  // On Windows the folder is made by its access list's call, which AccessList.test.ts holds.
  it.effect.skipIf(process.platform === "win32")(
    "says in words, with the code, why the system refused to make a part, and keeps Effect's message for another code",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const absent = join(folder, "absent")
        const refusedWith = (tag: PlatformError.SystemErrorTag, code: string) =>
          FileSystem.make({
            ...fileSystem,
            makeDirectory: (made) =>
              Effect.fail(PlatformError.systemError({
                _tag: tag,
                module: "FileSystem",
                method: "makeDirectory",
                pathOrDescriptor: made,
                cause: Object.assign(new Error(`${code}: refused, mkdir '${made}'`), { code })
              }))
          })
        const cases: ReadonlyArray<readonly [PlatformError.SystemErrorTag, string, string]> = [
          ["Unknown", "EROFS", "its file system can only be read"],
          ["PermissionDenied", "EACCES", "this user may not make a folder there"],
          ["PermissionDenied", "EPERM", "this user may not make a folder there"],
          ["Unknown", "ENOSPC", "its file system, or this user's share of it, is full"],
          ["Unknown", "EDQUOT", "its file system, or this user's share of it, is full"],
          ["BadResource", "ENOTDIR", "a part of its path is not a folder"],
          ["Unknown", "ENAMETOOLONG", "its name is too long"],
          ["BadResource", "ELOOP", "its path goes through too many symbolic links"]
        ]
        for (const [tag, code, words] of cases) {
          const error = yield* Effect.flip(
            Storage.openStateDirectory(join(absent, "state")).pipe(
              Effect.provideService(FileSystem.FileSystem, refusedWith(tag, code))
            )
          )
          assert.strictEqual(error.reason, `${absent} could not be made: ${words} (${code})`, code)
        }
        const other = yield* Effect.flip(
          Storage.openStateDirectory(join(absent, "state")).pipe(
            Effect.provideService(FileSystem.FileSystem, refusedWith("Unknown", "EIO"))
          )
        )
        assert.strictEqual(other.reason, `Unknown: FileSystem.makeDirectory (${absent})`)
      }).pipe(Effect.scoped)
  )

  // On Windows the door refuses a link at the end of the path before anything is made: StorageWindowsPaths.test.ts.
  it.effect.skipIf(process.platform === "win32")(
    "refuses a state directory that is a link to nothing, naming what it names, and makes nothing",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const link = join(folder, "state")
        const target = join(folder, "gone")
        symlinkSync(target, link)
        const error = yield* Effect.flip(Storage.openStateDirectory(link))
        assert.instanceOf(error, Storage.StorageUnavailable)
        assert.strictEqual(error.reason, `${link} is a link to ${target}, which leads to nothing that exists`)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(folder), ["state"])
      }).pipe(Effect.scoped)
  )
})

/**
 * Which of the database's files, `engine.db`, its write-ahead log and, but
 * where `sharedMemory` is false, its shared memory, hold `text`.
 */
const filesHolding = (directory: string, text: string, { sharedMemory = true } = {}) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const holding: Array<string> = []
    const names = [Storage.databaseFile, `${Storage.databaseFile}-wal`, `${Storage.databaseFile}-shm`]
    for (const name of sharedMemory ? names : names.slice(0, 2)) {
      const file = path.join(directory, name)
      if (!(yield* fileSystem.exists(file))) continue
      if (Buffer.from(yield* fileSystem.readFile(file)).includes(text)) holding.push(name)
    }
    return holding
  })

/**
 * Storage on disk with two tables, `notes` and `late`, and its log's size as
 * its file holds it. `transaction` writes 64 rows of 3 KiB to `notes`, a page
 * each, about a quarter of a MiB of log; `pastSize` writes such transactions
 * until one takes the log past `checkpointAtBytes`, 80 at most. The checkpoint
 * from the opening has run, and the minute's next is a minute away on the
 * test clock, which the cases do not move.
 */
const logOnDiskTraced = (tracer?: Tracer.Tracer) =>
  Effect.gen(function*() {
    const directory = yield* newStateDirectory
    const storage = yield* (tracer === undefined
      ? open(directory)
      : open(directory).pipe(Effect.provideService(Tracer.Tracer, tracer)))
    const log = join(directory, `${Storage.databaseFile}-wal`)
    const logBytes = () => statSync(log, { throwIfNoEntry: false })?.size ?? 0
    yield* storage.sql`CREATE TABLE notes (value BLOB NOT NULL)`
    yield* storage.sql`CREATE TABLE late (value TEXT NOT NULL)`
    yield* TestClock.adjust("1 minute")
    const transaction = storage.sql.withTransaction(
      Effect.forEach(
        Array.from({ length: 64 }, (_, row) => row),
        () => storage.sql`INSERT INTO notes (value) VALUES (randomblob(3072))`,
        { discard: true }
      )
    )
    const pastSize = Effect.gen(function*() {
      for (let count = 0; count < 80 && logBytes() <= Storage.checkpointAtBytes; count++) yield* transaction
      if (logBytes() <= Storage.checkpointAtBytes) {
        return yield* Effect.die(new Error("the log did not pass its size within 80 transactions"))
      }
      return undefined
    })
    return { storage, directory, logBytes, transaction, pastSize }
  })

const logOnDisk = logOnDiskTraced()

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

  it.effect("adds the mark of each item's start without rewriting the items, so a job of 2,000 items upgrades with no page to spare", () =>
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
      // Step 9 alone: step 11 makes the table of events again, which takes
      // room for a copy of them. Step 9 writes each job's bytes, which for
      // one job fits in the pages it has; for thousands it takes more.
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations.slice(0, 9)), 1)
      const [started] = yield* sql<
        { readonly items: number }
      >`SELECT COUNT(*) AS items FROM job_items WHERE started = 1`
      assert.strictEqual(started?.items, 2000)
    }).pipe(Effect.scoped))
})

const EventRows = Schema.Array(Schema.Struct({
  job_id: Schema.String,
  sequence: Schema.Int,
  type: Schema.String,
  position: Schema.NullOr(Schema.Int)
}))

describe("Storage, the step that lets a job's events say it waits", () => {
  it.effect("keeps every event as it was, takes the two new kinds and nothing else, and marks no job as waiting", () =>
    Effect.gen(function*() {
      const stepsBefore = Storage.migrations.slice(0, 10)
      const storage = yield* Storage.connectMemory(stepsBefore)
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'running', 0)`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES ('j', 1, 'ItemEnded', 0)`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES ('j', 2, 'JobEnded', NULL)`
      // Before the step, the table refuses them.
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`INSERT INTO job_events (job_id, sequence, type) VALUES ('k', 1, 'JobWaiting')`)
        )
      )
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 10)
      yield* sql`INSERT INTO job_events (job_id, sequence, type) VALUES ('k', 1, 'JobWaiting')`
      yield* sql`INSERT INTO job_events (job_id, sequence, type) VALUES ('k', 2, 'JobResumed')`
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`INSERT INTO job_events (job_id, sequence, type) VALUES ('k', 3, 'Other')`)
        )
      )
      const rows = yield* sql`SELECT job_id, sequence, type, position FROM job_events ORDER BY job_id, sequence`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(EventRows))
      )
      assert.deepStrictEqual(rows, [
        { job_id: "j", sequence: 1, type: "ItemEnded", position: 0 },
        { job_id: "j", sequence: 2, type: "JobEnded", position: null },
        { job_id: "k", sequence: 1, type: "JobWaiting", position: null },
        { job_id: "k", sequence: 2, type: "JobResumed", position: null }
      ])
      const jobs = yield* sql<{ readonly waiting_for_room: number }>`SELECT waiting_for_room FROM jobs`
      assert.deepStrictEqual(jobs.map((job) => job.waiting_for_room), [0])
      const index = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_schema
        WHERE type = 'index' AND name = 'job_items_running'`
      assert.strictEqual(index.length, 1)
    }).pipe(Effect.scoped))
})

const MovedRows = Schema.Array(Schema.Struct({
  position: Schema.Int,
  status: Schema.String,
  site: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.String),
  input: Schema.String
}))

describe("Storage, the step that keeps each item's input in a table of its own", () => {
  it.effect("moves every input as it was, keeps the rest of each item, and forgets a Site past the most a Site takes, in the Playbooks too", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 10))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'running', 0)`
      const long = "x".repeat(maxSiteBytes + 1)
      yield* sql`INSERT INTO job_items (job_id, position, input, status, outcome, site)
        VALUES ('j', 0, '"狐狸"', 'succeeded', '{"result":"狗"}', 'shop.test'),
          ('j', 1, '"b"', 'queued', NULL, ${long}), ('j', 2, '"c"', 'queued', NULL, NULL)`
      // The Playbooks' attempts at a Site past the bound, kept before it, and at one within it.
      for (const site of [long, "shop.test"]) {
        yield* sql`INSERT INTO playbook_attempts (site, mode, verdict) VALUES (${site}, 'http', 'ok')`
        yield* sql`INSERT INTO playbook_sites (site, last_attempt_at) VALUES (${site}, 0)`
      }
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 10)
      const rows = yield* sql`SELECT i.position, i.status, i.site, i.outcome, q.input
        FROM job_items i JOIN job_item_inputs q ON q.job_id = i.job_id AND q.position = i.position
        ORDER BY i.position`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(MovedRows)))
      assert.deepStrictEqual(rows, [
        { position: 0, status: "succeeded", site: "shop.test", outcome: "{\"result\":\"狗\"}", input: "\"狐狸\"" },
        { position: 1, status: "queued", site: "", outcome: null, input: "\"b\"" },
        { position: 2, status: "queued", site: null, outcome: null, input: "\"c\"" }
      ])
      const playbookSites = yield* sql<{ readonly site: string }>`SELECT site FROM playbook_attempts
        UNION ALL SELECT site FROM playbook_sites`
      assert.deepStrictEqual(playbookSites.map(({ site }) => site), ["shop.test", "shop.test"])
      // The items' table keeps no input.
      const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('job_items')`
      assert.notInclude(columns.map((column) => column.name), "input")
    }).pipe(Effect.scoped))

  it.effect("needs room for a copy of the items' rows, their outcomes too, and keeps the database as it was on a disk too full for it", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 10))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'completed', 0)`
      // A short input and an outcome of 2 MB, which the column's drop writes again.
      const outcome = JSON.stringify({ _tag: "Succeeded", result: "x".repeat(2_000_000) })
      yield* sql`INSERT INTO job_items (job_id, position, input, status, outcome) VALUES ('j', 0, '"a"', 'succeeded', ${outcome})`
      // Room for the inputs' copy, and not for the items' rows.
      const [counted] = yield* sql<{ readonly pages: number }>`SELECT page_count AS pages FROM pragma_page_count`
      yield* sql.unsafe(`PRAGMA max_page_count = ${(counted?.pages ?? 0) + 16}`)
      const failed = yield* Effect.flip(migrateAgain(storage, Storage.migrations))
      assert.instanceOf(failed, Storage.MigrationFailed)
      const [version] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`
      assert.strictEqual(version?.user_version, 10)
      const [kept] = yield* sql<{ readonly outcome: string }>`SELECT outcome FROM job_items`
      assert.strictEqual(kept?.outcome, outcome)
      // With room for it, the step goes on.
      yield* sql.unsafe("PRAGMA max_page_count = 1073741823")
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 10)
    }).pipe(Effect.scoped))
})

/** Whether the database refused `statement`. */
const isRefused = (statement: Effect.Effect<unknown, unknown>) => Effect.map(Effect.exit(statement), Exit.isFailure)

describe("Storage, the step that lets a job grow", () => {
  it.effect("gives no item kept before it a key, holds each key once in a job, and adds nothing to what was kept", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 13))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at, stored_bytes) VALUES ('j', 'batch', 'running', 0, 6)`
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('j', 0, '"a"'), ('j', 1, '"b"')`
      yield* sql`INSERT INTO job_items (job_id, position, status, outcome)
        VALUES ('j', 0, 'succeeded', '"x"'), ('j', 1, 'queued', NULL)`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES ('j', 1, 'ItemEnded', 0)`
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 13)
      const inputs = yield* sql<{ readonly position: number; readonly key: string | null }>`SELECT position, key
        FROM job_item_inputs ORDER BY position`
      assert.deepStrictEqual(inputs.map(({ key, position }) => [position, key]), [[0, null], [1, null]])
      const events = yield* sql<{ readonly added: number | null; readonly dropped: number | null }>`SELECT added,
        dropped FROM job_events`
      assert.deepStrictEqual(events.map(({ added, dropped }) => [added, dropped]), [[null, null]])
      const jobs = yield* sql<{ readonly dropped_items: number; readonly stored_bytes: number }>`SELECT dropped_items,
        stored_bytes FROM jobs`
      assert.deepStrictEqual(jobs.map((job) => [job.dropped_items, job.stored_bytes]), [[0, 6]])
      // Any number of items without a key, as a Batch's, in one job.
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('j', 2, '"c"')`
      // A key once in a job, and once in another.
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('k', 'crawl', 'running', 0)`
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input, key) VALUES ('k', 0, '"a"', 'a')`
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input, key) VALUES ('j', 3, '"a"', 'a')`
      assert.isTrue(
        yield* isRefused(sql`INSERT INTO job_item_inputs (job_id, position, input, key) VALUES ('k', 1, '"a"', 'a')`)
      )
      // An item's removal takes its key with it.
      yield* sql`DELETE FROM job_item_inputs WHERE job_id = 'k' AND position = 0`
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input, key) VALUES ('k', 1, '"a"', 'a')`
      // No count below zero.
      assert.isTrue(
        yield* isRefused(sql`INSERT INTO job_events (job_id, sequence, type, position, added)
          VALUES ('k', 1, 'ItemEnded', 1, -1)`)
      )
      assert.isTrue(
        yield* isRefused(sql`INSERT INTO job_events (job_id, sequence, type, position, dropped)
          VALUES ('k', 1, 'ItemEnded', 1, -1)`)
      )
      assert.isTrue(yield* isRefused(sql`UPDATE jobs SET dropped_items = -1 WHERE id = 'k'`))
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position, added, dropped)
        VALUES ('k', 1, 'ItemEnded', 1, 3, 2)`
      // The index holds the items that have a key alone.
      const [index] = yield* sql<{ readonly sql: string }>`SELECT sql FROM sqlite_schema
        WHERE type = 'index' AND name = 'job_item_inputs_key'`
      assert.include(index?.sql, "WHERE key IS NOT NULL")
    }).pipe(Effect.scoped))
  it.effect("needs a few pages, and keeps the database as it was on a disk with none to spare", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 13))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'running', 0)`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES ('j', 1, 'JobEnded', NULL)`
      // No page more than the database holds.
      const [counted] = yield* sql<{ readonly pages: number }>`SELECT page_count AS pages FROM pragma_page_count`
      yield* sql.unsafe(`PRAGMA max_page_count = ${counted?.pages ?? 0}`)
      const failed = yield* Effect.flip(migrateAgain(storage, Storage.migrations))
      assert.instanceOf(failed, Storage.MigrationFailed)
      assert.strictEqual(yield* versionOf(storage), 13)
      const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('job_item_inputs')`
      assert.notInclude(columns.map((column) => column.name), "key")
      // With room for it, the step goes on.
      yield* sql.unsafe("PRAGMA max_page_count = 1073741823")
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 13)
    }).pipe(Effect.scoped))
})

describe("Storage, the step that keeps the most items a job holds", () => {
  it.effect("gives every job kept before it none, and keeps a count of 0 or more", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 14))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at, stored_bytes) VALUES ('j', 'batch', 'running', 0, 6)`
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('j', 0, '"a"')`
      yield* sql`INSERT INTO job_items (job_id, position, status) VALUES ('j', 0, 'queued')`
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 14)
      const jobs = yield* sql<{ readonly max_items: number | null; readonly stored_bytes: number }>`SELECT max_items,
        stored_bytes FROM jobs`
      assert.deepStrictEqual(jobs.map((job) => [job.max_items, job.stored_bytes]), [[null, 6]])
      yield* sql`UPDATE jobs SET max_items = 0 WHERE id = 'j'`
      assert.isTrue(yield* isRefused(sql`UPDATE jobs SET max_items = -1 WHERE id = 'j'`))
    }).pipe(Effect.scoped))
})

describe("Storage, the step that keeps what an item's end added and dropped in its row, and its label on its event", () => {
  it.effect("gives no item or event kept before it any, and keeps counts of 0 or more and a label of 1 to 32 bytes", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 15))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'running', 0)`
      yield* sql`INSERT INTO job_items (job_id, position, status, outcome) VALUES ('j', 0, 'succeeded', '"x"')`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES ('j', 1, 'ItemEnded', 0)`
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 15)
      const items = yield* sql<
        { readonly added: number | null; readonly dropped: number | null }
      >`SELECT added, dropped FROM job_items`
      assert.deepStrictEqual(items.map((item) => [item.added, item.dropped]), [[null, null]])
      const events = yield* sql<{ readonly label: string | null }>`SELECT label FROM job_events`
      assert.deepStrictEqual(events.map((event) => event.label), [null])
      const added = (value: number) => sql`UPDATE job_items SET added = ${value} WHERE job_id = 'j'`
      const dropped = (value: number) => sql`UPDATE job_items SET dropped = ${value} WHERE job_id = 'j'`
      const label = (value: string) => sql`UPDATE job_events SET label = ${value} WHERE job_id = 'j'`
      yield* added(0)
      yield* dropped(0)
      yield* label("l".repeat(JobQueue.maxLabelBytes))
      assert.isTrue(yield* isRefused(added(-1)))
      assert.isTrue(yield* isRefused(dropped(-1)))
      assert.isTrue(yield* isRefused(label("l".repeat(JobQueue.maxLabelBytes + 1))))
      assert.isTrue(yield* isRefused(label("")))
    }).pipe(Effect.scoped))

  it.effect("leaves the events' table with the one index it had, its key's, so that a removal of 20 events changes no index's pages it does not count", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 15))
      const { sql } = storage
      const indexes = sql<{ readonly name: string }>`SELECT name FROM sqlite_schema
        WHERE type = 'index' AND tbl_name = 'job_events' ORDER BY name`.pipe(
        Effect.map((rows) => rows.map(({ name }) => name))
      )
      const before = yield* indexes
      assert.strictEqual(before.length, 1)
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 15)
      assert.deepStrictEqual(yield* indexes, before)
    }).pipe(Effect.scoped))
})

const InputRows = Schema.Array(Schema.Struct({ input: Schema.String }))

// As the queue stores a Batch page's request, with `timeoutMs` at `ms`, which
// an Engine before the step took up to 300,000.
const pageAt = (url: string, ms: number) =>
  Schema.encodeSync(kind.itemJson)(new FetchRequest({ url: Schema.decodeSync(HttpUrl)(url), timeoutMs: 60_000 }))
    .replace(
      "\"timeoutMs\":60000",
      `"timeoutMs":${ms}`
    )

describe("Storage, the step that gives a Batch page queued with more than 290,000 ms the most it can have now", () => {
  it.effect("gives it 290,000, whatever its status, so that every page of the Batch decodes, and keeps its job's bytes", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 16))
      const { sql } = storage
      const inputs = [
        pageAt("https://a.test/", 300_000),
        // A URL whose bytes are more than its characters, and a page that ended before the step.
        pageAt("https://b.test/\u72d0", 295_000),
        pageAt("https://c.test/", 60_000)
      ]
      const statuses = ["queued", "succeeded", "queued"]
      const bytes = inputs.reduce((sum, input) => sum + Buffer.byteLength(input), 0)
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at, stored_bytes) VALUES ('b1', 'batch', 'running', 0, ${bytes})`
      // A job of another kind, whose items are not Fetches: left as it was.
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('o1', 'other', 'running', 0)`
      for (const [position, input] of inputs.entries()) {
        yield* sql`INSERT INTO job_items (job_id, position, status) VALUES ('b1', ${position}, ${
          statuses[position] ?? ""
        })`
        yield* sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('b1', ${position}, ${input})`
      }
      const other = "{\"timeoutMs\":300000}"
      yield* sql`INSERT INTO job_items (job_id, position, status) VALUES ('o1', 0, 'queued')`
      yield* sql`INSERT INTO job_item_inputs (job_id, position, input) VALUES ('o1', 0, ${other})`
      const read = (job: string) =>
        sql`SELECT input FROM job_item_inputs WHERE job_id = ${job} ORDER BY position`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(InputRows)),
          Effect.map((rows) => rows.map((row) => row.input))
        )
      const decode = Schema.decodeUnknownEffect(kind.itemJson)
      // Before the step, a page with more than the contract's most does not decode.
      const [unread] = yield* read("b1")
      assert.isTrue(Exit.isFailure(yield* Effect.exit(decode(unread))))

      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 16)
      const read1 = yield* read("b1")
      const pages = yield* Effect.forEach(read1, (input) => decode(input))
      assert.deepStrictEqual(pages.map((page) => [page.url, page.timeoutMs]), [
        ["https://a.test/", 290_000],
        ["https://b.test/\u72d0", 290_000],
        ["https://c.test/", 60_000]
      ])
      // Each input the same text but for its figure, and so the job's bytes still its inputs'.
      assert.deepStrictEqual(read1, [
        pageAt("https://a.test/", 290_000),
        pageAt("https://b.test/\u72d0", 290_000),
        inputs[2]
      ])
      const [job] = yield* sql<{ readonly stored_bytes: number }>`SELECT stored_bytes FROM jobs WHERE id = 'b1'`
      assert.strictEqual(job?.stored_bytes, bytes)
      assert.deepStrictEqual(yield* read("o1"), [other])
    }).pipe(Effect.scoped))
})

describe("Storage, the step that keeps Crawls' webhooks and how far their deliveries have gone", () => {
  it.effect("keeps every job as it was, starts with no webhook, and keeps counts of 0 or more", () =>
    Effect.gen(function*() {
      const storage = yield* Storage.connectMemory(Storage.migrations.slice(0, 17))
      const { sql } = storage
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('c', 'crawl', 'running', 0)`
      yield* sql`INSERT INTO job_events (job_id, sequence, type, position) VALUES ('c', 1, 'ItemEnded', 0)`
      assert.strictEqual(yield* migrateAgain(storage, Storage.migrations), Storage.migrations.length - 17)
      assert.deepStrictEqual(yield* sql`SELECT id FROM jobs`, [{ id: "c" }])
      assert.deepStrictEqual(yield* sql`SELECT job_id FROM crawl_webhooks`, [])
      assert.deepStrictEqual(yield* sql`SELECT job_id FROM webhook_deliveries`, [])
      yield* sql`INSERT INTO webhook_deliveries (job_id) VALUES ('c')`
      assert.deepStrictEqual(
        yield* sql`SELECT sent_through, tries, begun, given_up, given_up_at, unreadable FROM webhook_deliveries`,
        [{ sent_through: 0, tries: 0, begun: 0, given_up: 0, given_up_at: null, unreadable: 0 }]
      )
      assert.isTrue(yield* isRefused(sql`UPDATE webhook_deliveries SET sent_through = -1`))
      assert.isTrue(yield* isRefused(sql`UPDATE webhook_deliveries SET tries = -1`))
      assert.isTrue(yield* isRefused(sql`UPDATE webhook_deliveries SET begun = 2`))
      assert.isTrue(yield* isRefused(sql`UPDATE webhook_deliveries SET given_up = -1`))
      assert.isTrue(yield* isRefused(sql`UPDATE webhook_deliveries SET unreadable = 2`))
      assert.isTrue(yield* isRefused(sql`UPDATE webhook_deliveries SET given_up_at = 0`))
      assert.isTrue(yield* isRefused(sql`INSERT INTO webhook_deliveries (job_id) VALUES ('c')`))
    }).pipe(Effect.scoped))
})

/** Storage in `directory` with its room, as the Engine has them. */
const storageAndRoom = (directory: string) => Storage.roomLayer().pipe(Layer.provideMerge(Storage.layer(directory)))

describe("Storage's room", () => {
  it.effect("is each Storage's own, and reads the log of the folder a link and .. lead to", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
      yield* fileSystem.makeDirectory(path.join(folder, "outer", "inner"), { recursive: true })
      yield* fileSystem.symlink(path.join(folder, "outer", "inner"), path.join(folder, "link"))
      const read = Effect.gen(function*() {
        const { sql } = yield* Storage.Storage
        const room = yield* Storage.StorageRoom
        return { sql, room }
      })
      // A Storage built where another's Layers are, as an Engine of a test's own is in a block's Engine.
      yield* Effect.gen(function*() {
        const first = yield* read
        const built = yield* Layer.build(
          storageAndRoom(`${path.join(folder, "link")}${path.sep}..${path.sep}second`)
        )
        const second = yield* read.pipe(Effect.provideContext(built))
        const firstBefore = yield* first.room.read
        const secondBefore = yield* second.room.read
        yield* second.sql`CREATE TABLE filler (value TEXT NOT NULL)`
        for (let row = 0; row < 64; row++) yield* second.sql`INSERT INTO filler (value) VALUES (hex(randomblob(4096)))`
        yield* second.sql`DELETE FROM filler`
        // The second's room sees its own pages freed and its own log; the first's sees neither.
        const ofSecond = yield* second.room.read
        assert.isAbove(ofSecond.database, secondBefore.database)
        assert.isAbove(ofSecond.checkpointBytes ?? 0, 0)
        const ofFirst = yield* first.room.read
        assert.strictEqual(ofFirst.database, firstBefore.database)
        assert.strictEqual(ofFirst.checkpointBytes, firstBefore.checkpointBytes)
      }).pipe(Effect.provide(storageAndRoom(path.join(folder, "first"))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads its file system's free space, its database's free pages, which a removal leaves, and the job items running", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const read = yield* Storage.roomLayer().pipe(
        Layer.provideMerge(Storage.layer(directory)),
        Layer.build,
        Effect.map((context) => ({
          room: Context.get(context, Storage.StorageRoom),
          storage: Context.get(context, Storage.Storage)
        }))
      )
      const before = yield* read.room.read
      assert.isAbove(before.fileSystem, 0)
      // Rows removed leave their pages free in the database, which never shrinks.
      const { sql } = read.storage
      yield* sql`CREATE TABLE filler (x TEXT)`
      for (let row = 0; row < 64; row++) yield* sql`INSERT INTO filler VALUES (${"x".repeat(8_000)})`
      yield* sql`DELETE FROM filler`
      const after = yield* read.room.read
      assert.isAtLeast(after.database, 64 * 4_096)
      // What the write-ahead log holds, and the file system's blocks.
      assert.isAbove(after.checkpointBytes ?? 0, 0)
      assert.strictEqual(after.blockBytes, statfsSync(directory).bsize)
      assert.strictEqual(after.running, 0)
      // Two items running, one of them with its lease run out, counted too:
      // its writer may still write its outcome. A queued one is not.
      yield* sql`INSERT INTO jobs (id, kind, status, submitted_at) VALUES ('j', 'batch', 'running', 0)`
      yield* sql`INSERT INTO job_items (job_id, position, status, lease, lease_expires_at)
        VALUES ('j', 0, 'running', 'live', ${Date.now() + 60_000}), ('j', 1, 'running', 'gone', 0),
          ('j', 2, 'queued', NULL, NULL)`
      assert.strictEqual((yield* read.room.read).running, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

// The two figures' cases write to the disk at length: the row case 10,000
// synced commits, each after a truncating checkpoint, and the batch case
// 250,000 rows and two indexes built over them. On GitHub-hosted Windows
// runners, in 28 runs of windows.yml from 2026-12-12 to 2026-12-16, the row
// case took 131 to 569 seconds, past 300 in ten of them, and the batch case
// 32 to 116, so there each may take twice the slowest.
const figureLimit = process.platform === "win32" ? 1_200_000 : 300_000

describe("Storage's figure for a row of the cache's index", () => {
  it.effect(
    "allows each row the most log its write takes, a split's pages included, as rows are added one at a time",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const log = join(directory, `${Storage.databaseFile}-wal`)
        // A key as the cache makes one, a SHA-256 in hex, and its row's two times.
        const allowed = Storage.writtenBytesOfIndexRow(64 + 32)
        let most = 0
        // Stored a millisecond apart, as now, and kept seven days, the
        // default, so that each time takes as many bytes as a real one.
        const now = 1_800_000_000_000
        for (let row = 0; row < 10_000; row++) {
          yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
          const key = createHash("sha256").update(String(row)).digest("hex")
          yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at)
            VALUES (${key}, ${now + row}, ${now + row + 7 * 24 * 60 * 60 * 1_000})`
          most = Math.max(most, statSync(log).size)
        }
        // Splits write more log than a row alone, past the 16 pages a row
        // was counted with before its indexes held its times: the figure
        // holds them.
        assert.isAbove(most, 16 * 4_096)
        assert.isAtMost(most, allowed)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    figureLimit
  )
})

describe("Storage's figure for results whose times the cache lowers", () => {
  it.effect(
    "allows a batch the most log its change takes, as its rows lie apart in their table and in indexes built over them all",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const { sql } = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
        const log = join(directory, `${Storage.databaseFile}-wal`)
        const day = 24 * 60 * 60 * 1_000
        // 250,000 results stored about 21 seconds apart, two months, each
        // kept a time of its own, as Engines given different times keep
        // them: one in 500 past seven days, the rest within. So a batch of
        // those to lower lies apart in the table, and their times, before
        // and after, lie among the others' in the index.
        let seed = 7
        const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647
        const now = 1_800_000_000_000
        yield* sql.withTransaction(Effect.gen(function*() {
          for (let row = 0; row < 250_000; row++) {
            const key = createHash("sha256").update(String(row)).digest("hex")
            const stored = now + row * 20_736
            const kept = row % 500 === 0
              ? 7 * day + 1 + random() * 23 * day
              : 3_600_000 + random() * (7 * day - 3_600_000)
            yield* sql`INSERT INTO cache_entries (key, stored_at, expires_at)
              VALUES (${key}, ${stored}, ${Math.round(stored + kept)})`
          }
        }))
        // The indexes of times built over them all, as the upgrade builds
        // them, from the schema's own definitions: many of their pages are
        // then full, and an entry moved into one may split it.
        const indexes = yield* sql<{ readonly name: string; readonly sql: string }>`SELECT name, sql
          FROM sqlite_master WHERE type = 'index' AND name IN ('cache_entries_expiring', 'cache_entries_stored')`
        assert.strictEqual(indexes.length, 2)
        for (const index of indexes) {
          yield* sql.unsafe(`DROP INDEX ${index.name}`)
          yield* sql.unsafe(index.sql)
        }
        // A batch lowered to seven days as the cache lowers it, after a
        // truncating checkpoint.
        const ids = yield* sql<{ readonly id: number }>`SELECT rowid AS id FROM cache_entries
          WHERE expires_at > stored_at + ${7 * day} ORDER BY rowid LIMIT 500`
        assert.strictEqual(ids.length, 500)
        yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
        yield* sql.withTransaction(
          sql`UPDATE cache_entries SET expires_at = stored_at + ${7 * day}
            WHERE ${sql.in("rowid", ids.map(({ id }) => id))} AND expires_at > stored_at + ${7 * day}`
        )
        const written = statSync(log).size
        // More than five pages a row: the figure holds it.
        assert.isAbove(written, Storage.writtenBytesOfRemoval(0) + 5 * 500 * 4_096)
        assert.isAtMost(written, Storage.writtenBytesOfMovedRows(500))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    figureLimit
  )
})

describe("Storage's floor", () => {
  it.effect("reads a room that logs a failed read once, at the first, and once more when it reads it again", () => {
    const lines: Array<string> = []
    const logger = Logger.make(({ logLevel, message }) => {
      lines.push(`${logLevel} ${String(Array.isArray(message) ? message[0] : message)}`)
    })
    return Effect.gen(function*() {
      const readable = [false, false, false, true, true, false]
      let read = 0
      const room = Effect.suspend(() =>
        (readable[read++] ?? true)
          ? Effect.succeed({ fileSystem: 0, database: 0, running: 0 })
          : Effect.fail(new Storage.StorageUnavailable({ path: ":memory:", reason: "unreadable" }))
      )
      // Through a floor as the Engine makes one.
      const watched = (yield* Storage.makeFloor(0, room, 0)).room
      for (const _ of readable) yield* Effect.ignore(watched)
      assert.deepStrictEqual(
        lines.map((line) => line.split(":")[0]),
        [
          "Warn The Engine could not read the room left on its disk, so it goes on as without a floor, but for the jobs that wait for room",
          "Info The Engine reads the room left on its disk again",
          "Warn The Engine could not read the room left on its disk, so it goes on as without a floor, but for the jobs that wait for room"
        ]
      )
    }).pipe(Effect.provide(Logger.layer([logger])))
  })
})

const DataVersionRows = Schema.Tuple([Schema.Struct({ data_version: Schema.Int })])

describe("Storage, removing", () => {
  it.effect("leaves a removed row's text in none of the database's files, its write-ahead log included", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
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
      const directory = yield* newStateDirectory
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
      const directory = yield* newStateDirectory
      const storage = yield* open(directory).pipe(Effect.provide(Logger.layer([warnings.logger, failures.logger])))
      const text = "a-site-the-user-fetched.example"
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      // The checkpoint from the opening has run.
      yield* TestClock.adjust("1 minute")
      // Written and removed within one minute, so the log holds the page
      // with the row and the page without it.
      yield* storage.sql`INSERT INTO notes (value) VALUES (${text})`
      yield* storage.sql`DELETE FROM notes`
      // Another connection, which runs no checkpoint of its own, holds the
      // write lock for longer than a checkpoint waits.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* warnings.count, 0)
      yield* TestClock.adjust(Storage.lockWait)
      // The passive checkpoint, which needs no write lock, copied the page
      // without the row into the database; truncating the log waited for
      // the other connection, gave up, and was logged.
      assert.strictEqual(yield* warnings.count, 1)
      assert.strictEqual(yield* failures.count, 0)
      // On Windows the shared memory cannot be read while the other connection holds its lock, whose byte ranges in it
      // Windows locks; it holds the log's index, which the case above reads on every system.
      assert.deepStrictEqual(
        yield* filesHolding(directory, text, { sharedMemory: process.platform !== "win32" }),
        [`${Storage.databaseFile}-wal`]
      )
      other.exec("ROLLBACK")
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* filesHolding(directory, text), [])
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // SQLite's own checkpoint, a passive one, once the log passes 1,000 pages, copies it into the database before the
  // commit that passed them returns: on Windows that took seconds a time. Storage turns it off, and checkpoints
  // the log itself, outside any transaction, before the next statement or transaction once the log is past
  // `checkpointAtBytes`.
  it.effect("runs no checkpoint within a commit, and keeps the log to its size and one write through a long write", () =>
    Effect.gen(function*() {
      const { storage, logBytes, transaction } = yield* logOnDisk
      yield* storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
      yield* transaction
      const oneWrite = logBytes()
      // 40 of them, about 10 MiB: past twice SQLite's own point, 1,000 pages, and below Storage's size, so the log
      // holds every frame, none copied back within a commit.
      for (let count = 1; count < 40; count++) yield* transaction
      assert.isAbove(logBytes(), 10 * 2 ** 20)
      // 80 more, about 20 MiB, past Storage's size: the log never holds more than the size and the one write that
      // took it past, and is emptied once.
      let most = 0
      let emptied = 0
      for (let count = 0; count < 80; count++) {
        const before = logBytes()
        yield* transaction
        const after = logBytes()
        if (after < before) emptied++
        most = Math.max(most, after)
      }
      assert.isAtMost(most, Storage.checkpointAtBytes + oneWrite)
      assert.strictEqual(emptied, 1)
      assert.lengthOf(yield* storage.sql`SELECT rowid FROM notes`, 64 * 120)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("checkpoints a log past its size before the next statement, transaction or reserved connection, not in the write that passed it", () =>
    Effect.gen(function*() {
      const { storage, logBytes, pastSize } = yield* logOnDisk
      // The transaction that took the log past the size returns with it past.
      yield* pastSize
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      // A statement outside a transaction, which writes nothing, empties it first.
      yield* storage.sql`SELECT 1`
      assert.strictEqual(logBytes(), 0)
      // So does a transaction's start.
      yield* pastSize
      yield* storage.sql.withTransaction(storage.sql`SELECT 1`)
      assert.strictEqual(logBytes(), 0)
      // And a connection reserved, as the release check's claim takes one.
      yield* pastSize
      yield* Effect.scoped(
        Effect.flatMap(storage.sql.reserve, (connection) => connection.execute("SELECT 1", [], undefined))
      )
      assert.strictEqual(logBytes(), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("holds a log another Engine emptied to the size again, after a checkpoint another connection kept from emptying it", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const { storage, directory, logBytes, pastSize } = yield* logOnDisk
      // Another connection reads, holding the log as it is, so the checkpoint past the size cannot empty it.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN")
      other.prepare("SELECT COUNT(*) FROM notes").get()
      yield* pastSize
      yield* storage.sql`SELECT 1`
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      // The other connection, as another Engine, empties it once its read ends, and fills it past the size again
      // itself, its own checkpoint off as Storage's is, before this Engine runs another statement.
      other.exec("COMMIT")
      other.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      assert.strictEqual(logBytes(), 0)
      other.exec("PRAGMA wal_autocheckpoint = 0")
      const insert = other.prepare("INSERT INTO notes (value) VALUES (randomblob(3072))")
      for (let count = 0; count < 80 && logBytes() <= Storage.checkpointAtBytes; count++) {
        other.exec("BEGIN")
        for (let row = 0; row < 64; row++) insert.run()
        other.exec("COMMIT")
      }
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      // This Engine's next statement empties it, without the minute's checkpoint.
      yield* storage.sql`SELECT 1`
      assert.strictEqual(logBytes(), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts the minute's checkpoint passive though the log is past its size", () =>
    Effect.gen(function*() {
      // Storage's spans as they open, from its opening: its fibers take its tracer then.
      const opened: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span: (options) => {
          const span = Tracer.nativeTracer.span(options)
          opened.push(span)
          return span
        }
      })
      const { logBytes, pastSize } = yield* logOnDiskTraced(tracer)
      yield* pastSize
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      // No statement follows, and the minute's checkpoint empties the log: passive first, as always, with no
      // checkpoint past the size run before it.
      const from = opened.length
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(logBytes(), 0)
      const names = opened.slice(from).map((span) => span.name)
      assert.include(names, "Storage.checkpointWriteAheadLog")
      assert.notInclude(names, "Storage.checkpointPastSize")
      const modes = opened.slice(from).filter((span) => span.name === "Storage.checkpoint").map((span) =>
        span.attributes.get("mode")
      )
      assert.deepStrictEqual(modes, ["PASSIVE", "TRUNCATE"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("checkpoints a log past its size before a write that comes while the minute's checkpoint waits to try again", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const { storage, directory, logBytes, pastSize } = yield* logOnDisk
      // Another connection reads, keeping the log, while it passes the size with no statement after.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN")
      other.prepare("SELECT COUNT(*) FROM notes").get()
      yield* pastSize
      // The minute's checkpoint cannot empty it, and waits to try again; meanwhile the read ends.
      yield* TestClock.adjust("1 minute")
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      other.exec("COMMIT")
      // A write now checkpoints the log first, as any statement does, before it adds to it.
      yield* storage.sql`INSERT INTO late (value) VALUES ('after')`
      assert.isBelow(logBytes(), 2 ** 20)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("holds the log to its size and one write of each Engine that writes as it passes, and empties it at the next statement", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const { storage, directory, logBytes, transaction } = yield* logOnDisk
      yield* storage.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
      yield* transaction
      const oneWrite = logBytes()
      // Just below the size.
      for (let count = 0; count < 80 && logBytes() + oneWrite <= Storage.checkpointAtBytes; count++) {
        yield* transaction
      }
      assert.isAtMost(logBytes(), Storage.checkpointAtBytes)
      // Another Engine's connection, its own checkpoint off as Storage's is, writes as much in a transaction.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("PRAGMA wal_autocheckpoint = 0")
      const insert = other.prepare("INSERT INTO notes (value) VALUES (randomblob(3072))")
      // This Engine's next transaction checks the size, still below it; the other's write, which takes the log
      // past it, lands before this one takes SQLite's write lock, as when two Engines write at once: run as this
      // transaction's cutoff is read, between the two.
      let otherWrote = false
      const testClock = yield* Clock.Clock
      const clock = withMonotonicTime(testClock, () => {
        if (!otherWrote) {
          otherWrote = true
          other.exec("BEGIN IMMEDIATE")
          for (let row = 0; row < 64; row++) insert.run()
          other.exec("COMMIT")
        }
        return testClock.monotonicTimeNanosUnsafe()
      })
      const cutoff = Monotonic.after(yield* Monotonic.now, hour)
      yield* transaction.pipe(
        Effect.provideService(Storage.CurrentLockCutoff, cutoff),
        Effect.provideService(Clock.Clock, clock)
      )
      assert.isTrue(otherWrote)
      // Past the size by the other's write and this one's: one each.
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      assert.isAtMost(logBytes(), Storage.checkpointAtBytes + 2 * oneWrite)
      // This Engine's next statement empties it.
      yield* storage.sql`SELECT 1`
      assert.strictEqual(logBytes(), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("tries no checkpoint within a transaction a statement opened, and empties the log after its commit", () =>
    Effect.gen(function*() {
      const { storage, logBytes } = yield* logOnDisk
      // A transaction opened by a statement of its own, as Storage lets one be: within it, the log passes the size as
      // SQLite writes out the pages its cache cannot hold, and the statements after that run in the same transaction.
      yield* storage.sql`BEGIN`
      for (let row = 0; row < 12_000 && logBytes() <= Storage.checkpointAtBytes; row++) {
        yield* storage.sql`INSERT INTO notes (value) VALUES (randomblob(3072))`
      }
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      yield* storage.sql`INSERT INTO late (value) VALUES ('within')`
      yield* storage.sql`COMMIT`
      assert.isAbove(logBytes(), Storage.checkpointAtBytes)
      // The statement after the commit empties it, as after any write that took it past the size.
      yield* storage.sql`SELECT 1`
      assert.strictEqual(logBytes(), 0)
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM late`, [{ value: "within" }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts no write past its cutoff once a checkpoint before it has taken it there, on its own or as a transaction's start", () =>
    Effect.gen(function*() {
      const { storage, pastSize } = yield* logOnDisk
      // Each checkpoint past the size takes an hour of the monotonic clock: a tracer moves the clock on as one begins.
      let checkpoints = 0
      const tracer = Tracer.make({
        span: (options) => {
          if (options.name === "Storage.checkpointPastSize") checkpoints++
          return Tracer.nativeTracer.span(options)
        }
      })
      const testClock = yield* Clock.Clock
      const clock = withMonotonicTime(
        testClock,
        () => testClock.monotonicTimeNanosUnsafe() + BigInt(checkpoints * hour) * 1_000_000n
      )
      // A write held to a cutoff 100 ms away, as a Fetch's recording is: refused, with SQLite's `SQLITE_BUSY`.
      const heldToCutoff = <A, R>(write: Effect.Effect<A, SqlError, R>) =>
        Effect.gen(function*() {
          const cutoff = Monotonic.after(yield* Monotonic.now.pipe(Effect.provideService(Clock.Clock, clock)), 100)
          const error = yield* Effect.flip(write).pipe(
            Effect.provideService(Storage.CurrentLockCutoff, cutoff),
            Effect.provideService(Clock.Clock, clock),
            Effect.withTracer(tracer)
          )
          assert.strictEqual((Storage.sqliteCodeOf(error) ?? 0) & 0xff, sqliteBusy)
        })
      yield* pastSize
      yield* heldToCutoff(storage.sql`INSERT INTO late (value) VALUES ('a statement')`)
      assert.strictEqual(checkpoints, 1)
      yield* pastSize
      yield* heldToCutoff(storage.sql.withTransaction(storage.sql`INSERT INTO late (value) VALUES ('a transaction')`))
      assert.strictEqual(checkpoints, 2)
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM late`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

// SQLite's primary result code for a lock another connection holds.
const sqliteBusy = 5

layer(NodeServices.layer, { excludeTestServices: true })("Storage, beside another connection's lock", (it) => {
  it.effect("goes on turning the Engine's thread while another connection holds the write lock, and writes once it is let go", () =>
    Effect.gen(function*() {
      // How long a sleep of 5 ms takes here, the middle of a few, before the Engine opens anything that could hold the
      // thread: about 5 ms on Linux and macOS, and on Windows a clock tick, about 16 ms on a hosted runner.
      const sleeps: Array<number> = []
      for (let sleep = 0; sleep < 11; sleep++) {
        const before = performance.now()
        yield* Effect.sleep("5 millis")
        sleeps.push(performance.now() - before)
      }
      const turnMs = middle(sleeps)
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      // Another connection, as another Engine's transaction, holds the write
      // lock, and only a timer on this thread lets it go: had the write
      // waited on the thread, the timer could not have fired until the wait
      // gave up, and the write would have failed.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const heldMs = 300
      const letGo = setTimeout(() => other.exec("ROLLBACK"), heldMs)
      yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(letGo)))
      // A fiber that counts its turns, a few milliseconds apart, while the
      // write waits.
      let turns = 0
      const counting = yield* Effect.forkScoped(
        Effect.forever(
          Effect.sleep("5 millis").pipe(Effect.andThen(Effect.sync(() => {
            turns += 1
          })))
        )
      )
      const started = performance.now()
      yield* storage.sql`INSERT INTO notes (value) VALUES ('kept')`
      const tookMs = performance.now() - started
      yield* Fiber.interrupt(counting)
      assert.isAtLeast(tookMs, heldMs - 5)
      // As many turns at most as such sleeps fill 300 ms; a third of them, under a loaded machine.
      assert.isAtLeast(turns, Math.floor(heldMs / turnMs / 3), JSON.stringify({ turnMs }))
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [{ value: "kept" }])
    }).pipe(Effect.scoped))

  it.effect("leaves no transaction open, nor the write lock held, wherever a transaction's start is interrupted", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      // Another connection that waits for no lock, to find whether this
      // Engine's connection still holds the write lock.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile), { timeout: 0 })
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      // A fiber that yields after every step, interrupted after each of the
      // first steps of its transaction in turn, from before its lease to
      // after its `BEGIN IMMEDIATE`.
      for (let interruptedAfter = 0; interruptedAfter < 60; interruptedAfter++) {
        const transaction = yield* Effect.forkChild(
          storage.sql.withTransaction(storage.sql`INSERT INTO notes (value) VALUES ('interrupted')`).pipe(
            Effect.provideService(MaxOpsBeforeYield, 1)
          )
        )
        for (let step = 0; step < interruptedAfter; step++) yield* Effect.yieldNow
        yield* Fiber.interrupt(transaction)
        other.exec("BEGIN IMMEDIATE")
        other.exec("ROLLBACK")
      }
      // The Engine's next transaction begins, and its write lands.
      yield* storage.sql.withTransaction(storage.sql`INSERT INTO notes (value) VALUES ('kept')`)
      const [kept] = yield* storage.sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM notes
        WHERE value = 'kept'`
      assert.strictEqual(kept?.count, 1)
    }).pipe(Effect.scoped))

  it.effect("opens a database another connection is creating once it lets go, turning the Engine's thread meanwhile", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* openedStateDirectory
      // Another Engine creating the database holds it whole, before its
      // switch to the write-ahead log, which needs that lock too; only a
      // timer on this thread lets it go.
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN EXCLUSIVE")
      other.exec("CREATE TABLE other_notes (value TEXT NOT NULL)")
      const heldMs = 300
      const letGo = setTimeout(() => other.exec("COMMIT"), heldMs)
      yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(letGo)))
      const started = performance.now()
      const storage = yield* open(directory)
      assert.isAtLeast(performance.now() - started, heldMs - 5)
      const [mode] = yield* storage.sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`
      assert.strictEqual(mode?.journal_mode, "wal")
    }).pipe(Effect.scoped))

  it.effect("lets another Engine in the same process go on with a transaction that yields between its statements", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const first = yield* open(directory)
      const second = yield* open(directory)
      yield* first.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const holding = yield* Deferred.make<void>()
      // The first Engine's transaction takes the write lock, then waits
      // before its next statement, as one that reads the room or another
      // fiber's work between its statements does.
      const transaction = yield* Effect.forkScoped(first.sql.withTransaction(Effect.gen(function*() {
        yield* first.sql`INSERT INTO notes (value) VALUES ('first')`
        yield* Deferred.succeed(holding, undefined)
        yield* Effect.sleep("100 millis")
        yield* first.sql`INSERT INTO notes (value) VALUES ('first, again')`
      })))
      yield* Deferred.await(holding)
      // The second Engine's write, which had it waited on the thread, would
      // have kept the first from its next statement until the wait gave up.
      const started = performance.now()
      yield* second.sql`INSERT INTO notes (value) VALUES ('second')`
      const tookMs = performance.now() - started
      yield* Fiber.join(transaction)
      assert.isBelow(tookMs, Duration.toMillis(Storage.lockWait) / 2)
      assert.deepStrictEqual(yield* second.sql`SELECT value FROM notes ORDER BY rowid`, [
        { value: "first" },
        { value: "first, again" },
        { value: "second" }
      ])
    }).pipe(Effect.scoped))
})

describe("Storage, beside a lock held past its wait", () => {
  it.effect("runs no try that got its own Engine's connection only after the wait for the lock ended", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      // The write tries at 0, 1, 3, 7, 15 and 31 ms, then every 25 ms: its
      // last try starts at 4,981 ms, within the wait's 5 s.
      const write = yield* Effect.forkScoped(Effect.flip(storage.sql`INSERT INTO notes (value) VALUES ('late')`))
      yield* TestClock.adjust("4970 millis")
      // This Engine's own work takes the connection before that last try,
      // which waits for it until the lock and the connection are both let
      // go, after the wait has ended.
      const held = yield* Scope.make()
      yield* storage.sql.reserve.pipe(Scope.provide(held))
      yield* TestClock.adjust("130 millis")
      assert.isUndefined(write.pollUnsafe())
      other.exec("ROLLBACK")
      yield* Scope.close(held, Exit.void)
      const error = yield* Fiber.join(write)
      assert.strictEqual((Storage.sqliteCodeOf(error) ?? 0) & 0xff, sqliteBusy)
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads while its write waits for another connection's lock, on its own and as a transaction's start", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      yield* storage.sql`INSERT INTO notes (value) VALUES ('kept')`
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const writes = [
        storage.sql`INSERT INTO notes (value) VALUES ('alone')`,
        storage.sql.withTransaction(storage.sql`INSERT INTO notes (value) VALUES ('in a transaction')`)
      ]
      for (const write of writes) {
        const waiting = yield* Effect.forkScoped(Effect.flip(write))
        yield* TestClock.adjust("100 millis")
        // The read takes the connection between the write's tries, with the
        // test's clock where it was, and the write goes on waiting.
        assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [{ value: "kept" }])
        assert.isUndefined(waiting.pollUnsafe())
        yield* TestClock.adjust(Storage.lockWait)
        const error = yield* Fiber.join(waiting)
        assert.strictEqual((Storage.sqliteCodeOf(error) ?? 0) & 0xff, sqliteBusy)
      }
      other.exec("ROLLBACK")
      // Their tries left the connection as it was: the next write lands.
      yield* storage.sql.withTransaction(storage.sql`INSERT INTO notes (value) VALUES ('after')`)
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes ORDER BY rowid`, [
        { value: "kept" },
        { value: "after" }
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts no try after a cutoff it is given, and runs no first try once it has passed", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      const insert = storage.sql`INSERT INTO notes (value) VALUES ('late')`
      const cutoff = Monotonic.after(yield* Monotonic.now, 100)
      const write = yield* Effect.forkScoped(
        Effect.flip(insert).pipe(Effect.provideService(Storage.CurrentLockCutoff, cutoff))
      )
      yield* TestClock.adjust("99 millis")
      assert.isUndefined(write.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      assert.strictEqual((Storage.sqliteCodeOf(yield* Fiber.join(write)) ?? 0) & 0xff, sqliteBusy)
      // With the connection free and the cutoff passed, a first try runs
      // nothing.
      yield* TestClock.adjust("1 millis")
      const error = yield* Effect.flip(insert).pipe(Effect.provideService(Storage.CurrentLockCutoff, cutoff))
      assert.strictEqual((Storage.sqliteCodeOf(error) ?? 0) & 0xff, sqliteBusy)
      other.exec("ROLLBACK")
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("runs no first try that gets its own Engine's connection only after a cutoff it is given, on its own or as a transaction's start", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const writes = [
        storage.sql`INSERT INTO notes (value) VALUES ('late')`,
        storage.sql.withTransaction(storage.sql`INSERT INTO notes (value) VALUES ('late, in a transaction')`)
      ]
      for (const insert of writes) {
        // No other connection holds anything: this Engine's own work holds
        // its connection past the cutoff.
        const held = yield* Scope.make()
        yield* storage.sql.reserve.pipe(Scope.provide(held))
        const cutoff = Monotonic.after(yield* Monotonic.now, 100)
        const write = yield* Effect.forkScoped(
          Effect.flip(insert).pipe(Effect.provideService(Storage.CurrentLockCutoff, cutoff))
        )
        yield* TestClock.adjust("200 millis")
        yield* Scope.close(held, Exit.void)
        assert.strictEqual((Storage.sqliteCodeOf(yield* Fiber.join(write)) ?? 0) & 0xff, sqliteBusy)
      }
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts no try once the wait has passed, though the lock is let go just before it ends", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      // The write tries at 0, 1, 3, 7, 15 and 31 ms, then every 25 ms: its
      // last try starts at 4,981 ms, and the sleep after it ends at 5,000.
      const write = yield* Effect.forkScoped(Effect.flip(storage.sql`INSERT INTO notes (value) VALUES ('late')`))
      yield* TestClock.adjust("4990 millis")
      // Let go after the last try and before the wait ends: a try started
      // at 5,000 ms would take the lock and write the row.
      other.exec("ROLLBACK")
      yield* TestClock.adjust("100 millis")
      const error = yield* Fiber.join(write)
      assert.strictEqual((Storage.sqliteCodeOf(error) ?? 0) & 0xff, sqliteBusy)
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails a statement with SQLite's busy code at the end of the wait, counted on the monotonic clock", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const other = new DatabaseSync(path.join(directory, Storage.databaseFile))
      yield* Effect.addFinalizer(() => Effect.sync(() => other.close()))
      other.exec("BEGIN IMMEDIATE")
      // A step of the wall clock back an hour once the write has met the
      // lock, as a time sync can make, neither lengthens the wait nor
      // shortens it.
      let met = false
      const clock = steppingBy(yield* Clock.clockWith(Effect.succeed), -hour, () => met)
      const write = yield* Effect.forkScoped(
        Effect.flip(storage.sql`INSERT INTO notes (value) VALUES ('late')`).pipe(
          Effect.provideService(Clock.Clock, clock)
        )
      )
      yield* TestClock.adjust("1 millis")
      met = true
      // Still trying just before the wait ends.
      yield* TestClock.adjust(Duration.subtract(Storage.lockWait, Duration.millis(2)))
      assert.isUndefined(write.pollUnsafe())
      yield* TestClock.adjust(Duration.millis(2))
      const error = yield* Fiber.join(write)
      assert.strictEqual((Storage.sqliteCodeOf(error) ?? 0) & 0xff, sqliteBusy)
      other.exec("ROLLBACK")
      assert.deepStrictEqual(yield* storage.sql`SELECT value FROM notes`, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** The versions of the `NewerDatabase` Storage refused `error`'s statement for, if it did. */
const versionsRefused = (error: SqlError) => {
  const newer = Storage.newerOf(error)
  return newer === undefined ? undefined : { found: newer.found, known: newer.known }
}

describe("Storage, beside a newer Engine", () => {
  it.effect("reads and writes nothing once a newer Engine has migrated the database, and logs why once", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const logged = errorsLogged()
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      yield* storage.sql`INSERT INTO notes (value) VALUES ('before')`
      yield* migrateAsNewer(directory)
      const statements = {
        "a write on its own": storage.sql`INSERT INTO notes (value) VALUES ('after')`,
        "a transaction": storage.sql.withTransaction(
          storage.sql`INSERT INTO notes (value) VALUES ('in a transaction')`
        ),
        "a read": storage.sql`SELECT value FROM notes`,
        "a write on a reserved connection": Effect.scoped(
          Effect.flatMap(
            storage.sql.reserve,
            (connection) => connection.execute("INSERT INTO notes (value) VALUES ('reserved')", [], undefined)
          )
        )
      }
      for (const [what, statement] of Object.entries(statements)) {
        const error = yield* Effect.flip(statement.pipe(Effect.provide(logged.layer)))
        assert.deepStrictEqual(versionsRefused(error), { found: refusal.found, known: refusal.known }, what)
        assert.include(Storage.reasonOf(error), refusal.message, what)
      }
      // A transaction begun by a statement of its own is refused as it
      // begins, and rolled back, so that the next statement begins none.
      const begun = yield* Effect.flip(storage.sql`BEGIN IMMEDIATE`)
      assert.deepStrictEqual(versionsRefused(begun), { found: refusal.found, known: refusal.known })
      const after = yield* Effect.flip(storage.sql`INSERT INTO notes (value) VALUES ('begun')`)
      assert.deepStrictEqual(versionsRefused(after), { found: refusal.found, known: refusal.known })
      assert.deepStrictEqual(readAsNewer(directory, "SELECT value FROM notes"), [{ value: "before" }])
      const messages = yield* logged.messages
      assert.strictEqual(messages.length, 1, JSON.stringify(messages))
      assert.deepStrictEqual(messages, [refusal.message])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives the Engine the newer version at its first refusal, and stops work in the background on it, after saying what it leaves", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      const stopped = yield* Deferred.make<void>()
      const said: Array<string> = []
      const work = yield* Effect.forkChild(Storage.untilNewer(
        storage.newer,
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))),
        (found) => Effect.sync(() => said.push(`${found.found} past ${found.known}, before the stop`))
      ))
      yield* storage.sql`SELECT 1`
      yield* migrateAsNewer(directory)
      // Nothing is found until a statement is refused for it.
      assert.isTrue(Option.isNone(yield* storage.newer.foundNow))
      assert.isUndefined(work.pollUnsafe())
      yield* Effect.flip(storage.sql`SELECT 1`)
      assert.deepStrictEqual(yield* storage.newer.foundNow, Option.some(refusal))
      assert.deepStrictEqual(yield* storage.newer.found, refusal)
      yield* Fiber.join(work)
      yield* Deferred.await(stopped)
      assert.deepStrictEqual(said, [`${refusal.found} past ${refusal.known}, before the stop`])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives the Engine the newer version even when the statement that found it is interrupted as it says why", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`SELECT 1`
      yield* migrateAsNewer(directory)
      // The first refusal's caller goes away as Storage logs why it stops: its fiber is interrupted from the log line.
      const interrupting = Logger.make(({ fiber, logLevel }) => {
        if (logLevel === "Error") fiber.interruptUnsafe()
      })
      const first = yield* Effect.forkChild(storage.sql`SELECT 1`.pipe(Effect.provide(Logger.layer([interrupting]))))
      yield* Fiber.await(first)
      // The next statement is refused too, and the Engine has the newer version, so its interfaces answer so.
      yield* Effect.flip(storage.sql`SELECT 1`)
      assert.deepStrictEqual(yield* storage.newer.foundNow, Option.some(refusal))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "gives the Engine the newer version once, whichever step of the first refused statement its interruption comes after",
    () =>
      Effect.gen(function*() {
        const outdated = Engine.outdatedOf(refusal)
        // Each step of the statement's path is one operation of its fiber, which yields after each
        // (`MaxOpsBeforeYield`), so that the walk interrupts it after the first `step` of them, in turn, until it
        // ends before the interruption. Two kinds of place the walk cannot reach on their own: a call into SQLite,
        // which `node:sqlite` runs whole on the thread, so an interruption lands only before or after it; and a step
        // inside an uninterruptible region, as Storage's mark, giving and log line of the finding and a transaction's
        // `BEGIN` and end, where the interruption lands at the region's end, which the walk reaches.
        let ended = false
        let walked = 0
        for (let step = 0; !ended && step < 5_000; step++) {
          // Each step on a database of its own, closed before the next.
          ended = yield* Effect.scoped(Effect.gen(function*() {
            const directory = yield* newStateDirectory
            const storage = yield* open(directory)
            yield* storage.sql`SELECT 1`
            yield* migrateAsNewer(directory)
            const logged = errorsLogged()
            const first = yield* Effect.forkChild(
              storage.sql`SELECT 1`.pipe(Effect.provideService(MaxOpsBeforeYield, 1), Effect.provide(logged.layer))
            )
            for (let yielded = 0; yielded < step; yielded++) yield* Effect.yieldNow
            const endedFirst = first.pollUnsafe() !== undefined
            yield* Fiber.interrupt(first)
            // The next statement is refused; the finding is given, and told, once; the Engine answers engine_outdated.
            yield* Effect.flip(storage.sql`SELECT 1`.pipe(Effect.provide(logged.layer)))
            assert.deepStrictEqual(yield* storage.newer.foundNow, Option.some(refusal), `after step ${step}`)
            assert.deepStrictEqual(yield* logged.messages, [refusal.message], `after step ${step}`)
            const answered = yield* Effect.exit(
              Engine.answeringOutdated(Effect.void).pipe(
                Effect.provide(Engine.outdatedLayer.pipe(Layer.provide(Layer.succeed(Storage.Storage, storage))))
              )
            )
            assert.deepStrictEqual(answered, Exit.fail(outdated), `after step ${step}`)
            return endedFirst
          }))
          walked = step
        }
        assert.isTrue(ended, "the statement never ended within the walk")
        // The walk covered more than the statement's first step.
        assert.isAbove(walked, 10, `walked ${walked} steps`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  it.effect("finds nothing of a database newer as it opens, which migrate reports, nor of one in memory", () =>
    Effect.gen(function*() {
      const directory = yield* openedStateDirectory
      yield* migrateAsNewer(directory)
      assert.strictEqual((yield* Effect.flip(open(directory)))._tag, "MigrationFailed")
      const memory = yield* Layer.build(Storage.layerMemory).pipe(Effect.map(Context.get(Storage.Storage)))
      yield* memory.sql`SELECT 1`
      assert.isTrue(Option.isNone(yield* memory.newer.foundNow))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a write of a transaction whose snapshot a newer Engine's migration passed, and writes nothing", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      // A deferred transaction, as each statement outside one runs: its
      // check of the version fixed its snapshot before the migration.
      const error = yield* storage.sql.withTransaction(Effect.gen(function*() {
        yield* storage.sql`SELECT value FROM notes`
        yield* migrateAsNewer(directory)
        yield* storage.sql`INSERT INTO notes (value) VALUES ('after')`
      })).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN DEFERRED"), Effect.flip)
      assert.instanceOf(error, SqlError)
      if (error instanceof SqlError) assert.isTrue(Storage.isLocked(error), Storage.reasonOf(error))
      assert.deepStrictEqual(readAsNewer(directory, "SELECT value FROM notes"), [])
      // Tried again, it is refused for the version.
      const again = yield* Effect.flip(storage.sql`INSERT INTO notes (value) VALUES ('after')`)
      assert.deepStrictEqual(versionsRefused(again), { found: refusal.found, known: refusal.known })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a statement of a transaction that SQLite ended, once a newer Engine has migrated the database, and writes nothing", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const error = yield* storage.sql.withTransaction(Effect.gen(function*() {
        yield* storage.sql`INSERT INTO notes (value) VALUES ('in the transaction')`
        // SQLite ends a transaction by itself on some failures, as on a full
        // disk; a ROLLBACK ends it as they do, and lets the migration run.
        yield* storage.sql`ROLLBACK`
        yield* migrateAsNewer(directory).pipe(Effect.orDie)
        yield* storage.sql`INSERT INTO notes (value) VALUES ('after')`
      })).pipe(Effect.flip)
      assert.deepStrictEqual(versionsRefused(error), { found: refusal.found, known: refusal.known })
      assert.deepStrictEqual(readAsNewer(directory, "SELECT value FROM notes"), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a nested transaction's statement once SQLite ended the transaction around it and a newer Engine has migrated the database, and writes nothing", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const storage = yield* open(directory)
      yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
      const error = yield* storage.sql.withTransaction(Effect.gen(function*() {
        yield* storage.sql`ROLLBACK`
        yield* migrateAsNewer(directory).pipe(Effect.orDie)
        // A nested transaction's SAVEPOINT, with no transaction open, begins one of its own.
        yield* storage.sql.withTransaction(storage.sql`INSERT INTO notes (value) VALUES ('nested')`)
      })).pipe(Effect.flip)
      assert.deepStrictEqual(versionsRefused(error), { found: refusal.found, known: refusal.known })
      assert.deepStrictEqual(readAsNewer(directory, "SELECT value FROM notes"), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses to open a database a newer Engine migrated, saying which versions", () =>
    Effect.gen(function*() {
      const directory = yield* openedStateDirectory
      yield* migrateAsNewer(directory)
      const error = yield* Effect.flip(open(directory))
      assert.instanceOf(error, Storage.MigrationFailed)
      assert.strictEqual(
        error.reason,
        `it is at version ${refusal.found}, from a newer Engine; this one knows ${refusal.known}`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

const sqlError = (message: string) => new SqlError({ reason: new UnknownError({ cause: new Error(message) }) })

describe("Storage.inTransaction", () => {
  const failures = {
    statement: (error: SqlError) => ({ kind: "statement", error }),
    end: (error: SqlError) => ({ kind: "end", error })
  }
  // A client whose every transaction ends as `outcome`, as Effect's ends one
  // whose statement or COMMIT failed (a failure) or whose ROLLBACK then
  // failed too (a defect).
  const endingAs = (outcome: Effect.Effect<never, SqlError>) =>
    Storage.inTransaction({ withTransaction: () => outcome }, failures)(Effect.void)

  it.effect("gives a failure to statement, a SqlError defect to end, and keeps any other defect a defect", () =>
    Effect.gen(function*() {
      const failed = sqlError("the statement failed")
      assert.deepStrictEqual(yield* Effect.flip(endingAs(Effect.fail(failed))), { kind: "statement", error: failed })
      const unended = sqlError("the rollback failed")
      assert.deepStrictEqual(yield* Effect.flip(endingAs(Effect.die(unended))), { kind: "end", error: unended })
      const bug = new Error("a bug")
      const exit = yield* Effect.exit(endingAs(Effect.die(bug)))
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause) && Cause.squash(exit.cause) === bug)
    }))
})

describe("Storage's size for its next checkpoint", () => {
  const past = Storage.checkpointAtBytes + 1
  it("holds the log to the size after a checkpoint that emptied it", () => {
    assert.strictEqual(Storage.checkpointAfter(0, "a", "b"), Storage.checkpointAtBytes)
    assert.strictEqual(Storage.checkpointAfter(Storage.checkpointAtBytes, "a", "a"), Storage.checkpointAtBytes)
  })

  it("lets the log grow by the size again after a checkpoint another connection kept from emptying it", () => {
    assert.strictEqual(Storage.checkpointAfter(past, "a", "a"), past + Storage.checkpointAtBytes)
  })

  // The checkpoint was kept from emptying one log, and another Engine emptied it and filled it past the size again
  // before this one read it: the log it reads is not the one it was kept from.
  it("holds a log whose salts changed during the checkpoint to the size, whatever its size", () => {
    assert.strictEqual(Storage.checkpointAfter(past, "a", "b"), Storage.checkpointAtBytes)
    assert.strictEqual(Storage.checkpointAfter(past, undefined, "b"), Storage.checkpointAtBytes)
    assert.strictEqual(Storage.checkpointAfter(past, "a", undefined), Storage.checkpointAtBytes)
  })
})
