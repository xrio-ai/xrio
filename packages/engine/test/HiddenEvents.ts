// SPDX-License-Identifier: AGPL-3.0-only
import type * as Storage from "../src/Storage.ts"

// The events' table's columns, as the view below gives each.
const columns = ["job_id", "sequence", "type", "position", "added", "dropped", "label"]

// A JSON text that does not parse, for each row's value of `column`, so that
// SQLite fails as it reads it.
const unreadable = (column: string) => `json('not JSON ' || coalesce(e.${column}, ''))`

/**
 * Hides the events' table from every statement on `storage`'s connection
 * that names it as the queue's statements do, without its schema, from
 * `hide` until `restore`: such a statement that reads any row of the table
 * then fails, whichever of its columns it reads, none included, and in
 * whatever order SQLite tests its conditions. It is a view named as the
 * table, in the connection's own schema, which SQLite searches before the
 * database's when a statement names no schema; each of its columns, and its
 * own condition, which SQLite tests on each row it reads, is a JSON text
 * that does not parse. A statement that names the table with its schema, as
 * `main.job_events`, reads the table itself.
 */
export const hidingEvents = (storage: Storage.Storage["Service"]) => ({
  hide: storage.sql.unsafe(`CREATE TEMP VIEW job_events AS
    SELECT ${columns.map((column) => `${unreadable(column)} AS ${column}`).join(", ")}
    FROM main.job_events e WHERE ${unreadable("sequence")} IS NOT NULL`),
  restore: storage.sql`DROP VIEW temp.job_events`
})
