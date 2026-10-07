// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { expectedPlatform, expectedUserAgent } from "./Expected.ts"
import { implemented } from "./implemented.ts"
import { hintedRequests, readOperatingSystemSessions, requestHeaders } from "./Sessions.ts"
import { headerValue, scopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Operating system", (it) => {
  const run = it.effect.skipIf(!implemented.has("operatingSystem"))

  run("every scope reports its own Session's platform, User-Agent and Client Hints", () =>
    Effect.gen(function*() {
      const { results, version } = yield* readOperatingSystemSessions
      for (const { session, report } of results) {
        const { operatingSystem } = session.persona
        const expected = expectedPlatform(operatingSystem)
        const userAgent = expectedUserAgent(operatingSystem, version)
        for (const scope of scopes) {
          const reading = report[scope]
          const where = `${session.persona.id} ${scope}`
          assert.strictEqual(reading.platform, expected.platform, where)
          assert.strictEqual(reading.userAgent, userAgent, where)
          assert.strictEqual(reading.appVersion, userAgent.slice("Mozilla/".length), where)
          assert.deepStrictEqual(reading.userAgentData, {
            platform: expected.clientHintsPlatform,
            mobile: false,
            platformVersion: operatingSystem.platformVersion,
            architecture: operatingSystem.architecture,
            bitness: operatingSystem.bitness,
            wow64: operatingSystem.wow64
          }, where)
        }
      }
    }).pipe(Effect.scoped))

  run("each Session's requests carry its own User-Agent and Client Hints", () =>
    Effect.gen(function*() {
      const { site, results, version } = yield* readOperatingSystemSessions
      for (const { session } of results) {
        const { operatingSystem } = session.persona
        const page = requestHeaders(site, session)
        assert.strictEqual(headerValue(page, "user-agent"), expectedUserAgent(operatingSystem, version))
        assert.strictEqual(
          headerValue(page, "sec-ch-ua-platform"),
          `"${expectedPlatform(operatingSystem).clientHintsPlatform}"`
        )
        // The page asked for these, so its later requests carry them.
        for (const path of hintedRequests) {
          const hints = requestHeaders(site, session, path)
          const where = `${session.persona.id} ${path}`
          assert.strictEqual(
            headerValue(hints, "sec-ch-ua-platform-version"),
            `"${operatingSystem.platformVersion}"`,
            where
          )
          assert.strictEqual(headerValue(hints, "sec-ch-ua-arch"), `"${operatingSystem.architecture}"`, where)
          assert.strictEqual(headerValue(hints, "sec-ch-ua-bitness"), `"${operatingSystem.bitness}"`, where)
          assert.strictEqual(headerValue(hints, "sec-ch-ua-wow64"), operatingSystem.wow64 ? "?1" : "?0", where)
        }
      }
    }).pipe(Effect.scoped))
})
