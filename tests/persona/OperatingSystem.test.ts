// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { expectedPlatform, expectedUserAgent, operatingSystemRefusal } from "./Expected.ts"
import { assertUnload } from "./FieldTrials.ts"
import { implemented } from "./implemented.ts"
import {
  hintedRequests,
  launch,
  linuxSessionsFor,
  readOperatingSystemSessions,
  readSessions,
  refusedMacSession,
  requestHeaders,
  runningVersion,
  windowsSession
} from "./Sessions.ts"
import { headerValue, scopes } from "./Site.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Operating system", (it) => {
  skipAllWithoutPersonas()

  const run = it.effect.skipIf(!implemented.has("operatingSystem"))

  it.effect.skipIf(!implemented.has("operatingSystemAdmission"))(
    "refuses a macOS Persona before allocating a Session",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const session = refusedMacSession(runningVersion(browser))
        const before = yield* browser.connection.send("Target.getBrowserContexts", {})
        const error = yield* BrowserContext.make(browser.connection, { session }).pipe(Effect.scoped, Effect.flip)
        assert.strictEqual(error.message, operatingSystemRefusal("macos"))
        assert.deepStrictEqual(yield* browser.connection.send("Target.getBrowserContexts", {}), before)
      }).pipe(Effect.scoped)
  )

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

  it.effect.skipIf(!implemented.has("linuxIdentity"))(
    "a Linux Session is Google Chrome on Linux, as a Windows Session is Google Chrome on Windows",
    () =>
      Effect.gen(function*() {
        const { site, version, results } = yield* readSessions((browserVersion) => [
          windowsSession(browserVersion),
          ...linuxSessionsFor(browserVersion)
        ])
        const [windows, ...linux] = results
        const windowsBrands = headerValue(requestHeaders(site, windows!.session), "sec-ch-ua")
        assert.isDefined(windowsBrands)
        for (const { session, report } of linux) {
          const { operatingSystem } = session.persona
          const expected = expectedPlatform(operatingSystem)
          const userAgent = expectedUserAgent(operatingSystem, version)
          assert.strictEqual(expected.platform, "Linux x86_64", session.persona.id)
          assert.strictEqual(expected.clientHintsPlatform, "Linux", session.persona.id)
          for (const scope of scopes) {
            const where = `${session.persona.id} ${scope}`
            assert.strictEqual(report[scope].platform, expected.platform, where)
            assert.strictEqual(report[scope].userAgent, userAgent, where)
            assert.strictEqual(report[scope].appVersion, userAgent.slice("Mozilla/".length), where)
            // Chrome on Linux reports no platform version.
            assert.deepStrictEqual(report[scope].userAgentData, {
              platform: expected.clientHintsPlatform,
              mobile: false,
              platformVersion: "",
              architecture: operatingSystem.architecture,
              bitness: "64",
              wow64: false
            }, where)
          }
          const page = requestHeaders(site, session)
          assert.strictEqual(headerValue(page, "user-agent"), userAgent, session.persona.id)
          assert.strictEqual(
            headerValue(page, "sec-ch-ua-platform"),
            `"${expected.clientHintsPlatform}"`,
            session.persona.id
          )
          // Google Chrome's brand and the running version, as every Session has them.
          assert.strictEqual(headerValue(page, "sec-ch-ua"), windowsBrands, session.persona.id)
          // The page asked for these, so its later requests carry them.
          for (const path of hintedRequests) {
            const hints = requestHeaders(site, session, path)
            const where = `${session.persona.id} ${path}`
            assert.strictEqual(headerValue(hints, "sec-ch-ua-platform-version"), `""`, where)
            assert.strictEqual(headerValue(hints, "sec-ch-ua-arch"), `"${operatingSystem.architecture}"`, where)
            assert.strictEqual(headerValue(hints, "sec-ch-ua-bitness"), `"64"`, where)
            assert.strictEqual(headerValue(hints, "sec-ch-ua-wow64"), "?0", where)
          }
        }
        assertUnload(linux)
      }).pipe(Effect.scoped)
  )
})
