// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Logger, Option } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as Storage from "../src/Storage.ts"

/**
 * The schema of an Engine of a newer release: this one's steps, and one
 * more, which adds a column to the jobs, as a later step might.
 */
export const newerSteps: ReadonlyArray<Storage.Migration> = [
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
      error !== undefined && typeof error === "object" && "reason" in error ? String(error.reason) : "",
      refusal.message,
      `${what}'s error does not say why`
    )
  }
}

/** A logger of the errors logged, as a Layer, with their messages. */
export const errorsLogged = () => {
  const messages: Array<string> = []
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Error") messages.push(String(Array.isArray(message) ? message[0] : message))
  })
  return { layer: Logger.layer([logger]), messages: Effect.sync(() => [...messages]) }
}
