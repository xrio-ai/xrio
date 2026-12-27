// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext } from "@xrio-ai/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import {
  hintedRequests,
  launch,
  linuxSessionsFor,
  readSessions,
  requestHeaders,
  runningVersion,
  type SessionRead,
  windowsSession
} from "./Sessions.ts"
import { headerValue, scopes, type Site } from "./Site.ts"

/** The four numbers of a Chrome version, such as `159.0.8154.113`. */
const numbers = (version: string) => version.split(".").map(Number)

/**
 * Another version of the same build: the patch before, or after where the
 * patch is 0. Chrome's stable channels release one build under another
 * patch number on one system than on another, as 159.0.8154.112 on Linux
 * and 159.0.8154.113 on Windows and macOS.
 */
const otherPatch = (version: string) => {
  const [major, minor, build, patch] = numbers(version)
  return [major, minor, build, patch! > 0 ? patch! - 1 : patch! + 1].join(".")
}

/** The same patch of the next build of the same milestone. */
const nextBuild = (version: string) => {
  const [major, minor, build, patch] = numbers(version)
  return [major, minor, build! + 1, patch].join(".")
}

const browserBrands = new Set(["Google Chrome", "Chromium"])

/**
 * Checks that each Session gives its Persona's version as its full version in
 * every scope's `navigator.userAgentData` and in the requests that carry the
 * full-version hints, with the other brands and the major version as a
 * Session of the running version gives them.
 */
const assertEachGivesItsVersion = (
  sessionsRead: { readonly site: Site; readonly version: string; readonly results: ReadonlyArray<SessionRead> },
  reference: BrowserContext.SessionSettings
) => {
  const { site, results } = sessionsRead
  const major = numbers(sessionsRead.version)[0]
  const referenceRead = results.find(({ session }) => session === reference)
  assert.isDefined(referenceRead)
  const referenceList = referenceRead.report.page.fullVersion?.fullVersionList
  assert.isDefined(referenceList, "the reference Session's page reads a full version list")
  for (const { session, report } of results) {
    const version = session.persona.browserVersion
    const expectedList = referenceList.map(({ brand, version: other }) => ({
      brand,
      version: browserBrands.has(brand) ? version : other
    }))
    for (const scope of scopes) {
      const where = `${session.persona.id} ${scope}`
      assert.deepStrictEqual(
        report[scope].fullVersion,
        { uaFullVersion: version, fullVersionList: expectedList },
        where
      )
      assert.include(report[scope].userAgent, `Chrome/${major}.0.0.0`, where)
    }
    for (const path of hintedRequests) {
      const hints = requestHeaders(site, session, path)
      const where = `${session.persona.id} ${path}`
      assert.strictEqual(headerValue(hints, "sec-ch-ua-full-version"), `"${version}"`, where)
      const list = headerValue(hints, "sec-ch-ua-full-version-list") ?? ""
      const named = [...list.matchAll(/"(Google Chrome|Chromium)";v="([^"]*)"/g)].map((match) => match[2])
      assert.lengthOf(named, 2, `${where}: both browser brands in the full version list`)
      for (const value of named) assert.strictEqual(value, version, where)
    }
  }
}

layer(NodeServices.layer, { excludeTestServices: true })("Browser version", (it) => {
  skipAllWithoutPersonas()

  it.effect.skipIf(!implemented.has("sessionContext") || !implemented.has("linuxIdentity"))(
    "a Session whose Persona names the running version gives it in every scope and request",
    () =>
      Effect.gen(function*() {
        let reference: BrowserContext.SessionSettings | undefined
        const sessionsRead = yield* readSessions((version) => {
          reference = windowsSession(version)
          return [reference, ...linuxSessionsFor(version)]
        })
        assertEachGivesItsVersion(sessionsRead, reference!)
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("browserVersion") || !implemented.has("linuxIdentity"))(
    "a Linux Session whose Persona names another patch of the running build gives that patch, beside a Windows Session of the running version",
    () =>
      Effect.gen(function*() {
        let reference: BrowserContext.SessionSettings | undefined
        const sessionsRead = yield* readSessions((version) => {
          reference = windowsSession(version)
          return [reference, ...linuxSessionsFor(otherPatch(version))]
        })
        for (const { session } of sessionsRead.results.slice(1)) {
          assert.notStrictEqual(session.persona.browserVersion, sessionsRead.version, session.persona.id)
        }
        assertEachGivesItsVersion(sessionsRead, reference!)
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("sessionContext"))(
    "refuses a Persona of another build of the running milestone, and creates no context",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const before = yield* browser.connection.send("Target.getBrowserContexts", {})
        const session = windowsSession(nextBuild(runningVersion(browser)))
        const error = yield* BrowserContext.make(browser.connection, { session }).pipe(Effect.scoped, Effect.flip)
        assert.include(error.message, "browserVersion")
        assert.deepStrictEqual(yield* browser.connection.send("Target.getBrowserContexts", {}), before)
      }).pipe(Effect.scoped)
  )
})
