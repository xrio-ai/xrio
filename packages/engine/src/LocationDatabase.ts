// SPDX-License-Identifier: AGPL-3.0-only
import timezoneAt from "@photostructure/tz-lookup"
import type { CountryCode } from "@xrio/contract"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { Reader, type Response } from "mmdb-lib"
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
 * Opens the location database at `path`: a MaxMind DB file with city
 * records, such as DB-IP Lite City. The whole file is read into memory, about
 * 130 MB for DB-IP Lite City, so a lookup never touches the disk.
 */
export const open = Effect.fn("LocationDatabase.open")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const unavailable = (reason: string) => new LocationDatabaseUnavailable({ path, reason })
  const bytes = yield* fileSystem.readFile(path).pipe(Effect.mapError((error) => unavailable(error.message)))
  const reader = yield* Effect.try({
    // The reader uses Buffer's methods; this wraps the bytes without copying them.
    try: () => new Reader<Response>(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
    catch: (cause) => unavailable(`not a MaxMind DB file: ${messageOf(cause)}`)
  })
  const { ipVersion } = reader.metadata
  if (ipVersion !== 4 && ipVersion !== 6) return yield* unavailable("its metadata gives no IP version, 4 or 6")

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
