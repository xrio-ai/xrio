// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Option, Result, Schema } from "effect"
import { gzipSync } from "node:zlib"
import { CountryCode } from "xrio-contract"
import * as LocationDatabase from "../src/LocationDatabase.ts"
import { buildEpoch, type Entry, maxMindDb, temporaryFile, type WriteOptions } from "./MaxMindDb.ts"

const countryCode = Schema.decodeSync(CountryCode)

/** Why `bytes` give no build time (`LocationDatabase.builtAt`), or nothing where they give one. */
const whyNoBuildTime = (bytes: Uint8Array) =>
  Result.getFailure(LocationDatabase.builtAt(bytes)).pipe(Option.getOrElse(() => ""))

/** Why `bytes` are no location database (`LocationDatabase.facts`), or nothing where they are one. */
const refusal = (bytes: Uint8Array) => Result.getFailure(LocationDatabase.facts(bytes)).pipe(Option.getOrUndefined)

/** Why the gzip file `packed` holds no location database (`LocationDatabase.unpacked`). */
const unpackingRefusal = (packed: Uint8Array) =>
  Effect.flip(LocationDatabase.unpacked(packed)).pipe(Effect.map((error) => error.refusal))

/** A city as DB-IP Lite City records it: coordinates, but no timezone. */
const dbIpCity = (country: string, city: string, latitude: number, longitude: number) => ({
  city: { names: { en: city } },
  continent: { code: "EU", names: { en: "Europe" } },
  country: { iso_code: country, names: { en: country } },
  location: { latitude, longitude },
  subdivisions: [{ names: { en: city } }]
})

/** A city as MaxMind's databases record it: with a timezone, and a radius around the coordinates. */
const maxMindCity = (city: string, latitude: number, longitude: number, timezone: string) => ({
  city: { names: { en: city } },
  location: { accuracy_radius: 20, latitude, longitude, time_zone: timezone }
})

const entries: ReadonlyArray<Entry> = [
  ["93.184.216.0/24", dbIpCity("DE", "Berlin", 52.5244, 13.4105)],
  ["2001:db8::/32", dbIpCity("JP", "Tokyo", 35.6895, 139.6917)],
  // A timezone the database names wins over the coordinates (New York's here),
  // and is written as Chrome takes it; one ICU does not know, or an offset, is
  // not used.
  ["203.0.113.0/26", maxMindCity("New York", 40.7128, -74.006, "America/Chicago")],
  ["203.0.113.64/26", maxMindCity("Lisbon", 38.7167, -9.1333, "europe/lisbon")],
  ["203.0.113.128/26", maxMindCity("London", 51.5072, -0.1276, "Mars/Olympus")],
  ["203.0.113.192/26", maxMindCity("Paris", 48.8566, 2.3522, "+01:00")],
  // Without a city, coordinates may be the middle of the country, which says
  // nothing of the timezone in a country with several; or a placeholder.
  ["198.51.100.0/26", {
    country: { iso_code: "US" },
    location: { accuracy_radius: 1000, latitude: 37.751, longitude: -97.822 }
  }],
  ["198.51.100.64/26", {
    country: { iso_code: "US" },
    location: { latitude: 37.751, longitude: -97.822, time_zone: "America/Chicago" }
  }],
  ["198.51.100.128/26", { country: { iso_code: "ZZ" }, location: { latitude: 0, longitude: 0 } }],
  ["198.51.100.192/26", { ...dbIpCity("FR", "", 48.8566, 2.3522) }],
  ["192.0.2.0/25", { location: { latitude: "north", longitude: 13.4 } }],
  ["192.0.2.128/25", { location: { latitude: 200, longitude: 13.4 } }]
]

const nowhere = { country: undefined, city: undefined, timezone: undefined }

const openWith = (databaseEntries: ReadonlyArray<Entry>, options?: WriteOptions) =>
  Effect.flatMap(temporaryFile(maxMindDb(databaseEntries, options)), LocationDatabase.open)

