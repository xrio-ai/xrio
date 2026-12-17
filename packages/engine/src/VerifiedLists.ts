// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release lists a state directory has verified, each as it was served,
 * for each list, by the request that reads it (`keyOf`): for each key, the
 * greatest list an Engine verified by that key; and an inbox, the list read
 * last, whatever key verified it. A list is greater than another when it was
 * issued later, as each signed list says, or, issued at once, when the
 * SHA-256 of its signed text is greater (`greater`): never by anything kept
 * beside it. An Engine, `xrio browser update` or `xrio browser install` goes
 * by the greatest of the lists of its own release's keys, each checked again
 * with those keys, and reads its downloads by its own rules. So Engines of
 * releases that trust other keys, or judge a download otherwise, can share
 * one state directory, and none of them goes by a list, or a judgment of a
 * download, that its own release would not make. A list earlier than the
 * one a release goes by, issued before it or at once with a lesser signed
 * text, is refused (`refusalOf`), so that a list served again after a later
 * one was read cannot hide a newer build.
 *
 * The rule: nothing a release goes by can become earlier, whatever the order
 * of events. A key's list is only ever raised, to the greater of the list
 * there and the list offered, in a short transaction that checks the list
 * there first (`raise`), so writes in any order, interleaved or lost, never
 * lower it: a lost write loses only a raise. The inbox is never compared as
 * it is written, and no release goes by it: a release whose keys verify its
 * list takes it by raising its own keys' lists to it as it looks
 * (`newestKept`), and goes by it only once that raise is kept, so the inbox
 * can raise what a release goes by and never lower it. A release whose keys
 * share none with the reader's still goes by the day's read so. And a
 * refusal holds once made, since what it was compared with only grows: a
 * read is compared before it is kept and again after, with or without the
 * lock (`keepNewer`).
 */
import { Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as SqlClient from "effect/sql/SqlClient"
import { createHash } from "node:crypto"
import { join } from "node:path"
import * as ReleaseKeys from "./ReleaseKeys.ts"
import * as ReleaseList from "./ReleaseList.ts"
import { databaseFile, findOwnFolder, Storage } from "./Storage.ts"

/**
 * `list` as its request asks for it, which names its rows: its origin, its
 * path and its query, as Node sends them, without a fragment, which no
 * request sends, nor a lone `?`, which Node drops; so that two ways of
 * writing one request name one list.
 */
export const keyOf = (list: ReleaseList.ReleaseListUrl): string => {
  const url = new URL(list)
  return `${url.origin}${url.pathname}${url.search}`
}

/**
 * The `key` of the inbox's row, the list read last, whatever key verified
 * it: no key's identifier (`ReleaseKeys.KeyId`) is written so. Its list may
 * carry signatures no release can verify beside one that some release did,
 * so it never stands in for a key's own row, which only a list an Engine
 * verified by that key raises.
 */
const inbox = "*"

const Rows = Schema.Array(Schema.Struct({ key: Schema.String, served: Schema.String }))

/** A row kept, its list read again with this release's keys. */
interface Opened {
  readonly key: string
  readonly verified: ReleaseList.Verified
}

/**
 * The rows kept for `list` of `names`, keys' identifiers or the inbox's, as
 * a release trusting `keys` reads them: each list read again with those keys
 * (`ReleaseList.opened`). A key's row whose list that key does not verify,
 * and a row this release does not read at all, are left out, as none.
 */
const openedRows = Effect.fnUntraced(function*(
  list: ReleaseList.ReleaseListUrl,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey>,
  names: ReadonlyArray<string>
) {
  const { sql } = yield* Storage
  return yield* openedRowsIn(sql, list, keys, names)
})

/** The rows `openedRows` gives, read through `sql`, the state directory's database however it was opened. */
const openedRowsIn = Effect.fn("VerifiedLists.openedRowsIn")(function*(
  sql: SqlClient.SqlClient,
  list: ReleaseList.ReleaseListUrl,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey>,
  names: ReadonlyArray<string>
) {
  const [first, ...rest] = names
  if (first === undefined) return []
  const rows = yield* sql`SELECT key, served FROM release_lists
    WHERE list = ${keyOf(list)} AND ${sql.in("key", [first, ...rest])}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Rows))
  )
  return rows.flatMap(({ key, served }): Array<Opened> => {
    const opened = ReleaseList.opened(Buffer.from(served, "utf8"), keys)
    return Result.isSuccess(opened) && (key === inbox || opened.success.signedBy.includes(key))
      ? [{ key, verified: opened.success }]
      : []
  })
})

/** The SHA-256 of `verified`'s signed text, which orders two lists issued at once. */
const digestOf = (verified: ReleaseList.Verified) => createHash("sha256").update(verified.text, "utf8").digest("hex")

/**
 * Whether `a` is greater than `b`: issued later, as each signed list says,
 * or, issued at once, with the greater SHA-256 of its signed text. Two lists
 * of one text are neither.
 */
export const greater = (a: ReleaseList.Verified, b: ReleaseList.Verified): boolean =>
  a.list.issuedAt > b.list.issuedAt || (a.list.issuedAt === b.list.issuedAt && digestOf(a) > digestOf(b))

/** The greatest of `lists`, or none where there is none. */
const greatestOf = (lists: ReadonlyArray<ReleaseList.Verified>): ReleaseList.Verified | undefined =>
  lists.reduce<ReleaseList.Verified | undefined>(
    (greatest, each) => greatest === undefined || greater(each, greatest) ? each : greatest,
    undefined
  )

/** The keys of `verified.signedBy` whose own row, among `rows`, holds a lesser list, or none. */
const lowerFor = (verified: ReleaseList.Verified, rows: ReadonlyArray<Opened>) =>
  verified.signedBy.filter((key) => {
    const row = rows.find((each) => each.key === key)
    return row === undefined || greater(verified, row.verified)
  })

/**
 * Raises the list of each key that verified `verified`
 * (`ReleaseList.Verified.signedBy`) to it, where that key's row holds a
 * lesser list or none; and, with `asRead`, makes it the inbox's list, where
 * no row of this release's keys holds a greater one, as then the read is
 * refused (`keepNewer`) and the inbox keeps the list another release may
 * need. One transaction, which holds the database's write lock from its
 * start, reads those rows again first, each checked with this release's
 * keys, `keys`, so that a row another Engine raised meanwhile is never
 * lowered, and a row whose list no longer verifies by its key counts as none.
 * So every write keeps the greater of what is there and what is offered, in
 * whatever order the writes come.
 */
const raise = Effect.fnUntraced(function*(
  list: ReleaseList.ReleaseListUrl,
  verified: ReleaseList.Verified,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey>,
  asRead: boolean
) {
  const { sql } = yield* Storage
  yield* sql.withTransaction(Effect.gen(function*() {
    const rows = yield* openedRows(list, keys, keys.map(({ id }) => id))
    const lower = lowerFor(verified, rows)
    const toInbox = asRead && !rows.some((row) => greater(row.verified, verified))
    const [first, ...rest] = toInbox ? [inbox, ...lower] : lower
    if (first === undefined) return
    const row = (key: string) => ({ list: keyOf(list), key, served: verified.served })
    yield* sql`INSERT INTO release_lists ${sql.insert([row(first), ...rest.map(row)])}
      ON CONFLICT (list, key) DO UPDATE SET served = excluded.served`
  }))
})

/**
 * The list a release that trusts `keys` goes by for `list`: the greatest of
 * the lists kept for its own keys, each checked again with those keys now;
 * none where there is none. The inbox is not among them.
 */
const greatestKept = (list: ReleaseList.ReleaseListUrl, keys: ReadonlyArray<ReleaseKeys.TrustedKey>) =>
  Effect.map(
    openedRows(list, keys, keys.map(({ id }) => id)),
    (rows) => greatestOf(rows.map(({ verified }) => verified))
  )

/**
 * The list this release goes by for `list`: the greatest of the lists kept
 * for the keys it trusts (`ReleaseKeys.Trusted`), each read with those keys
 * now (`ReleaseList.opened`); none where there is none. A look alone, which
 * writes nothing and takes no lock, and leaves the inbox's list aside, which
 * a look of the Engine's takes (`newestKept`).
 */
export const newest = Effect.fn("VerifiedLists.newest")(function*(list: ReleaseList.ReleaseListUrl) {
  return Option.fromNullishOr(yield* greatestKept(list, yield* ReleaseKeys.Trusted))
})

/**
 * The list this release goes by for `list` (`newest`), once it has taken
 * the inbox's list where its keys verify that: it raises the list of each
 * key of this release's that verified the inbox's list and holds a lesser one
 * (`raise`), whatever list this release's keys keep beside it. So a list
 * another release read, of a key this one trusts, stays that key's once this
 * release has looked at it, whatever replaces the inbox after. A look that
 * finds no such key holding less writes nothing, takes no lock, and gives
 * what it read. Otherwise the raise waits for another Engine's lock as any
 * write does (`Storage.lockWait`), and the lists kept for this release's keys
 * are read again, with no lock, whether or not it landed, since another
 * Engine may have raised them meanwhile: what the look gives is always what
 * is kept.
 */
export const newestKept = Effect.fn("VerifiedLists.newestKept")(function*(list: ReleaseList.ReleaseListUrl) {
  const keys = yield* ReleaseKeys.Trusted
  const rows = yield* openedRows(list, keys, [inbox, ...keys.map(({ id }) => id)])
  const own = rows.filter(({ key }) => key !== inbox)
  const offered = rows.find(({ key }) => key === inbox)?.verified
  if (offered === undefined || lowerFor(offered, own).length === 0) {
    return Option.fromNullishOr(greatestOf(own.map(({ verified }) => verified)))
  }
  yield* Effect.ignore(raise(list, offered, keys, false))
  return Option.fromNullishOr(yield* greatestKept(list, keys))
})

/**
 * How long a read-only look (`newestReadOnly`) waits for a write another
 * Engine holds: a second, since what it reads is only reported, and the
 * write it waits for is a short one.
 */
const readOnlyWait = Duration.seconds(1)

/**
 * The list a release trusting this release's keys would go by for `list`
 * (`newestKept`), read from the state directory `directory` with nothing
 * written: the greatest of the lists kept there for this release's keys and
 * the inbox's, each read again with those keys, as `newestKept` would take
 * the inbox's, without the raise that keeps it. The directory is found as
 * the system resolves it, where it is this user's own (`findOwnFolder`), and
 * its database opened read-only: no migration, no write lock, and no change
 * to the database's file or its permissions. Where no Engine has the
 * database open, SQLite makes its shared memory and its log beside it, the
 * log empty, as for any reader of a database in WAL mode; the next Engine
 * takes them as its own. So a command that only reports, as `xrio browser
 * version`, leaves the database as it found it, whichever release's Engine
 * made it. None where the folder or its database is
 * missing, or where the database cannot be read so, as one whose schema
 * keeps no lists.
 */
export const newestReadOnly = Effect.fn("VerifiedLists.newestReadOnly")(
  function*(directory: string, list: ReleaseList.ReleaseListUrl) {
    const folder = yield* findOwnFolder(directory)
    if (Option.isNone(folder)) return Option.none<ReleaseList.Verified>()
    const file = join(folder.value, databaseFile)
    const fileSystem = yield* FileSystem.FileSystem
    if (!(yield* fileSystem.exists(file))) return Option.none<ReleaseList.Verified>()
    // Loaded only here, as Storage loads it, so that a Node built without SQLite fails this look alone.
    const { make } = yield* Effect.tryPromise(() => import("@effect/sql-sqlite-node/SqliteClient"))
    const sql = yield* make({ filename: file, readonly: true, busyTimeout: readOnlyWait }).pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)
    )
    const keys = yield* ReleaseKeys.Trusted
    const rows = yield* openedRowsIn(sql, list, keys, [inbox, ...keys.map(({ id }) => id)])
    return Option.fromNullishOr(greatestOf(rows.map(({ verified }) => verified)))
  },
  Effect.scoped,
  Effect.orElseSucceed(() => Option.none<ReleaseList.Verified>())
)

/** `issuedAt` as a date and time in UTC. */
const timeOf = (issuedAt: number) => new Date(issuedAt).toISOString()

/**
 * Why `read`, a list just read, is not to be used in place of `kept`, the
 * list this release goes by, or none: `kept` is greater (`greater`), as one
 * issued later, or issued at once with the greater signed text. The same
 * list read again is taken.
 */
export const refusalOf = (
  read: ReleaseList.Verified,
  kept: Option.Option<ReleaseList.Verified>
): string | undefined =>
  Option.isNone(kept) || !greater(kept.value, read)
    ? undefined
    : read.list.issuedAt < kept.value.list.issuedAt
    ? `it was issued at ${timeOf(read.list.issuedAt)}, before the list issued at `
      + `${timeOf(kept.value.list.issuedAt)} that was read here earlier`
    : `it was issued at ${timeOf(read.list.issuedAt)}, as was another list read here earlier, which is the one kept`

/**
 * Keeps `read`, read from `list`, as the list of each key of this
 * release's that verified it (`raise`) and as the inbox's list; or gives
 * why it is refused (`refusalOf`). It is compared with the list this
 * release goes by before it is kept, once this release has taken the
 * inbox's list (`newestKept`), and again after, with no lock, so that a list
 * another Engine kept meanwhile refuses it too. A refusal holds whatever a
 * write beside it does: the lists it was compared with are only ever raised,
 * and the comparison after the write is made whether or not the write lands.
 * A read refused before the write is not kept at all. One refused only after
 * it may have been raised for those of its keys that held less, never over
 * a greater list, and is not put in the inbox where this release's keys hold
 * a greater list. A write that fails where nothing refuses the read fails
 * it, nothing of the read kept but what landed.
 */
export const keepNewer = Effect.fn("VerifiedLists.keepNewer")(function*(
  list: ReleaseList.ReleaseListUrl,
  read: ReleaseList.Verified
) {
  const keys = yield* ReleaseKeys.Trusted
  const before = refusalOf(read, yield* newestKept(list))
  if (before !== undefined) return before
  const kept = yield* Effect.exit(raise(list, read, keys, true))
  const after = refusalOf(read, Option.fromNullishOr(yield* greatestKept(list, keys)))
  if (after !== undefined) return after
  yield* kept
  return undefined
})

/**
 * Reads the list at `list` (`ReleaseList.read`) and keeps it (`keepNewer`),
 * refusing it where it is earlier than the list this release goes by, as
 * `xrio browser update` and `xrio browser install` go by it.
 */
export const readNewer = Effect.fn("VerifiedLists.readNewer")(function*(list: ReleaseList.ReleaseListUrl) {
  const read = yield* ReleaseList.read(list)
  const earlier = yield* keepNewer(list, read)
  if (earlier !== undefined) return yield* new ReleaseList.ReleaseUnavailable({ reason: earlier })
  return read
})
