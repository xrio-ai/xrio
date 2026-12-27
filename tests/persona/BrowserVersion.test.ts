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
  frameRequestHeaders,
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
 * Another version of the running build: the patch before, or the patch after.
 * Chrome's stable channels release one build under another patch number on
 * one system than on another, as 159.0.8154.112 on Linux and 159.0.8154.113
 * on Windows and macOS, read from Chrome's version history on 2026-12-27.
 * None before a build's patch 0.
 */
const otherPatch = (version: string, which: "before" | "after") => {
  const [major, minor, build, patch] = numbers(version)
  if (which === "before" && patch === 0) return undefined
  return [major, minor, build, which === "before" ? patch! - 1 : patch! + 1].join(".")
}

/** Versions of other builds than the running one: the next build of its milestone, and the next milestone. */
const otherBuilds = (version: string) => {
  const [major, minor, build, patch] = numbers(version)
  return [[major, minor, build! + 1, patch].join("."), [major! + 1, minor, build, patch].join(".")]
}

interface Brand {
  readonly brand: string
  readonly version: string
}

/**
 * The full version list a Session of `version` gives: Google Chrome and
 * Chromium of that version, and the GREASE brand the running browser gives
 * beside them, in the running browser's order, as `reference`, the list of a
 * Session of the running version, has them.
 */
const expectedList = (reference: ReadonlyArray<Brand>, version: string): ReadonlyArray<Brand> => {
  const names = reference.map(({ brand }) => brand)
  assert.strictEqual(names.filter((name) => name === "Google Chrome").length, 1, "Google Chrome, once")
  assert.strictEqual(names.filter((name) => name === "Chromium").length, 1, "Chromium, once")
  assert.lengthOf(names, 3, "Google Chrome, Chromium and one GREASE brand")
  return reference.map(({ brand, version: other }) => ({
    brand,
    version: brand === "Google Chrome" || brand === "Chromium" ? version : other
  }))
}

/** A brand list as a `Sec-CH-UA-Full-Version-List` header gives it. */
const listHeader = (list: ReadonlyArray<Brand>) =>
  list.map(({ brand, version }) => `"${brand}";v="${version}"`).join(", ")

/**
 * Checks that each Session gives its Persona's version as its full version in
 * every scope's `navigator.userAgentData` and in the requests that carry the
 * full-version hints, its cross-site frame's included, with the brands and the
 * major version a Session of the running version gives.
 */
const assertEachGivesItsVersion = (
  sessionsRead: { readonly site: Site; readonly version: string; readonly results: ReadonlyArray<SessionRead> },
  reference: BrowserContext.SessionSettings
) => {
  const { site, results } = sessionsRead
  const major = numbers(sessionsRead.version)[0]
  assert.strictEqual(reference.persona.browserVersion, sessionsRead.version, "the reference names the running version")
  const referenceRead = results.find(({ session }) => session === reference)
  assert.isDefined(referenceRead)
  const referenceList = referenceRead.report.page.fullVersion?.fullVersionList
  assert.isDefined(referenceList, "the reference Session's page reads a full version list")
  for (const { session, report } of results) {
    const version = session.persona.browserVersion
    const list = expectedList(referenceList, version)
    for (const scope of scopes) {
      const where = `${session.persona.id} ${scope}`
      assert.deepStrictEqual(report[scope].fullVersion, { uaFullVersion: version, fullVersionList: list }, where)
      assert.include(report[scope].userAgent, `Chrome/${major}.0.0.0`, where)
    }
    const requests = [
      ...hintedRequests.map((path) => ({ request: path as string, headers: requestHeaders(site, session, path) })),
      { request: "the cross-site frame", headers: frameRequestHeaders(site, session) }
    ]
    for (const { request, headers } of requests) {
      const where = `${session.persona.id} ${request}`
      assert.isDefined(headers, `${where}: the server received it`)
      assert.strictEqual(headerValue(headers, "sec-ch-ua-full-version"), `"${version}"`, where)
      assert.strictEqual(headerValue(headers, "sec-ch-ua-full-version-list"), listHeader(list), where)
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
        assert.isDefined(reference)
        assertEachGivesItsVersion(sessionsRead, reference)
      }).pipe(Effect.scoped)
  )

  for (const which of ["before", "after"] as const) {
    it.effect.skipIf(!implemented.has("browserVersion") || !implemented.has("linuxIdentity"))(
      `a Linux Session whose Persona names the patch ${which} the running one gives it, beside a Windows Session of the running version`,
      () =>
        Effect.gen(function*() {
          let reference: BrowserContext.SessionSettings | undefined
          let other: string | undefined
          const sessionsRead = yield* readSessions((version) => {
            reference = windowsSession(version)
            other = otherPatch(version, which)
            return other === undefined ? [] : [reference, ...linuxSessionsFor(other)]
          })
          // A running patch 0 has no patch before it.
          if (other === undefined) return
          assert.isDefined(reference)
          assert.notStrictEqual(other, sessionsRead.version)
          assertEachGivesItsVersion(sessionsRead, reference)
        }).pipe(Effect.scoped)
    )
  }

  it.effect.skipIf(!implemented.has("sessionContext") || !implemented.has("linuxIdentity"))(
    "refuses a Windows or a Linux Persona of another build than the running one, and creates no context",
    () =>
      Effect.gen(function*() {
        const browser = yield* launch()
        const before = yield* browser.connection.send("Target.getBrowserContexts", {})
        for (const version of otherBuilds(runningVersion(browser))) {
          for (const session of [windowsSession(version), ...linuxSessionsFor(version).slice(0, 1)]) {
            const where = `${session.persona.id} at ${version}`
            const error = yield* BrowserContext.make(browser.connection, { session }).pipe(Effect.scoped, Effect.flip)
            assert.include(error.message, "browserVersion", where)
            assert.deepStrictEqual(yield* browser.connection.send("Target.getBrowserContexts", {}), before, where)
          }
        }
      }).pipe(Effect.scoped)
  )
})
