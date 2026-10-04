// SPDX-License-Identifier: AGPL-3.0-only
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
}

/**
 * Creates a BrowserContext. Closing the scope disposes of it, with its pages
 * and everything they stored.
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
  const created = yield* Effect.acquireRelease(
    connection.send(
      "Target.createBrowserContext",
      options.proxyServer === undefined ? {} : { proxyServer: options.proxyServer, proxyBypassList: "<-loopback>" }
    ),
    ({ browserContextId }) => Effect.ignore(connection.send("Target.disposeBrowserContext", { browserContextId }))
  )
  const browserContext: BrowserContext = { id: created.browserContextId, connection }
  return browserContext
})
