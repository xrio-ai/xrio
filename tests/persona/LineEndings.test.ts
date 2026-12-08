// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import {
  launch,
  linuxSessionsFor,
  operatingSystemSessionsFor,
  read,
  runningVersion,
  windowsSession
} from "./Sessions.ts"
import { scopes, serve } from "./Site.ts"

/**
 * What a `Blob` and a `File` of "a\nb\r\nc\rd" hold with native line endings,
 * and a `Blob` of it with transparent ones, as Google Chrome 155.0.8059.85 and
 * Chrome for Testing 154.0.8037.97 on Windows 11, and Chrome for Testing
 * 154.0.8037.97 on a Linux desktop, gave them in a page and a dedicated worker
 * on 2026-10-18. Chrome turns every line break into its system's, which it
 * chooses when it is compiled; transparent endings keep the text as given.
 */
const given = "a\nb\r\nc\rd"
const windowsEndings = { nativeBlob: "a\r\nb\r\nc\r\nd", nativeFile: "a\r\nb\r\nc\r\nd", transparentBlob: given }
const linuxEndings = { nativeBlob: "a\nb\nc\nd", nativeFile: "a\nb\nc\nd", transparentBlob: given }

/** Line endings as Chrome on the Session's system gives them; Linux's for the host, which the tests run on. */
const expectedFor = (session: BrowserContext.SessionSettings | undefined) =>
  session?.persona.operatingSystem.name === "windows" ? windowsEndings : linuxEndings

/**
 * Reads the Sessions `sessionsFor` returns at once, beside a BrowserContext
 * without a Persona, so that line endings one Session gives the whole browser
 * show, and checks each scope of each against its own system's.
 */
const assertEachSystem = (sessionsFor: (version: string) => ReadonlyArray<BrowserContext.SessionSettings>) =>
  Effect.gen(function*() {
    const browser = yield* launch()
    const site = yield* serve()
    const results = yield* Effect.forEach(
      [undefined, ...sessionsFor(runningVersion(browser))],
      (session) => Effect.map(read(browser, site, session), (report) => ({ session, report })),
      { concurrency: "unbounded" }
    )
    for (const { session, report } of results) {
      for (const scope of scopes) {
        assert.deepStrictEqual(
          report[scope].lineEndings,
          expectedFor(session),
          `${session?.persona.id ?? "no Persona"} ${scope}`
        )
      }
    }
  })

layer(NodeServices.layer, { excludeTestServices: true })("Native line endings", (it) => {
  skipAllWithoutPersonas()

  it.effect.skipIf(!implemented.has("lineEndings"))(
    "each scope of a Windows Session ends lines as Chrome on Windows does, and a BrowserContext without a Persona as its Linux host",
    () => assertEachSystem(operatingSystemSessionsFor).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("lineEndings") || !implemented.has("linuxIdentity"))(
    "each scope of a Linux Session ends lines as Chrome on Linux does, beside a Windows Session",
    () => assertEachSystem((version) => [windowsSession(version), ...linuxSessionsFor(version)]).pipe(Effect.scoped)
  )
})
