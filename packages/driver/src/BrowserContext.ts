// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import type { Persona } from "xrio-contract"
import { acquireMade, type Connection, type SendOptions } from "./Connection.ts"
import type { Browser, Xrio } from "./generated/protocol.ts"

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
   * The Session's settings, which make the BrowserContext a Session's. Only
   * Xrio Browser can apply them, which it does before any page exists in the
   * BrowserContext; any other Chrome refuses the command. Without them, the
   * BrowserContext is the one any Chrome creates.
   */
  readonly session?: SessionSettings | MachineSessionSettings
}

/** A Session's Persona, the timezone and languages of its Exit IP, and whether its proxy carries UDP. */
export interface SessionSettings extends Omit<MachineSessionSettings, "persona"> {
  readonly persona: Persona
}

/**
 * The settings of a Session that presents the machine itself, with no
 * Persona: the timezone and languages of its Exit IP, and whether its proxy
 * carries UDP. Xrio Browser applies them as it does a Session's with a Persona.
 */
export interface MachineSessionSettings {
  readonly persona?: never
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
 * browser's answer. Nor does a caller that stops waiting for it, as when its
 * time runs out, wait for the browser to make it: a BrowserContext the
 * browser makes after that is disposed of as soon as its answer comes,
 * however late, while the connection lasts. The caller waits for it as long
 * as for any command's answer, and fails with a `CdpTimeout` past that.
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
  // Neither waited for past the caller's own wait, so that what the caller
  // found is its answer at once, however late the browser answers either;
  // the browser's close disposes of every BrowserContext in any case.
  const dispose = ({ browserContextId }: { readonly browserContextId: Browser.BrowserContextID }) =>
    Effect.ignore(connection.send("Target.disposeBrowserContext", { browserContextId }))
  const created = yield* session === undefined
    ? acquireMade(
      "Target.createBrowserContext",
      (method, sendOptions) => connection.send(method, proxy, sendOptions),
      dispose
    )
    : acquireMade(
      "Xrio.createSessionContext",
      (method, sendOptions) =>
        connection.send(method, {
          ...(session.persona === undefined ? {} : { persona: session.persona }),
          ...proxy,
          ...(session.timezone === undefined ? {} : { timezone: session.timezone }),
          ...(session.languages === undefined ? {} : { languages: session.languages }),
          ...(session.proxyCarriesUdp === undefined ? {} : { proxyCarriesUdp: session.proxyCarriesUdp })
        }, sendOptions),
      dispose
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

/**
 * Navigates the page `params.targetId` to `params.url` through the page
 * `params.through`, whose request Xrio Browser answers itself with a redirect
 * to `params.url` before it is sent, as a link does that leads through a
 * redirecting page. It answers as `Page.navigate` does, once the navigation
 * has committed or failed, so it is sent with `options` as that command is.
 * The page must be a Session's, `params.referrer` an http or https URL, the
 * page a link that leads through a redirecting page is on, and
 * `params.through` an https URL without a fragment: an http page could be
 * upgraded to https before its request is sent, and the upgraded request
 * would not be answered. A Fetch pattern of the client's own at the Request
 * stage for `params.through` is shown that request, as for any navigation:
 * continued unchanged or with only its headers changed, Xrio Browser answers
 * it; continued with another URL, fulfilled or failed, the client's request
 * or answer stands.
 * Only Xrio Browser knows the command; any other Chrome refuses it as one it
 * lacks. See `Xrio.NavigateThroughParams`.
 */
export const navigateThrough = Effect.fn("BrowserContext.navigateThrough")(
  function*(browserContext: BrowserContext, params: Xrio.NavigateThroughParams, options?: SendOptions) {
    return yield* browserContext.connection.send("Xrio.navigateThrough", params, options)
  }
)
