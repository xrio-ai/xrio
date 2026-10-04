// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import * as LocationDatabase from "../src/LocationDatabase.ts"

// DB-IP Lite City, as packages/engine/tools/fetch-location-database.sh saves it.
const path = process.env["XRIO_LOCATION_DATABASE"]

layer(NodeServices.layer, { excludeTestServices: true })("LocationDatabase with DB-IP Lite City", (it) => {
  it.effect.skipIf(path === undefined)(
    "places public addresses of both families, with a timezone from their coordinates",
    () =>
      Effect.gen(function*() {
        const database = yield* LocationDatabase.open(path ?? "")
        // Public DNS resolvers, whose places are stable from one edition to the next.
        for (const address of ["8.8.8.8", "1.1.1.1", "9.9.9.9", "2001:4860:4860::8888", "2606:4700:4700::1111"]) {
          const place = yield* database.lookup(address)
          assert.isDefined(place.country, address)
          assert.isDefined(place.city, address)
          assert.isDefined(place.timezone, address)
        }
        assert.deepStrictEqual(yield* database.lookup("10.0.0.1"), {
          country: undefined,
          city: undefined,
          timezone: undefined
        })
      })
  )
})
