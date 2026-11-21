// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"
import { Effect } from "effect"
import type { Connection } from "./Connection.ts"
import type { Browser } from "./generated/protocol.ts"

/**
 * A BrowserContext: Chromium's isolated container for cookies, storage and
 * cache inside a running browser. Each Session lives in one.
 */
export interface BrowserContext {
  readonly id: Browser.BrowserContextID
  readonly connection: Connection
}

/** How to create a BrowserContext. */
export interface BrowserContextOptions {
  /**
   * The proxy for all of the BrowserContext's traffic, such as
   * `http://127.0.0.1:8080`. Without one, traffic goes direct. Chrome takes no
   * credentials here: with them, every request fails with
   * `net::ERR_NO_SUPPORTED_PROXIES`. A proxy that needs credentials sits behind
   * the Engine's Relay, which adds them.
   */
  readonly proxyServer?: string
  /**
   * What the Session presents. Only Xrio Browser can apply it, which it does
   * before any page exists in the BrowserContext; any other Chrome refuses the
   * command. Without it, the BrowserContext is the one any Chrome creates.
   */
  readonly session?: SessionSettings
}

/** A Session's Persona, the timezone and languages of its Exit IP, and whether its proxy carries UDP. */
export interface SessionSettings {
  readonly persona: Persona
  /** IANA time zone, such as `Europe/Berlin`. Without one, the host's stays. */
  readonly timezone?: string
  /**
   * Languages in order of preference, such as `["de-DE", "de", "en"]`. The
   * first is also the locale. Without them, the browser's stay. See
   * `Xrio.CreateSessionContextParams.languages` for native admission refusals.
   */
  readonly languages?: ReadonlyArray<string>
  /**
   * Whether the context's proxy, which must be given, carries UDP: whether it
   * answers bound UDP proxying on its own address, as the Engine's Relay does
   * where the Session's Route carries UDP. Under a WebRTC IP handling policy
   * without non-proxied UDP, the context's pages then send WebRTC's UDP
   * through it. See `Xrio.CreateSessionContextParams.proxyCarriesUdp`.
   */
  readonly proxyCarriesUdp?: boolean
}

/**
 * Creates a BrowserContext. Closing the scope asks the browser to dispose of
 * it, with its pages and everything they stored, without waiting for the
 * browser's answer.
 *
 * With a proxy, every request goes through it, including requests to loopback
 * and link-local addresses (among them the cloud metadata address
 * 169.254.169.254), which Chrome would otherwise send around any proxy. The
 * proxy, the Engine's Relay, is then the one place that sees every
 * destination, so it can refuse private ones.
 */
export const make = Effect.fn("BrowserContext.make")(function*(
  connection: Connection,
  options: BrowserContextOptions = {}
) {
  const proxy = options.proxyServer === undefined
    ? {}
    : { proxyServer: options.proxyServer, proxyBypassList: "<-loopback>" }
  const session = options.session
  const created = yield* Effect.acquireRelease(
    session === undefined
      ? connection.send("Target.createBrowserContext", proxy)
      : connection.send("Xrio.createSessionContext", {
        persona: session.persona,
        ...proxy,
        ...(session.timezone === undefined ? {} : { timezone: session.timezone }),
        ...(session.languages === undefined ? {} : { languages: session.languages }),
        ...(session.proxyCarriesUdp === undefined ? {} : { proxyCarriesUdp: session.proxyCarriesUdp })
      }),
    // Asked on a fiber of its own, started at once so that it goes before
    // what follows, without waiting for the browser's answer: so that what
    // the Session found is the answer at once, however late the browser
    // answers its disposal.
    ({ browserContextId }) =>
      Effect.asVoid(
        Effect.forkDetach(Effect.ignore(connection.send("Target.disposeBrowserContext", { browserContextId })), {
          startImmediately: true
        })
      )
  )
  const browserContext: BrowserContext = { id: created.browserContextId, connection }
  return browserContext
})

/**
 * Sets whether the navigations of the BrowserContext's pages ignore Early
 * Hints: the preloads and preconnects Chrome starts on a navigation's 103
 * response, before its final response, outside DevTools. Only Xrio Browser
 * knows the command; any other Chrome refuses it. See
 * `Xrio.SetEarlyHintsIgnoredParams`.
 */
export const setEarlyHintsIgnored = Effect.fn("BrowserContext.setEarlyHintsIgnored")(
  function*(browserContext: BrowserContext, ignored: boolean) {
    yield* browserContext.connection.send("Xrio.setEarlyHintsIgnored", {
      browserContextId: browserContext.id,
      ignored
    })
  }
)
