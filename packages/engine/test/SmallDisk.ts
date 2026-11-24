// SPDX-License-Identifier: AGPL-3.0-only
// A small disk for tests of what the Engine does as its disk fills: the
// database's own cap stands in for it, or a room the test sets. SQLite refuses
// a write past `max_page_count` as it refuses one on a full disk, with
// SQLITE_FULL.
import { Effect, Ref, Schema } from "effect"
import * as Storage from "../src/Storage.ts"

const CapRows = Schema.Tuple([Schema.Struct({ pages: Schema.Int, free: Schema.Int, size: Schema.Int })])

const failed = (error: { readonly message: string }) =>
  new Storage.StorageUnavailable({ path: ":memory:", reason: error.message })

/**
 * Caps the database so that the room under its cap, its free pages counted,
 * is `bytes`, to the page below.
 */
export const capRoomAt = (storage: Storage.Storage["Service"], bytes: number) =>
  Effect.gen(function*() {
    const [{ pages, free, size }] = yield* storage.sql`SELECT c.page_count AS pages, f.freelist_count AS free,
        s.page_size AS size
      FROM pragma_page_count() c, pragma_freelist_count() f, pragma_page_size() s`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CapRows)),
      Effect.orDie
    )
    const more = Math.max(0, Math.floor((bytes - free * size) / size))
    // A pragma takes no parameters; the number is the test's own.
    yield* storage.sql.unsafe(`PRAGMA max_page_count = ${pages + more}`)
  })

// The job items running in `storage`'s database, counted as the Engine's
// room reader counts them.
const runningIn = (storage: Storage.Storage["Service"]) =>
  Storage.runningItems(storage.sql).pipe(Effect.mapError(failed))

const RoomRows = Schema.Tuple([Schema.Struct({ remaining: Schema.Int, free: Schema.Int })])

/**
 * The room left under the database's cap, as the floor reads it: the pages
 * it may still add stand for the file system's free space, and its free
 * pages for the database's.
 */
export const roomUnderCap = (storage: Storage.Storage["Service"]): Storage.Floor["room"] =>
  storage.sql`SELECT (m.max_page_count - c.page_count) * s.page_size AS remaining,
      f.freelist_count * s.page_size AS free
    FROM pragma_max_page_count() m, pragma_page_count() c, pragma_freelist_count() f, pragma_page_size() s`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(RoomRows)),
    Effect.mapError(failed),
    Effect.flatMap(([{ remaining, free }]) =>
      Effect.map(runningIn(storage), (running) => ({ fileSystem: remaining, database: free, running }))
    )
  )

/** The room a test sets: free space, or none that can be read. */
export type SetRoom =
  | {
    readonly fileSystem: number
    readonly database: number
    readonly blockBytes?: number
    readonly checkpointBytes?: number
  }
  | "unreadable"

/**
 * A room the test sets with the `Ref` it gives, with the job items running
 * in `storage`'s database as the Engine counts them: for a test of what the
 * floor decides, which no write of the test's changes. `reads` counts how
 * many times the room was read, each one a decision of the floor's.
 */
export const setRoom = (storage: Storage.Storage["Service"], initial: SetRoom) =>
  Effect.gen(function*() {
    const set = yield* Ref.make<SetRoom>(initial)
    const reads = yield* Ref.make(0)
    const room: Storage.Floor["room"] = Ref.update(reads, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(set)),
      Effect.flatMap((value) =>
        value === "unreadable"
          ? Effect.fail(new Storage.StorageUnavailable({ path: ":memory:", reason: "the test's room cannot be read" }))
          : Effect.map(runningIn(storage), (running) => ({ ...value, running }))
      )
    )
    return { set, room, reads: Ref.get(reads) }
  })

/**
 * A floor of `bytes` with the room `room` reads, made as the Engine makes
 * its own (`Storage.makeFloor`), for items each of which may write
 * `itemBytes` or their kind's most, and whose inputs each take `inputBytes`
 * or their kind's most.
 */
export const floorFor = (bytes: number, room: Storage.Floor["room"], itemBytes = 0, inputBytes = 0) =>
  Storage.makeFloor(bytes, room, itemBytes, inputBytes)
