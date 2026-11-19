// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import type { Browser } from "@xrio/driver"
import { type FileSystem, Layer, type Path } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import * as CoreSizeLimit from "./CoreSizeLimit.ts"
import type { NameResolverUrl } from "./DnsOverHttps.ts"
import * as Fetcher from "./Fetcher.ts"
import * as Guard from "./Guard.ts"
import * as LocationDatabase from "./LocationDatabase.ts"
import type * as PersonaLibrary from "./PersonaLibrary.ts"
import * as Politeness from "./Politeness.ts"
import * as Relay from "./Relay.ts"
import * as SessionPool from "./SessionPool.ts"

/** How to run the Engine. */
export interface EngineOptions {
  /** The browser Sessions run in. */
  readonly browser: SessionPool.SessionPoolOptions["browser"]
  /** The location database: a MaxMind DB file with city records, such as DB-IP Lite City. */
  readonly locationDatabase: string
  /** Where Sessions leave from; Direct, from this machine's own address, without one. */
  readonly proxySource?: SessionPool.ProxySource
  /** The IP echo endpoint; the default one if not given. */
  readonly echoEndpoint?: string
  /**
   * The DNS-over-HTTPS server that the Relay asks, through the Proxy Source,
   * for the addresses of a name request. Without one, such a request gets no
   * address through a Proxy Source.
   */
  readonly nameResolver?: NameResolverUrl
  /** Destinations on a private network that the Guard lets through. */
  readonly allow: ReadonlyArray<string>
  /**
   * How hard the Engine may load each Site, across all its Sessions; each
   * limit left out takes its default, as `Politeness.SiteLimits` gives it.
   */
  readonly siteLimits?: Politeness.SiteLimitsSettings
}

/** Why the Engine could not start: its settings, the browser, the location database, or the Persona library. */
export type EngineUnavailable =
  | Guard.InvalidAllowEntry
  | Politeness.InvalidSiteLimits
  | Relay.InvalidProxySource
  | SessionPool.CountryUnavailable
  | LocationDatabase.LocationDatabaseUnavailable
  | Browser.BrowserLaunchError
  | PersonaLibrary.PersonaLibraryError

/**
 * The Engine: its Guard, its Relay, the location database, the Session
 * Pool, which starts the browser, the politeness limits, and the Fetcher,
 * wired together as every interface needs them. Closing the Layer stops the
 * browser. First, on Linux, it lowers this process's core size limit to 1
 * byte, so that the browser and every other process it starts inherit it
 * (`CoreSizeLimit`).
 */
export const layer = (
  options: EngineOptions
): Layer.Layer<
  Fetcher.Fetcher,
  EngineUnavailable,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> => {
  const guard = Guard.layer({ allow: options.allow })
  const pool = SessionPool.layer({
    browser: options.browser,
    ...(options.proxySource === undefined ? {} : { proxySource: options.proxySource }),
    ...(options.echoEndpoint === undefined ? {} : { echoEndpoint: options.echoEndpoint })
  }).pipe(
    Layer.provide(Layer.mergeAll(
      Relay.layer(options.nameResolver === undefined ? {} : { nameResolver: options.nameResolver }).pipe(
        Layer.provide(guard)
      ),
      LocationDatabase.layer(options.locationDatabase),
      Content.layer
    ))
  )
  return Fetcher.layer.pipe(
    Layer.provide(Layer.mergeAll(pool, Content.layer, guard, Politeness.layer(options.siteLimits))),
    Layer.provide(CoreSizeLimit.layer)
  )
}
