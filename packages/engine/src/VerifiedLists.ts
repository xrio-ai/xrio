// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release lists a state directory has verified, each as it was served:
 * for each list, by the request that reads it, the newest list each key
 * signed, of the keys an Engine verified it by, and the list read last,
 * whatever key verified it. An Engine, `xrio browser update` or
 * `xrio browser install` goes by the newest of those its own release's keys
 * verify, checked again with those keys, and reads its downloads by its own
 * rules. So Engines of releases
 * that trust other keys, or judge a download otherwise, can share one state
 * directory, and none of them goes by a list, or a judgment of a download,
 * that its own release would not make. A list another release read, signed
 * by a key this one trusts too, is this one's while it is the list read
 * last; once this release has looked at it (`newestKept`), it is kept for
 * its own keys too, and stays this one's. Which list is newest is judged by
 * the time each signed list says it was issued, never by anything kept
 * beside it. A list issued before the newest one this release reads is
 * refused (`issuedBefore`), so that a list served again after a later one
 * was read cannot hide a newer build.
 *
 * Four rules keep that so, whatever Engines and commands use the state
 * directory at once:
 * - Every path that writes a key's list reads which list is the newest that
 *   key verified, and writes it, in one transaction, which holds the
 *   database's write lock from its start (`keepNewer`, `newestKept`): so no
 *   list another Engine keeps meanwhile is written over by an earlier one.
 * - A look that writes nothing takes no lock (`newest`, and `newestKept`
 *   where the rows hold the newest list already).
 * - A refusal is returned whatever a write beside it does (`keepNewer`).
 * - Every row of a key that verified the list kept takes the number of its
 *   read, the newest, so that of two lists issued at once, the one read later
 *   stays the newer whichever rows another read replaces after it; a list
 *   kept for another key keeps the number of the read it was kept from.
 */
import { Effect, Option, Result, Schema } from "effect"
import * as ReleaseKeys from "./ReleaseKeys.ts"
import * as ReleaseList from "./ReleaseList.ts"
import { Storage } from "./Storage.ts"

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
 * The `key` of the row that holds the list read last, whatever key verified
 * it: no key's identifier (`ReleaseKeys.KeyId`) is written so. Its list may
 * carry signatures no release can verify beside one that some release did,
 * so it never stands in for a key's own row, which only a list an Engine
 * verified by that key replaces.
 */
const lastRead = "*"

const Rows = Schema.Array(Schema.Struct({ key: Schema.String, served: Schema.String, kept: Schema.Int }))

const Last = Schema.Tuple([Schema.Struct({ last: Schema.Int })])

/** A row kept, its list read again with this release's keys, and the number of the read it came from. */
interface Opened {
  readonly key: string
  readonly verified: ReleaseList.Verified
  readonly kept: number
}

/**
 * The rows kept for `list` that a release trusting `keys` reads: those of
 * its keys, and the list read last, each read with those keys
 * (`ReleaseList.opened`); one it does not read is left out.
 */