layer(NodeServices.layer, { excludeTestServices: true })("LocationDatabase", (it) => {
  it.effect("places an address as DB-IP Lite City records it, with the timezone from its coordinates", () =>
    Effect.gen(function*() {
      const database = yield* openWith(entries)
      assert.deepStrictEqual(yield* database.lookup("93.184.216.34"), {
        country: countryCode("DE"),
        city: "Berlin",
        timezone: "Europe/Berlin"
      })
      assert.deepStrictEqual(yield* database.lookup("2001:db8::1"), {
        country: countryCode("JP"),
        city: "Tokyo",
        timezone: "Asia/Tokyo"
      })
    }))

  it.effect("places an address with a database other than DB-IP's, as MaxMind's GeoLite2 City records it", () =>
    Effect.gen(function*() {
      // A user may name such a file of their own: whatever its type, its city records are read.
      const database = yield* openWith([["203.0.113.0/24", {
        city: { geoname_id: 2643743, names: { en: "London" } },
        continent: { code: "EU", geoname_id: 6255148, names: { en: "Europe" } },
        country: { geoname_id: 2635167, iso_code: "GB", names: { en: "United Kingdom" } },
        location: { accuracy_radius: 20, latitude: 51.5072, longitude: -0.1276, time_zone: "Europe/London" },
        postal: { code: "EC1A" },
        registered_country: { geoname_id: 2635167, iso_code: "GB", names: { en: "United Kingdom" } },
        subdivisions: [{ geoname_id: 6269131, iso_code: "ENG", names: { en: "England" } }]
      }]], { databaseType: "GeoLite2-City" })
      assert.deepStrictEqual(yield* database.lookup("203.0.113.9"), {
        country: countryCode("GB"),
        city: "London",
        timezone: "Europe/London"
      })
    }))

  it.effect("finds an IPv4 address written in IPv6 form where the address itself is", () =>
    Effect.gen(function*() {
      const database = yield* openWith(entries)
      for (const address of ["::ffff:93.184.216.34", "::FFFF:5db8:d822"]) {
        assert.strictEqual((yield* database.lookup(address)).city, "Berlin", address)
      }
    }))

  it.effect("uses the timezone a database names, as Chrome takes it, or else the city's coordinates", () =>
    Effect.gen(function*() {
      const database = yield* openWith(entries)
      for (
        const [address, timezone] of [
          ["203.0.113.1", "America/Chicago"],
          ["203.0.113.65", "Europe/Lisbon"],
          ["203.0.113.129", "Europe/London"],
          ["203.0.113.193", "Europe/Paris"]
        ] as const
      ) {
        assert.strictEqual((yield* database.lookup(address)).timezone, timezone, address)
      }
    }))

  it.effect("leaves out what the database does not know", () =>
    Effect.gen(function*() {
      const database = yield* openWith(entries)
      assert.deepStrictEqual(yield* database.lookup("8.8.8.8"), nowhere)
      assert.deepStrictEqual(yield* database.lookup("2001:db9::1"), nowhere)
      const unitedStates = countryCode("US")
      assert.deepStrictEqual(yield* database.lookup("198.51.100.1"), {
        country: unitedStates,
        city: undefined,
        timezone: undefined
      })
      assert.deepStrictEqual(yield* database.lookup("198.51.100.65"), {
        country: unitedStates,
        city: undefined,
        timezone: "America/Chicago"
      })
      // ZZ is for private use, as databases write an address they cannot place.
      assert.deepStrictEqual(yield* database.lookup("198.51.100.129"), nowhere)
      assert.deepStrictEqual(yield* database.lookup("198.51.100.193"), {
        country: countryCode("FR"),
        city: undefined,
        timezone: undefined
      })
    }))

  it.effect("refuses what is not an IP address, and a malformed record", () =>
    Effect.gen(function*() {
      const database = yield* openWith(entries)
      // The reader itself would read `1.2.3` as some address.
      for (const address of ["1.2.3", "fe80::1%eth0", "example.com", ""]) {
        const error = yield* Effect.flip(database.lookup(address))
        assert.strictEqual(error.reason, "not an IP address", address)
      }
      for (const address of ["192.0.2.1", "192.0.2.200"]) {
        const error = yield* Effect.flip(database.lookup(address))
        assert.include(error.reason, "malformed", address)
      }
    }))

  it.effect("places IPv4 addresses with an IPv4-only database, and refuses IPv6 ones", () =>
    Effect.gen(function*() {
      const database = yield* openWith([["93.184.216.0/24", dbIpCity("DE", "Berlin", 52.5244, 13.4105)]], {
        ipVersion: 4
      })
      assert.strictEqual((yield* database.lookup("93.184.216.34")).timezone, "Europe/Berlin")
      assert.include((yield* Effect.flip(database.lookup("2001:db8::1"))).reason, "IPv4-only")
    }))

  it.effect("cannot open a missing file, a file that is not a database, or one of no IP version", () =>
    Effect.gen(function*() {
      const missing = yield* Effect.flip(LocationDatabase.open("/nonexistent/xrio/location.mmdb"))
      assert.strictEqual(missing._tag, "LocationDatabaseUnavailable")
      const text = yield* temporaryFile(new TextEncoder().encode("not a database"))
      assert.include((yield* Effect.flip(LocationDatabase.open(text))).reason, "not a MaxMind DB file")
      assert.include((yield* Effect.flip(openWith([], { ipVersion: 5 }))).reason, "no IP version")
    }))

  it.effect("reads what a database's metadata says of it, whatever its type and build time", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        LocationDatabase.facts(maxMindDb(entries, { databaseType: "DBIP-City-Lite" })),
        Result.succeed({ databaseType: "DBIP-City-Lite", ipVersion: 6, buildEpoch })
      )
      assert.deepStrictEqual(
        LocationDatabase.facts(maxMindDb([], { ipVersion: 4, buildEpoch: 0 })),
        Result.succeed({ databaseType: "Xrio-Test-City", ipVersion: 4, buildEpoch: 0 })
      )
      // A type that is no text, a build time the reader reads as no whole number of seconds, and one it reads as 0.
      const cases: ReadonlyArray<readonly [WriteOptions, Partial<LocationDatabase.Facts>]> = [
        [{ databaseType: null }, { databaseType: undefined }],
        [{ databaseType: 7 }, { databaseType: undefined }],
        [{ buildEpoch: "soon" }, { buildEpoch: undefined }],
        [{ buildEpoch: 1.5 }, { buildEpoch: undefined }],
        [{ buildEpoch: "" }, { buildEpoch: 0 }]
      ]
      for (const [options, expected] of cases) {
        const read = LocationDatabase.facts(maxMindDb([], options))
        assert.isTrue(Result.isSuccess(read), JSON.stringify(options))
        if (Result.isSuccess(read)) assert.deepInclude(read.success, expected, JSON.stringify(options))
      }
    }))

  it.effect("refuses bytes past the bound before it reads them, and bytes of no database the Engine opens", () =>
    Effect.sync(() => {
      // Zeros, which take no memory until they are read: refused by their length alone, not as no MaxMind DB file.
      assert.deepStrictEqual(refusal(new Uint8Array(LocationDatabase.maxBytes + 1)), { _tag: "TooLong" })
      assert.strictEqual(
        whyNoBuildTime(new Uint8Array(LocationDatabase.maxBytes + 1)),
        `longer than the ${LocationDatabase.maxBytes} bytes a location database may be`
      )
      assert.strictEqual(refusal(new TextEncoder().encode("not a database"))?._tag, "NotMaxMindDb")
      assert.deepStrictEqual(refusal(maxMindDb([], { ipVersion: 5 })), { _tag: "NoIpVersion" })
    }))

  it.effect("unpacks a gzip file of a database into its bytes and what it says of itself, or says why it is none", () =>
    Effect.gen(function*() {
      const database = maxMindDb(entries, { databaseType: "DBIP-City-Lite" })
      const { bytes, facts } = yield* LocationDatabase.unpacked(gzipSync(database))
      assert.deepStrictEqual(new Uint8Array(bytes), database)
      assert.deepStrictEqual(facts, { databaseType: "DBIP-City-Lite", ipVersion: 6, buildEpoch })
      const notGzip = yield* unpackingRefusal(new TextEncoder().encode("database"))
      assert.strictEqual(notGzip._tag, "NotGzip")
      // gzip checks its own checksum, so a file cut short is no gzip file either.
      assert.strictEqual((yield* unpackingRefusal(gzipSync(database).subarray(0, 40)))._tag, "NotGzip")
      assert.strictEqual((yield* unpackingRefusal(gzipSync(new TextEncoder().encode("database"))))._tag, "NotMaxMindDb")
      assert.deepStrictEqual(yield* unpackingRefusal(gzipSync(maxMindDb([], { ipVersion: 5 }))), {
        _tag: "NoIpVersion"
      })
    }))

  it.effect("holds a build time to the fetch's bar: a whole number of seconds after 1970", () =>
    Effect.sync(() => {
      const facts = { databaseType: undefined, ipVersion: 6 } as const
      assert.deepStrictEqual(LocationDatabase.buildTimeOf({ ...facts, buildEpoch: 1 }), Result.succeed(1))
      for (const epoch of [0, -1, undefined]) {
        assert.deepStrictEqual(
          LocationDatabase.buildTimeOf({ ...facts, buildEpoch: epoch }),
          Result.fail("its metadata gives no build time"),
          String(epoch)
        )
      }
    }))

  it.effect("gives when a database it opens was built, by the rule it opens one by, and refuses any other", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(LocationDatabase.builtAt(maxMindDb(entries)), Result.succeed(buildEpoch))
      assert.deepStrictEqual(
        LocationDatabase.builtAt(maxMindDb([], { ipVersion: 4, buildEpoch: 1 })),
        Result.succeed(1)
      )
      assert.include(whyNoBuildTime(new TextEncoder().encode("not a database")), "not a MaxMind DB file")
      assert.strictEqual(whyNoBuildTime(maxMindDb([], { ipVersion: 5 })), "its metadata gives no IP version, 4 or 6")
      for (const epoch of ["", "soon", 0]) {
        assert.strictEqual(
          whyNoBuildTime(maxMindDb([], { buildEpoch: epoch })),
          "its metadata gives no build time",
          String(epoch)
        )
      }
    }))

  it.effect.prop(
    "finds a timezone Chrome takes anywhere on Earth, sea included",
    [
      Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
      Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }))
    ],
    ([latitude, longitude]) =>
      Effect.gen(function*() {
        const database = yield* openWith([["93.184.216.0/24", dbIpCity("DE", "Somewhere", latitude, longitude)]])
        const { timezone = "" } = yield* database.lookup("93.184.216.34")
        // Written as ICU writes it, which is how Chrome takes it.
        assert.strictEqual(
          new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone,
          timezone
        )
      })
  )
})
