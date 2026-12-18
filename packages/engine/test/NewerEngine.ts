// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Logger, Option, References } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as Storage from "../src/Storage.ts"

/**
 * The schema of an Engine of a newer release: this one's steps, and one
 * more, which adds a column to the jobs, as a later step might.
 */
const newerSteps: ReadonlyArray<Storage.Migration> = [
  ...Storage.migrations,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE jobs ADD COLUMN newer INTEGER`
  })
]

/**
 * Opens the database in `directory`, the state directory, as an Engine of a
 * newer release does, which migrates it to its version, past this Engine's,
 * and closes it again.
 */
export const migrateAsNewer = (directory: string) => Effect.scoped(Layer.build(Storage.layer(directory, newerSteps)))

/** The `NewerDatabase` a newer Engine's migration makes this Engine's Storage refuse its statements with. */
export const refusal = new Storage.NewerDatabase({ found: newerSteps.length, known: Storage.migrations.length })

/**
 * The rows `query` reads from the database in `directory`, on a connection
 * of its own, as a newer Engine reads them.
 */
export const readAsNewer = (directory: string, query: string): ReadonlyArray<unknown> => {
  const database = new DatabaseSync(join(directory, Storage.databaseFile), { readOnly: true })
  try {
    // As plain objects, which compare equal to the ones a test writes.
    return database.prepare(query).all().map((row) => Object.assign({}, row))
  } finally {
    database.close()
  }
}

/**
 * Asserts that `exit` failed with its module's error, whose reason says why:
 * Storage refused the statement for a database a newer Engine migrated.
 */
export const assertRefusedForNewer = <A, E>(exit: Exit.Exit<A, E>, what: string) => {
  assert.isTrue(Exit.isFailure(exit), `${what} succeeded`)
  if (Exit.isFailure(exit)) {
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    assert.include(
      typeof error === "object" && error !== null && "reason" in error ? String(error.reason) : "",
      refusal.message,
      `${what}'s error does not say why`
    )
  }
}

/** An error logged: its message, and the annotations it was logged with. */
export interface ErrorLogged {
  readonly message: string
  readonly annotations: Readonly<Record<string, unknown>>
}

/**
 * A logger of the errors logged, as a logger and as a Layer, with their
 * messages, and each with its annotations.
 */
export const errorsLogged = () => {
  const logged: Array<ErrorLogged> = []
  const logger = Logger.make(({ fiber, logLevel, message }) => {
    if (logLevel !== "Error") return
    logged.push({
      message: String(Array.isArray(message) ? message[0] : message),
      annotations: fiber.getRef(References.CurrentLogAnnotations)
    })
  })
  return {
    logger,
    layer: Logger.layer([logger]),
    messages: Effect.sync(() => logged.map((error) => error.message)),
    logged: Effect.sync(() => [...logged])
  }
}

/**
 * `storage` with a count of the statements a module runs on it, so that a
 * test can tell a module's work in the background has stopped: its client
 * counts each statement as it is asked for, refused or not.
 */
export const countingStatements = (storage: Storage.Storage["Service"]) => {
  let statements = 0
  const sql = new Proxy(storage.sql, {
    apply: (target, self, args: Parameters<typeof storage.sql>) => {
      statements++
      return Reflect.apply(target, self, args)
    }
  })
  return { storage: Storage.Storage.of({ ...storage, sql }), statements: Effect.sync(() => statements) }
}

/**
 * Migrates the database in `directory` as a newer Engine does, and runs a
 * statement of this Engine's on `storage`, which Storage refuses for the
 * newer version, so that it has found it (`Storage.Newer`).
 */
export const findNewer = (directory: string, storage: Storage.Storage["Service"]) =>
  Effect.gen(function*() {
    yield* migrateAsNewer(directory)
    yield* Effect.flip(storage.sql`SELECT 1`)
    yield* storage.newer.found
  })

/** Waits `ms` on the machine's clock, whatever clock the test runs on. */
const waitReally = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

/**
 * The count of `statements` once it has stopped changing: read 50 ms apart
 * on the machine's clock until two reads agree, so that work the test clock
 * woke, which reads the file system as well as the database, has run. For
 * work that is to run no statement, as once a newer Engine is found: work
 * that is to run some may not have begun by the second read
 * (`settledCountAbove`).
 */
export const settledCount = (statements: Effect.Effect<number>) =>
  Effect.gen(function*() {
    let last = yield* statements
    for (let reads = 0; reads < 200; reads++) {
      yield* waitReally(50)
      const now = yield* statements
      if (now === last) return now
      last = now
    }
    return last
  })

/**
 * How long `settledCountAbove` waits for work to begin: on a hosted Windows
 * runner, a Cache's removal had not begun within the 50 ms of `settledCount`'s
 * first two reads, and that runner once held a test for 54 s, so there it
 * waits up to a minute.
 */
const beginLimit = process.platform === "win32" ? 60_000 : 10_000

/**
 * The count of `statements` once work the test clock woke has run: once the
 * count has passed `before`, its count before that work, and then stopped
 * changing (`settledCount`). Fails the test once `beginLimit` has passed on
 * the machine's clock with the count still at `before` or below.
 */
export const settledCountAbove = (statements: Effect.Effect<number>, before: number, within = beginLimit) =>
  Effect.gen(function*() {
    const deadline = Date.now() + within
    while ((yield* statements) <= before) {
      if (Date.now() >= deadline) {
        return assert.fail(`no statement past the first ${before} ran within ${within / 1_000} s`)
      }
      yield* waitReally(5)
    }
    return yield* settledCount(statements)
  })
