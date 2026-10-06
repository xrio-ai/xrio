// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import type { Browser } from "@xrio/driver"
import { Effect, type FileSystem, Layer, Schema, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import type * as BrowserRun from "./BrowserRun.ts"
import * as Fetcher from "./Fetcher.ts"
import * as Guard from "./Guard.ts"
import * as LocationDatabase from "./LocationDatabase.ts"
import * as Relay from "./Relay.ts"
import * as SessionPool from "./SessionPool.ts"
import * as StorageRecovery from "./StorageRecovery.ts"
import type * as StorageState from "./StorageState.ts"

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
  /** Destinations on a private network that the Guard lets through. */
  readonly allow: ReadonlyArray<string>
}

/** Why the Engine could not start: its settings, the browser, or the location database. */
export type EngineUnavailable =
  | Guard.InvalidAllowEntry
  | Relay.InvalidProxySource
  | SessionPool.CountryUnavailable
  | LocationDatabase.LocationDatabaseUnavailable
  | Browser.BrowserLaunchError

/**
 * The Engine: its Guard, its Relay, the location database,
 * the Session Pool, which starts the browser, and the Fetcher, wired together
 * as every interface needs them. Closing the Layer stops the browser.
 */
export const layer = (
  options: EngineOptions
): Layer.Layer<
  Fetcher.Fetcher,
  EngineUnavailable,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> => {
  const guard = Guard.layer({ allow: options.allow })
  const pool = SessionPool.layer({
    browser: options.browser,
    ...(options.proxySource === undefined ? {} : { proxySource: options.proxySource }),
    ...(options.echoEndpoint === undefined ? {} : { echoEndpoint: options.echoEndpoint })
  }).pipe(
    Layer.provide(Layer.mergeAll(
      Relay.layer().pipe(Layer.provide(guard)),
      LocationDatabase.layer(options.locationDatabase),
      Content.layer
    ))
  )
  return Fetcher.layer.pipe(Layer.provide(Layer.mergeAll(pool, Content.layer, guard)))
}

/** Internal Linux Engine configuration with durable Browser ownership. State is supplied at the edge. */
export const OwnedOptions = Schema.Struct({
  ...SessionPool.OwnedOptions.fields,
  locationDatabase: Schema.String,
  allow: Schema.Array(Schema.String)
})

/** Invalid owned Engine configuration was refused before recovery or Browser allocation. */
export class EngineConfigurationError extends Schema.TaggedError<EngineConfigurationError>()(
  "EngineConfigurationError",
  { reason: Schema.String }
) {}

/** Startup recovery retained ownership obligations, so this Engine admitted no new Browser. */
export class EngineRecoveryRetainedError extends Schema.TaggedError<EngineRecoveryRetainedError>()(
  "EngineRecoveryRetainedError",
  { outcomes: Schema.Array(StorageRecovery.Outcome).check(Schema.isMaxLength(10_000)) }
) {}

/** Configuration, supporting services, startup recovery or owned Browser lifetime failure. */
export type OwnedEngineError =
  | EngineConfigurationError
  | EngineRecoveryRetainedError
  | Guard.InvalidAllowEntry
  | LocationDatabase.LocationDatabaseUnavailable
  | SessionPool.OwnedSessionPoolError
  | StorageRecovery.StorageRecoveryError

/** Callback result after joined Browser cleanup, with actual startup recovery observations. */
export interface OwnedResult<A> extends BrowserRun.Result<A> {
  /** Observations from the known State/Root recovery snapshot before this Browser was allocated. */
  readonly recovery: ReadonlyArray<typeof StorageRecovery.Outcome.Type>
}

/**
 * Run actual Fetcher operations under durable Browser ownership. Configuration
 * and supporting services are admitted before known-Root recovery. Any retained
 * snapshot observation prevents a new Browser allocation. The callback's Fetcher
 * is valid only within its scope; all operations must join before it returns.
 * The value returns only after native Browser retirement and checked removal.
 * Default Engine construction and individual Session disk cleanup are unchanged.
 */
