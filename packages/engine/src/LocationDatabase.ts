// SPDX-License-Identifier: AGPL-3.0-only
import timezoneAt from "@photostructure/tz-lookup"
import { Context, Effect, FileSystem, Layer, Match, Option, Result, Schema } from "effect"
import { Reader, type Response } from "mmdb-lib"
import { gunzip } from "node:zlib"
import type { CountryCode } from "xrio-contract"
import { canonicalAddress } from "./Address.ts"
import { countryOf } from "./Country.ts"

/** Where an IP address is, as far as the location database knows. A part is undefined when the database does not say. */
export interface Location {
  /** The country. */
  readonly country: CountryCode | undefined
  /** The city, by its English name. */
  readonly city: string | undefined
  /**
   * The IANA timezone, such as `Europe/Berlin`: the one the database names,
   * otherwise the one at the city's coordinates.
   */
  readonly timezone: string | undefined
}

/** The location database could not be opened. */
export class LocationDatabaseUnavailable
  extends Schema.TaggedError<LocationDatabaseUnavailable>()("LocationDatabaseUnavailable", {
    path: Schema.String,
    reason: Schema.String
  })
{}

/**
 * An address could not be looked up: it is not an IP address, it is an IPv6
 * address and the database holds only IPv4, or the database's record of it is
 * malformed.
 */
export class LocationUnknown extends Schema.TaggedError<LocationUnknown>()("LocationUnknown", {
  address: Schema.String,
  reason: Schema.String
}) {}

/** Finds where an IP address is. */
export class LocationDatabase extends Context.Service<LocationDatabase, {
  /**
   * Where an IPv4 or IPv6 address is. An address the database does not
   * know, such as a private one, gives a Location without any part.
   */
  readonly lookup: (address: string) => Effect.Effect<Location, LocationUnknown>
}>()("xrio/engine/LocationDatabase") {}

const Latitude = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }))
const Longitude = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }))

// The parts of a record Xrio reads, as DB-IP's and MaxMind's databases write
// them. Other fields are ignored.
const DatabaseRecord = Schema.Struct({
  country: Schema.optionalKey(Schema.Struct({ iso_code: Schema.optionalKey(Schema.String) })),
  city: Schema.optionalKey(Schema.Struct({
    names: Schema.optionalKey(Schema.Struct({ en: Schema.optionalKey(Schema.String) }))
  })),
  location: Schema.optionalKey(Schema.Struct({
    latitude: Schema.optionalKey(Latitude),
    longitude: Schema.optionalKey(Longitude),
    time_zone: Schema.optionalKey(Schema.String)
  }))
})
type DatabaseRecord = typeof DatabaseRecord.Type

const nowhere: Location = { country: undefined, city: undefined, timezone: undefined }

/**
 * A timezone as Chrome takes it, or undefined. Chrome looks names up exactly
 * and refuses offsets: `europe/berlin`, `utc` and `+01:00` are invalid there,
 * though Node reads them. So the name is the one Node's ICU resolves it to,
 * and an offset is not a timezone.
 */
const canonicalTimezone = (name: string | undefined): string | undefined =>
  name === undefined ?
    undefined :
    Option.liftThrowable(() => new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone)().pipe(
      Option.filter((resolved) => !/^[+-]/.test(resolved)),
      Option.getOrUndefined
    )

const nonEmpty = (text: string | undefined) => text === "" ? undefined : text

const locationOf = (record: DatabaseRecord): Location => {
  const city = nonEmpty(record.city?.names?.en)
  const location = record.location
  // Coordinates count only with a city: a record without one may place an
  // address in the middle of its country, which is the wrong timezone in a
  // country that has several. DB-IP Lite City names a city in every record.
  const atCoordinates = () =>
    city === undefined || location?.latitude === undefined || location.longitude === undefined
      ? undefined
      // Throws only for coordinates out of range, which the record's schema refuses.
      : timezoneAt(location.latitude, location.longitude)
  return {
    country: countryOf(record.country?.iso_code),
    city,
    timezone: canonicalTimezone(location?.time_zone) ?? canonicalTimezone(atCoordinates())
  }
}

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