const openedRows = Effect.fnUntraced(function*(
  list: ReleaseList.ReleaseListUrl,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey>
) {
  const { sql } = yield* Storage
  // At most one row for each key this release trusts, and one more.
  const rows = yield* sql`SELECT key, served, kept FROM release_lists
    WHERE list = ${keyOf(list)} AND ${sql.in("key", [lastRead, ...keys.map(({ id }) => id)])}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Rows))
  )
  return rows.flatMap(({ key, kept, served }): Array<Opened> => {
    const opened = ReleaseList.opened(Buffer.from(served, "utf8"), keys)
    return Result.isSuccess(opened) ? [{ key, verified: opened.success, kept }] : []
  })
})

/** Whether `a` is newer than `b`: issued later, as its signed list says, or at once and read later. */
const newerThan = (a: Opened, b: Opened) =>
  a.verified.list.issuedAt > b.verified.list.issuedAt
  || (a.verified.list.issuedAt === b.verified.list.issuedAt && a.kept > b.kept)

/** The newest of `rows`, by when its signed list says it was issued, and of two issued at once the one read later. */
const newestOf = (rows: ReadonlyArray<Opened>): Opened | undefined =>
  rows.reduce<Opened | undefined>(
    (newest, row) => newest === undefined || newerThan(row, newest) ? row : newest,
    undefined
  )

/**
 * The keys of `verified.signedBy` whose own row, among `rows`, does not
 * hold it: none, one this release does not read, or another list.
 */
const keysFor = (verified: ReleaseList.Verified, rows: ReadonlyArray<Opened>) =>
  verified.signedBy.filter((key) => !rows.some((row) => row.key === key && row.verified.served === verified.served))

/**
 * Keeps `verified`, read from `list`, as the list of each of `keys`, with
 * `kept`, the number of the read it came from. Only in a transaction that
 * read the rows it replaces first, and found none of them later than
 * `verified`.
 */
const write = Effect.fnUntraced(function*(
  list: ReleaseList.ReleaseListUrl,
  verified: ReleaseList.Verified,
  keys: ReadonlyArray<string>,
  kept: number
) {
  const [first, ...rest] = keys
  if (first === undefined) return
  const { sql } = yield* Storage
  const row = (key: string) => ({ list: keyOf(list), key, served: verified.served, kept })
  yield* sql`INSERT INTO release_lists ${sql.insert([row(first), ...rest.map(row)])}
    ON CONFLICT (list, key) DO UPDATE SET served = excluded.served, kept = excluded.kept`
})

/** The number of a read after every read kept before: in the transaction that keeps it, so that no two share one. */
const nextRead = Effect.gen(function*() {
  const { sql } = yield* Storage
  const [{ last }] = yield* sql`SELECT coalesce(max(kept), 0) AS last FROM release_lists`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Last))
  )
  return last + 1
})

/**
 * Keeps `found`, the newest of `rows`, as the list of each key of this
 * release's that verified it, where that key's row does not hold it, with
 * the number of the read it came from: so that it stays the newest this
 * release reads once a later read replaces the list read last.
 */
const keepFor = (list: ReleaseList.ReleaseListUrl, found: Opened, rows: ReadonlyArray<Opened>) =>
  write(list, found.verified, keysFor(found.verified, rows), found.kept)

/**
 * The newest list kept for `list` that this release reads: of the lists
 * kept for the keys it trusts (`ReleaseKeys.Trusted`), and the list read
 * last, each read with those keys now (`ReleaseList.opened`), those it does
 * not read passed over; the newest by when each signed list says it was
 * issued, and of two issued at once, the one read later. None where there is
 * none. A look alone: it writes nothing and takes no lock, as the tests read
 * the rows; the Engine looks through `newestKept`, which keeps what it finds.
 */
export const newest = Effect.fn("VerifiedLists.newest")(function*(list: ReleaseList.ReleaseListUrl) {
  const keys = yield* ReleaseKeys.Trusted
  if (keys.length === 0) return Option.none<ReleaseList.Verified>()
  return Option.fromNullishOr(newestOf(yield* openedRows(list, keys))?.verified)
})

/**
 * The newest list kept for `list` that this release reads (`newest`), kept
 * too as the list of each key of this release's that verifies it (`keepFor`):
 * so that a list another release read, which this one has looked at, stays
 * the newest this one reads, and the earliest it takes, once a later read
 * replaces the list read last. A look that finds it kept for those keys
 * writes nothing, and takes no lock. Otherwise the rows are read again, and
 * the newest kept for its keys, in one transaction, which waits for another
 * Engine's lock as any write does (`Storage.lockWait`), since another may
 * have kept a later list since the look. A write the database refuses is
 * passed over, the look's list given, and made at a later look.
 */
export const newestKept = Effect.fn("VerifiedLists.newestKept")(function*(list: ReleaseList.ReleaseListUrl) {
  const { sql } = yield* Storage
  const keys = yield* ReleaseKeys.Trusted
  if (keys.length === 0) return Option.none<ReleaseList.Verified>()
  const looked = yield* openedRows(list, keys)
  const found = newestOf(looked)
  if (found === undefined || keysFor(found.verified, looked).length === 0) {
    return Option.fromNullishOr(found?.verified)
  }
  const kept = yield* sql.withTransaction(Effect.gen(function*() {
    const rows = yield* openedRows(list, keys)
    const newer = newestOf(rows)
    if (newer !== undefined) yield* keepFor(list, newer, rows)
    return newer
  })).pipe(Effect.orElseSucceed(() => found))
  return Option.fromNullishOr(kept?.verified)
})

/** `issuedAt` as a date and time in UTC. */
const timeOf = (issuedAt: number) => new Date(issuedAt).toISOString()

/**
 * Why `read`, a list just read, is not to be used in place of `kept`, the
 * newest kept (`newest`), or none: it was issued before it. A list issued at
 * the same time is taken, as the same list read again.
 */
export const issuedBefore = (
  read: ReleaseList.Verified,
  kept: Option.Option<ReleaseList.Verified>
): string | undefined =>
  Option.isSome(kept) && read.list.issuedAt < kept.value.list.issuedAt
    ? `it was issued at ${timeOf(read.list.issuedAt)}, before the list issued at `
      + `${timeOf(kept.value.list.issuedAt)} that was read here earlier`
    : undefined

/**
 * Keeps `read`, read from `list`, as the list read last and as the list of
 * each key of this release's that verified it
 * (`ReleaseList.Verified.signedBy`), every row with the number of this read,
 * the rows that hold it already among them. Where it was issued before the
 * newest this release reads (`newest`, `issuedBefore`), it keeps nothing of
 * it, keeps that newest one for this release's keys (`keepFor`), and gives
 * why; that write is passed over where it fails, so that the refusal stands
 * whatever it does. The look and the writes are one transaction, which holds
 * the database's write lock from its start, so that no list another Engine
 * keeps meanwhile is passed over: whatever reads `list` at once, what each
 * takes is never older than what the others kept first.
 */
export const keepNewer = Effect.fn("VerifiedLists.keepNewer")(function*(
  list: ReleaseList.ReleaseListUrl,
  read: ReleaseList.Verified
) {
  const { sql } = yield* Storage
  const keys = yield* ReleaseKeys.Trusted
  return yield* sql.withTransaction(Effect.gen(function*() {
    const rows = yield* openedRows(list, keys)
    const found = newestOf(rows)
    const earlier = issuedBefore(read, Option.fromNullishOr(found?.verified))
    if (earlier !== undefined && found !== undefined) {
      yield* Effect.ignore(keepFor(list, found, rows))
      return earlier
    }
    yield* write(list, read, [lastRead, ...read.signedBy], yield* nextRead)
    return undefined
  }))
})

/**
 * Reads the list at `list` (`ReleaseList.read`) and keeps it (`keepNewer`),
 * refusing it where it was issued before the newest this release reads, as
 * `xrio browser update` and `xrio browser install` go by it.
 */
export const readNewer = Effect.fn("VerifiedLists.readNewer")(function*(list: ReleaseList.ReleaseListUrl) {
  const read = yield* ReleaseList.read(list)
  const earlier = yield* keepNewer(list, read)
  if (earlier !== undefined) return yield* new ReleaseList.ReleaseUnavailable({ reason: earlier })
  return read
})
