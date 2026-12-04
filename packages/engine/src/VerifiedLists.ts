// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release lists a state directory has verified, each as it was served:
 * for each list, by the request that reads it, the newest list each key
 * signed, of the keys an Engine verified it by, and the list read last,
 * whatever key verified it. An Engine, or `xrio browser update`, goes by the
 * newest of those its own release's keys verify, checked again with those
 * keys, and reads its downloads by its own rules. So Engines of releases
 * that trust other keys, or judge a download otherwise, can share one state
 * directory, and none of them goes by a list, or a judgment of a download,
 * that its own release would not make. A list another release read, signed
 * by a key this one trusts too, is this one's while it is the list read
 * last; once this release has looked at it (`seen`), it is kept for its own
 * keys too, and stays this one's. Which list is newest is judged by the time
 * each signed list says it was issued, never by anything kept beside it. A
 * list issued before the newest one this release reads is refused
 * (`issuedBefore`), so that a list served again after a later one was read
 * cannot hide a newer build.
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

/** A row kept, its list read again with this release's keys, and when it was kept, in the order of all the rows. */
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

/** Whether `a` is newer than `b`: issued later, as its signed list says, or at once and kept later. */
const newerThan = (a: Opened, b: Opened) =>
  a.verified.list.issuedAt > b.verified.list.issuedAt
  || (a.verified.list.issuedAt === b.verified.list.issuedAt && a.kept > b.kept)

/** The newest of `rows`, by when its signed list says it was issued, and of two issued at once the one kept later. */
const newestOf = (rows: ReadonlyArray<Opened>): Opened | undefined =>
  rows.reduce<Opened | undefined>(
    (newest, row) => newest === undefined || newerThan(row, newest) ? row : newest,
    undefined
  )

/**
 * The keys of `verified.signedBy` whose own row, among `rows`, does not
 * hold it: none, one this release does not read, or another list. Each
 * caller gives it the newest list this release reads, or a list issued at
 * its time or later, so no row it replaces holds a later list.
 */
const keysFor = (verified: ReleaseList.Verified, rows: ReadonlyArray<Opened>) =>
  verified.signedBy.filter((key) => !rows.some((row) => row.key === key && row.verified.served === verified.served))

/** Keeps `verified`, read from `list`, as the list of each of `keys`, numbered after every row kept before. */
const write = Effect.fnUntraced(function*(
  list: ReleaseList.ReleaseListUrl,
  verified: ReleaseList.Verified,
  keys: ReadonlyArray<string>
) {
  const [first, ...rest] = keys
  if (first === undefined) return
  const { sql } = yield* Storage
  // After every row kept before, so that of two issued at once the later kept is the newer.
  const [{ last }] = yield* sql`SELECT coalesce(max(kept), 0) AS last FROM release_lists`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ last: Schema.Int })])))
  )
  const row = (key: string) => ({ list: keyOf(list), key, served: verified.served, kept: last + 1 })
  yield* sql`INSERT INTO release_lists ${sql.insert([row(first), ...rest.map(row)])}
    ON CONFLICT (list, key) DO UPDATE SET served = excluded.served, kept = excluded.kept`
})

/**
 * The newest list kept for `list` that this release reads: of the lists
 * kept for the keys it trusts (`ReleaseKeys.Trusted`), and the list read
 * last, each read with those keys now (`ReleaseList.opened`), those it does
 * not read passed over; the newest by when each signed list says it was
 * issued, and of two issued at once, the one kept later. None where there is
 * none.
 */
export const newest = Effect.fn("VerifiedLists.newest")(function*(list: ReleaseList.ReleaseListUrl) {
  const keys = yield* ReleaseKeys.Trusted
  if (keys.length === 0) return Option.none<ReleaseList.Verified>()
  return Option.fromNullishOr(newestOf(yield* openedRows(list, keys))?.verified)
})

/**
 * The newest list kept for `list` that this release reads (`newest`), kept
 * too as the list of each key of this release's that verifies it, where
 * that key's row does not hold it already: so that
 * a list another release read, which this one has looked at, stays the
 * newest this one reads, and the earliest it takes, once a later read
 * replaces the list read last. A look that finds it kept writes nothing; a
 * write the database refuses, as while another Engine holds its lock, is
 * passed over, and made at a later look.
 */
export const seen = Effect.fn("VerifiedLists.seen")(function*(list: ReleaseList.ReleaseListUrl) {
  const keys = yield* ReleaseKeys.Trusted
  if (keys.length === 0) return Option.none<ReleaseList.Verified>()
  const rows = yield* openedRows(list, keys)
  const found = newestOf(rows)
  if (found === undefined) return Option.none<ReleaseList.Verified>()
  const unkept = keysFor(found.verified, rows)
  if (unkept.length > 0) yield* Effect.ignore(write(list, found.verified, unkept))
  return Option.some(found.verified)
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
 * Keeps `read`, read from `list`, as the list of each key of this
 * release's that verified it (`ReleaseList.Verified.signedBy`), and as the
 * list read last; or, where it was
 * issued before the newest this release reads (`newest`, `issuedBefore`),
 * keeps nothing of it, keeps that newest one for this release's keys, as
 * `seen` does, and gives why. The look and the writes are one transaction,
 * which holds the database's write lock from its start, so that no list
 * another Engine keeps meanwhile is passed over: whatever reads `list` at
 * once, what each takes is never older than what the others kept first.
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
      yield* write(list, found.verified, keysFor(found.verified, rows))
      return earlier
    }
    yield* write(list, read, [lastRead, ...keysFor(read, rows)])
    return undefined
  }))
})

/**
 * Reads the list at `list` (`ReleaseList.read`) and keeps it (`keepNewer`),
 * refusing it where it was issued before the newest this release reads, as
 * `xrio browser update` goes by it.
 */
export const readNewer = Effect.fn("VerifiedLists.readNewer")(function*(list: ReleaseList.ReleaseListUrl) {
  const read = yield* ReleaseList.read(list)
  const earlier = yield* keepNewer(list, read)
  if (earlier !== undefined) return yield* new ReleaseList.ReleaseUnavailable({ reason: earlier })
  return read
})