/**
 * The longest a location database may be, in bytes: DB-IP Lite City of
 * 2026-12 is 125,263,009, and a file past 1 GiB, over eight times as much, is
 * not one. `facts` refuses one longer, and `unpacked` stops at it.
 */
export const maxBytes = 1024 * 1024 * 1024

/** What a location database's metadata says of it (`facts`). */
export interface Facts {
  /** Its type, as `DBIP-City-Lite` or `GeoLite2-City`, or undefined where the metadata gives no text for it. */
  readonly databaseType: string | undefined
  /** The IP version of the addresses it holds: 6 for a database that holds IPv4 addresses too. */
  readonly ipVersion: 4 | 6
  /**
   * When it was built, in whole seconds since 1970 UTC, or undefined where
   * the metadata's value is no whole number of seconds. The reader converts
   * the value to a number: an empty string is 0, and a word such as `soon`
   * no number, so undefined.
   */
  readonly buildEpoch: number | undefined
}

/** Why bytes are no location database (`facts`, `unpacked`), each told in words by `whyNot`. */
export type NotADatabase =
  | { readonly _tag: "TooLong" }
  | { readonly _tag: "NotMaxMindDb"; readonly cause: string }
  | { readonly _tag: "NoIpVersion" }

/** Why bytes of `maxBytes` at most are no location database: whatever `facts` refuses them for but their length. */
type NotADatabaseOfItsLength = Exclude<NotADatabase, { readonly _tag: "TooLong" }>

/** `refusal` in words, as a reason that follows the database's name or path: the Engine's own. */
export const whyNot = (refusal: NotADatabase): string =>
  Match.valueTags(refusal, {
    TooLong: () => `longer than the ${maxBytes} bytes a location database may be`,
    NotMaxMindDb: ({ cause }) => `not a MaxMind DB file: ${cause}`,
    NoIpVersion: () => "its metadata gives no IP version, 4 or 6"
  })

/**
 * `bytes` read as a location database the Engine opens, with the IP version
 * its metadata gives, or why they are none: a MaxMind DB file whose metadata
 * gives an IP version of 4 or 6. The reader uses Buffer's methods; the bytes
 * are wrapped, not copied.
 */
