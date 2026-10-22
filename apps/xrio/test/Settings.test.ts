// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Relay } from "@xrio/engine"
import { Option, Schema } from "effect"
import { engineOptions, type Settings } from "../src/Settings.ts"

const settings = (nameResolver: Option.Option<Relay.NameResolverUrl>): Settings => ({
  browser: "/opt/xrio/chrome",
  locationDatabase: "/var/xrio/location.mmdb",
  echoEndpoint: Option.none(),
  nameResolver,
  allow: []
})

describe("engineOptions", () => {
  it("gives the Engine the name resolver the settings name, and none when they name none", () => {
    const resolver = Schema.decodeUnknownSync(Relay.NameResolverUrl)("https://resolver.test/dns-query")
    assert.strictEqual(engineOptions(settings(Option.some(resolver)), Option.none()).nameResolver, resolver)
    assert.notProperty(engineOptions(settings(Option.none()), Option.none()), "nameResolver")
  })
})
