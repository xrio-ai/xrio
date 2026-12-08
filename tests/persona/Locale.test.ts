// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { launch, read, readBothSessions, requestHeaders, runningVersion, windowsSession } from "./Sessions.ts"
import { headerValue, scopes, serve } from "./Site.ts"

/** A Session with its Persona and nothing else, beside a BrowserContext with no Session at all. */
const readWithoutSettings = Effect.gen(function*() {
  const browser = yield* launch()
  const site = yield* serve()
  const { persona } = windowsSession(runningVersion(browser))
  const [session, plain] = yield* Effect.all([read(browser, site, { persona }), read(browser, site)], {
    concurrency: 2
  })
  return { session, plain }
})

layer(NodeServices.layer, { excludeTestServices: true })("Timezone and languages", (it) => {
  skipAllWithoutPersonas()

  it.effect.skipIf(!implemented.has("timezone"))(
    "every scope keeps its own Session's time zone",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readBothSessions
        for (const { session, report } of results) {
          for (const scope of scopes) assert.strictEqual(report[scope].timeZone, session.timezone, scope)
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("timezone"))(
    "a Session without a time zone keeps the browser's",
    () =>
      Effect.gen(function*() {
        const { session, plain } = yield* readWithoutSettings
        for (const scope of scopes) assert.strictEqual(session[scope].timeZone, plain[scope].timeZone, scope)
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("languages"))(
    "every scope reports its own Session's languages and locale",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readBothSessions
        for (const { session, report } of results) {
          const languages = session.languages ?? []
          for (const scope of scopes) {
            assert.deepStrictEqual(report[scope].languages, languages, scope)
            assert.strictEqual(report[scope].language, languages[0], scope)
            assert.strictEqual(report[scope].locale, languages[0], scope)
          }
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("languages"))(
    "a Session without languages keeps the browser's",
    () =>
      Effect.gen(function*() {
        const { session, plain } = yield* readWithoutSettings
        for (const scope of scopes) {
          assert.deepStrictEqual(session[scope].languages, plain[scope].languages, scope)
          assert.strictEqual(session[scope].locale, plain[scope].locale, scope)
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("languages"))(
    "each Session's page request asks for its own first language",
    () =>
      Effect.gen(function*() {
        const { site, results } = yield* readBothSessions
        for (const { session } of results) {
          const acceptLanguage = headerValue(requestHeaders(site, session), "accept-language")
          assert.strictEqual(acceptLanguage?.split(",")[0], session.languages?.[0])
        }
      }).pipe(Effect.scoped)
  )
})