export const use: <A, E, R>(
  input: typeof OwnedOptions.Type,
  operation: (fetcher: Fetcher.Fetcher["Service"]) => Effect.Effect<A, E, R>
) => Effect.Effect<
  OwnedResult<A>,
  OwnedEngineError | E,
  FileSystem.FileSystem | StorageState.StorageState | Exclude<R, Scope.Scope>
> = Effect.fn("Engine.use")(function*<A, E, R>(
  input: typeof OwnedOptions.Type,
  operation: (fetcher: Fetcher.Fetcher["Service"]) => Effect.Effect<A, E, R>
) {
  const { options, poolOptions, services } = yield* prepareOwned(input)
  return yield* Effect.gen(function*() {
    const recovery = yield* recover(options.ownerPath)
    const result = yield* SessionPool.use(poolOptions, (pool) =>
      Effect.gen(function*() {
        const fetcher = yield* Fetcher.make().pipe(Effect.provideService(SessionPool.SessionPool, pool))
        return yield* operation(fetcher)
      }))
    return { ...result, recovery } satisfies OwnedResult<A>
  }).pipe(Effect.provide(services))
})

const prepareOwned = Effect.fn("Engine.prepareOwned")(function*(input: typeof OwnedOptions.Type) {
  const options = yield* Schema.decodeUnknownEffect(OwnedOptions, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new EngineConfigurationError({ reason: "Invalid owned Engine configuration" }))
  )
  if (options.proxySource !== undefined) yield* SessionPool.routeFor(options.proxySource, "check", undefined)
  const { locationDatabase, allow, ...poolOptions } = options
  const guard = Guard.layer({ allow })
  const services = Layer.mergeAll(
    guard,
    Relay.layer().pipe(Layer.provide(guard)),
    LocationDatabase.layer(locationDatabase),
    Content.layer
  )
  return { options, poolOptions, services }
})

const recover = Effect.fn("Engine.recover")(function*(ownerPath: string) {
  const recovery = yield* StorageRecovery.run({ ownerPath: ownerPath })
  // Uncertain prior ownership is a startup failure, not permission for a fresh allocation.
  if (recovery.some((outcome) => outcome._tag === "Retained")) {
    return yield* new EngineRecoveryRetainedError({ outcomes: recovery })
  }
  return recovery
})

/** Engine callback result with startup observations; each Fetch carries its own native completion. */
export interface FreshResult<A> {
  /** Value after all callback work and its scope have joined. */
  readonly value: A
  /** Known State/Root recovery observations before the callback was admitted. */
  readonly recovery: ReadonlyArray<typeof StorageRecovery.Outcome.Type>
}

/**
 * Run actual Fetches with one owned Browser process per Fresh Session. Supporting
 * services and retained startup recovery are admitted before the callback. Each
 * Fetch and diagnostic returns its own joined native completion; no shared Browser
 * is allocated for the Engine callback. All operations must join before callback
 * return, and its Fetcher cannot escape the supplied State and services' lifetime.
 * The optional work timeout bounds each operation independently, not this callback.
 */
export const useFresh: <A, E, R>(
  input: typeof OwnedOptions.Type,
  operation: (fetcher: Fetcher.OwnedFetcher["Service"]) => Effect.Effect<A, E, R>
) => Effect.Effect<
  FreshResult<A>,
  OwnedEngineError | E,
  FileSystem.FileSystem | StorageState.StorageState | Exclude<R, Scope.Scope>
> = Effect.fn("Engine.useFresh")(function*<A, E, R>(
  input: typeof OwnedOptions.Type,
  operation: (fetcher: Fetcher.OwnedFetcher["Service"]) => Effect.Effect<A, E, R>
) {
  const { options, poolOptions, services } = yield* prepareOwned(input)
  return yield* Effect.scoped(Effect.gen(function*() {
    const recovery = yield* recover(options.ownerPath)
    const fetcher = yield* Fetcher.makeOwned(poolOptions)
    const value = yield* operation(fetcher)
    return { value, recovery } satisfies FreshResult<A>
  })).pipe(Effect.provide(services))
})
