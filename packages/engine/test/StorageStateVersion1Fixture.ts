// SPDX-License-Identifier: AGPL-3.0-only
import { StorageOwnership } from "@xrio/driver"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import { Effect, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { chmodSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const Row = Schema.Union([
  Schema.Struct({
    runId: NodeBrowserOwner.OwnedRun.fields.runId,
    phase: Schema.Literals(["Reserved", "LaunchRequested"]),
    browserStatus: Schema.Null
  }),
  Schema.Struct({
    runId: NodeBrowserOwner.OwnedRun.fields.runId,
    phase: Schema.Literal("RemovalRecorded"),
    browserStatus: StorageOwnership.TerminalStatus
  })
])
class Version1FixtureUnavailable
  extends Schema.TaggedError<Version1FixtureUnavailable>()("Version1FixtureUnavailable", { reason: Schema.String })
{}

/** Create the historical, exact SQLite boundary format without substituting a State implementation. */
export const create = Effect.fn("StorageStateVersion1Fixture.create")(
  function*(directory: string, input: ReadonlyArray<typeof Row.Type>) {
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Row), { onExcessProperty: "error" })(input)
    return yield* Effect.try({
      try: () => {
        const rootId = randomBytes(16).toString("hex")
        const root = { rootId, rootPath: `${directory}/browser-storage-${rootId}` }
        const path = `${directory}/storage-state.sqlite`
        const database = new DatabaseSync(path)
        try {
          database.exec(
            "PRAGMA synchronous = EXTRA; BEGIN EXCLUSIVE; CREATE TABLE root (rootId TEXT NOT NULL, rootPath TEXT NOT NULL) STRICT; CREATE TABLE runs (runId TEXT PRIMARY KEY NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('Reserved', 'LaunchRequested', 'RemovalRecorded')), browserStatus INTEGER, CHECK ((phase = 'RemovalRecorded' AND browserStatus IS NOT NULL) OR (phase != 'RemovalRecorded' AND browserStatus IS NULL))) STRICT; PRAGMA application_id = 1481787727; PRAGMA user_version = 1;"
          )
          database.prepare("INSERT INTO root (rootId, rootPath) VALUES (?, ?)").run(root.rootId, root.rootPath)
          for (const row of rows) {
            database.prepare("INSERT INTO runs (runId, phase, browserStatus) VALUES (?, ?, ?)").run(
              row.runId,
              row.phase,
              row.browserStatus
            )
          }
          database.exec("COMMIT")
        } finally {
          database.close()
        }
        chmodSync(path, 0o600)
        return {
          root,
          records: rows.map((row) =>
            row.phase === "RemovalRecorded"
              ? { ...root, runId: row.runId, phase: row.phase, browserStatus: row.browserStatus }
              : { ...root, runId: row.runId, phase: row.phase }
          )
        }
      },
      catch: () => new Version1FixtureUnavailable({ reason: "The legacy SQLite fixture could not be created" })
    })
  }
)
