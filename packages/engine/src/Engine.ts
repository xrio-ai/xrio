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
import * as Playbook from "./Playbook.ts"
import * as Politeness from "./Politeness.ts"
import * as Relay from "./Relay.ts"
import * as SessionPool from "./SessionPool.ts"
import * as Storage from "./Storage.ts"

/** How to run the Engine. */
export interface EngineOptions {
  /** The browser Sessions run in. */
  readonly browser: SessionPool.SessionPoolOptions["browser"]
  /** The location database: a MaxMind DB file with city records, such as DB-IP Lite City. */
  readonly locationDatabase: string
  /**
   * The state directory, where the Engine keeps what it learns, such as
   * Playbooks, private to this user. Created if needed.
   */
  readonly stateDirectory: string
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
  /**
   * The Mode each pinned Site's attempts are to start in, by Site, such as
   * `{ "example.com": "headless" }`. A Site's Playbook shows it; for now every
   * attempt starts in `headless`, and nothing acts on a pin.
   */
  readonly pinnedModes?: Playbook.PinnedModesSettings
}

/**
 * Why the Engine could not start: its settings, its state, the browser, the
 * location database, or the Persona library.
 */
export type EngineUnavailable =
  | Guard.InvalidAllowEntry
  | Politeness.InvalidSiteLimits
  | Playbook.InvalidPinnedModes
  | Storage.StorageUnavailable
  | Storage.MigrationFailed
  | Relay.InvalidProxySource
  | SessionPool.CountryUnavailable
  | LocationDatabase.LocationDatabaseUnavailable
  | Browser.BrowserLaunchError
  | PersonaLibrary.PersonaLibraryError

/**
 * The Engine: its Guard, its Relay, the location database, the Session
 * Pool, which starts the browser, the politeness limits, its Storage in the
 * state directory, the Playbooks, and the Fetcher, which teaches them, wired
 * together as every interface needs them. Closing the Layer stops the
 * browser and closes the database. First, on Linux, it lowers this
 * process's core size limit to 1 byte, so that the browser and every other
 * process it starts inherit it (`CoreSizeLimit`).
 */
export const layer = (
  options: EngineOptions
): Layer.Layer<
  Fetcher.Fetcher | Playbook.Playbooks,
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
  const playbooks = Playbook.layer(options.pinnedModes).pipe(Layer.provide(Storage.layer(options.stateDirectory)))
  return Fetcher.layer.pipe(
    Layer.provide(Layer.mergeAll(pool, Content.layer, guard, Politeness.layer(options.siteLimits))),
    Layer.provideMerge(playbooks),
    Layer.provide(CoreSizeLimit.layer)
  )
}