const readerOf = (
  bytes: Uint8Array
): Result.Result<{ readonly reader: Reader<Response>; readonly ipVersion: 4 | 6 }, NotADatabaseOfItsLength> => {
  let reader: Reader<Response>
  try {
    reader = new Reader<Response>(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  } catch (cause) {
    return Result.fail({ _tag: "NotMaxMindDb", cause: messageOf(cause) })
  }
  const { ipVersion } = reader.metadata
  return ipVersion === 4 || ipVersion === 6
    ? Result.succeed({ reader, ipVersion })
    : Result.fail({ _tag: "NoIpVersion" })
}

const decodeText = Schema.decodeUnknownOption(Schema.String)

/** What `bytes` say of themselves (`facts`), whatever their length. */
const factsOf = (bytes: Uint8Array): Result.Result<Facts, NotADatabaseOfItsLength> =>
  Result.map(readerOf(bytes), ({ ipVersion, reader }) => {
    const { buildEpoch, databaseType } = reader.metadata
    // The reader gives the metadata's value read as a number, as a date: one that is no number is read as 0 or NaN.
    const seconds = buildEpoch.getTime() / 1000
    return {
      databaseType: Option.getOrUndefined(decodeText(databaseType)),
      ipVersion,
      buildEpoch: Number.isSafeInteger(seconds) ? seconds : undefined
    }
  })

/**
 * What the location database `bytes` hold says of itself (`Facts`), where
 * they are one the Engine opens (`open`) of `maxBytes` at most, or why they
 * are none (`NotADatabase`). Its records are not read. This is the one rule
 * for what a location database is: each caller then holds the facts to its
 * own bar, as `builtAt` does.
 */
export const facts = (bytes: Uint8Array): Result.Result<Facts, NotADatabase> =>
  bytes.byteLength > maxBytes ? Result.fail({ _tag: "TooLong" }) : factsOf(bytes)

/** A gzip file could not be unpacked into a location database (`unpacked`), and why. */
export class LocationDatabaseNotUnpacked
  extends Schema.TaggedError<LocationDatabaseNotUnpacked>()("LocationDatabaseNotUnpacked", {
    refusal: Schema.Union([
      Schema.TaggedStruct("NotGzip", { cause: Schema.String }),
      Schema.TaggedStruct("NotMaxMindDb", { cause: Schema.String }),
      Schema.TaggedStruct("NoIpVersion", {})
    ])
  })
{}

/**
 * The location database the gzip file `packed` holds, as DB-IP publishes
 * one: its bytes, unpacked, and what it says of itself (`facts`), or why it
 * is none. The one unpacking of such a file, for `xrio browser update`'s
 * fetch and for the release list's writer. It stops at `maxBytes`, as no
 * gzip file that can be unpacked, so the database it gives is never refused
 * for its length.
 */
export const unpacked = Effect.fn("LocationDatabase.unpacked")(function*(packed: Uint8Array) {
  const bytes = yield* Effect.tryPromise({
    try: () =>
      new Promise<Buffer>((resolve, reject) =>
        gunzip(packed, { maxOutputLength: maxBytes }, (error, out) => error ? reject(error) : resolve(out))
      ),
    catch: (cause) => new LocationDatabaseNotUnpacked({ refusal: { _tag: "NotGzip", cause: messageOf(cause) } })
  })
  const read = factsOf(bytes)
  if (Result.isFailure(read)) return yield* new LocationDatabaseNotUnpacked({ refusal: read.failure })
  return { bytes, facts: read.success }
})

/**
 * When a database was built, from what it says of itself (`facts`), held to
 * `xrio browser update`'s bar: a time after 1970, which it compares with its
 * release's database's; or why not.
 */
export const buildTimeOf = (said: Facts): Result.Result<number, string> =>
  said.buildEpoch !== undefined && said.buildEpoch > 0
    ? Result.succeed(said.buildEpoch)
    : Result.fail("its metadata gives no build time")

/**
 * When the location database `bytes` hold was built, in whole seconds since
 * 1970 UTC, as its metadata gives it (`build_epoch`), where the bytes are one
 * the Engine opens (`facts`) and the time passes `buildTimeOf`, or why not:
 * so that `xrio browser update` tells a database on disk older than its
 * release's by the rule the Engine opens one by.
 */
export const builtAt = (bytes: Uint8Array): Result.Result<number, string> =>
  Result.flatMap(Result.mapError(facts(bytes), whyNot), buildTimeOf)

/**
 * Opens the location database at `path`: a MaxMind DB file with city
 * records, such as DB-IP Lite City. The whole file is read into memory, about
 * 130 MB for DB-IP Lite City, so a lookup never touches the disk.
 */
export const open = Effect.fn("LocationDatabase.open")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const unavailable = (reason: string) => new LocationDatabaseUnavailable({ path, reason })
  const bytes = yield* fileSystem.readFile(path).pipe(Effect.mapError((error) => unavailable(error.message)))
  const read = readerOf(bytes)
  if (Result.isFailure(read)) return yield* unavailable(whyNot(read.failure))
  const { ipVersion, reader } = read.success

  const lookup = Effect.fn("LocationDatabase.lookup")(function*(address: string) {
    const unknown = (reason: string) => new LocationUnknown({ address, reason })
    // The reader does not check addresses: it reads `1.2.3` as some address.
    // Written one way, `::ffff:203.0.113.9` is found where `203.0.113.9` is.
    const canonical = canonicalAddress(address)
    if (canonical === undefined) return yield* unknown("not an IP address")
    // An IPv4-only database reads an IPv6 address as a wrong place, without an error.
    if (ipVersion === 4 && canonical.includes(":")) {
      return yield* unknown("an IPv6 address, which an IPv4-only database cannot place")
    }
    const found = yield* Effect.try({
      try: () => reader.get(canonical),
      catch: (cause) => unknown(`the database could not be read: ${messageOf(cause)}`)
    })
    if (found === null) return nowhere
    const record = yield* Schema.decodeUnknownEffect(DatabaseRecord)(found).pipe(
      Effect.mapError((error) => unknown(`the database's record is malformed: ${error.message}`))
    )
    return locationOf(record)
  })

  return LocationDatabase.of({ lookup })
})

/** The location database at `path` as a Layer, for the Engine to provide. */
export const layer = (path: string) => Layer.effect(LocationDatabase, open(path))
