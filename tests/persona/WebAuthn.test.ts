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
  readWebAuthn,
  runningVersion,
  windowsSession
} from "./Sessions.ts"
import { serve } from "./Site.ts"

/**
 * WebAuthn's client capabilities as Google Chrome 156.0.8078.80 on Windows 11
 * answered them in a page and in a cross-site frame on 2026-11-07, as Chrome
 * 156 had in a page on 2026-11-05. The laptop has Windows Hello and
 * Bluetooth, so a user-verifying platform authenticator and the hybrid
 * transport. Chrome there also gives the payment extension, which a Session
 * leaves out: a page that used it needs the browser's payment confirmation,
 * which Chromium turns off on Linux, since its source enables the feature
 * SecurePaymentConfirmationBrowser only on Windows, macOS and Android. So the
 * page's create() would fail where Chrome on Windows waits, as it did in a
 * build that gave the extension.
 */
const windowsCapabilities = {
  conditionalCreate: true,
  conditionalGet: true,
  "extension:appid": true,
  "extension:appidExclude": true,
  "extension:cmtgKey": false,
  "extension:credBlob": true,
  "extension:credProps": true,
  "extension:credentialProtectionPolicy": true,
  "extension:crossDeviceFallbackUrl": false,
  "extension:enforceCredentialProtectionPolicy": true,
  "extension:getCredBlob": true,
  "extension:hmacCreateSecret": true,
  "extension:largeBlob": true,
  "extension:minPinLength": true,
  "extension:payment": false,
  "extension:prf": true,
  hybridTransport: true,
  immediateGet: true,
  passkeyPlatformAuthenticator: true,
  relatedOrigins: true,
  signalAllAcceptedCredentials: true,
  signalCurrentUserDetails: true,
  signalUnknownCredential: true,
  userVerifyingPlatformAuthenticator: true
}

/**
 * The same, as Chromium 156 answers them on Linux with no Bluetooth adapter,
 * by its source and as measured in a page and a cross-site frame on
 * 2026-11-07: Chrome on Linux has no platform authenticator, and without an
 * adapter there is no hybrid transport. The other keys are Windows'.
 */
const linuxCapabilities = {
  ...windowsCapabilities,
  hybridTransport: false,
  passkeyPlatformAuthenticator: false,
  userVerifyingPlatformAuthenticator: false
}

const windowsAnswers = {
  capabilities: windowsCapabilities,
  userVerifyingPlatformAuthenticatorAvailable: true,
  conditionalMediationAvailable: true
}
const linuxAnswers = {
  capabilities: linuxCapabilities,
  userVerifyingPlatformAuthenticatorAvailable: false,
  conditionalMediationAvailable: true
}

/**
 * The answers of Chrome on the Session's system, and how long they may take;
 * Linux's for the host, which the tests run on without an adapter. Chrome on
 * Windows answers within a few seconds, so a Windows Session gets 10. Chrome on
 * a Linux desktop whose Bluetooth service can be started but never starts
 * answers only once the system bus gives up starting it, D-Bus's default 25
 * seconds after the browser asked, at its own start. A Linux Session answers as
 * that Chrome does, once it is that old, so every other context gets a minute.
 */
const expectedFor = (session: BrowserContext.SessionSettings | undefined) =>
  session?.persona.operatingSystem.name === "windows"
    ? { answers: windowsAnswers, limit: "10 seconds" as const }
    : { answers: linuxAnswers, limit: "60 seconds" as const }

/** A context's name in a comparison: its Persona's id. */
const name = (session: BrowserContext.SessionSettings | undefined) => session?.persona.id ?? "no Persona"

/**
 * Reads the Sessions `sessionsFor` returns at once, beside a BrowserContext
 * without a Persona, so that answers one Session gives the whole browser
 * show, and checks the page and frame of each against its own system's, all
 * in one comparison, so that a failure lists every context that differs.
 */
const assertEachSystem = (sessionsFor: (version: string) => ReadonlyArray<BrowserContext.SessionSettings>) =>
  Effect.gen(function*() {
    const browser = yield* launch()
    const site = yield* serve()
    const results = yield* Effect.forEach(
      [undefined, ...sessionsFor(runningVersion(browser))],
      (session) => {
        const { limit } = expectedFor(session)
        return readWebAuthn(browser, site, session, limit).pipe(
          // A slow answer is what the limit catches, so name whose it was.
          Effect.catchTag(
            "CdpTimeout",
            (timeout) =>
              timeout.method === "Runtime.evaluate"
                ? Effect.sync(() => assert.fail(`${name(session)}'s answers took more than ${limit}`))
                : Effect.fail(timeout)
          ),
          Effect.map((report) => ({ session, report }))
        )
      },
      { concurrency: "unbounded" }
    )
    assert.deepStrictEqual(
      Object.fromEntries(results.map(({ report, session }) => [name(session), report])),
      Object.fromEntries(results.map(({ session }) => {
        const { answers } = expectedFor(session)
        return [name(session), { page: answers, frame: answers }]
      }))
    )
  })

layer(NodeServices.layer, { excludeTestServices: true })("WebAuthn", (it) => {
  skipAllWithoutPersonas()

  it.effect.skipIf(!implemented.has("webAuthn"))(
    "each Windows Session answers WebAuthn's capability checks as Chrome on Windows does but for the payment extension, in its page and a cross-site frame, and a BrowserContext without a Persona as Chrome on its Linux host",
    () => assertEachSystem(operatingSystemSessionsFor).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("webAuthn"))(
    "each Linux Session answers them as Chrome on Linux without a Bluetooth adapter does, beside a Windows Session",
    () => assertEachSystem((version) => [windowsSession(version), ...linuxSessionsFor(version)]).pipe(Effect.scoped)
  )
})
