// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, type CdpError, Connection, PipeTransport, StorageOwnership } from "@xrio/driver"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Cause, Effect, Exit, Schema, type Scope } from "effect"
import * as StorageState from "./StorageState.ts"

const milliseconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))
const screenSize = Schema.Int.check(Schema.isGreaterThan(0))

/** Internal Linux Browser configuration. Payload paths are constructed by its owner. */
export const Options = Schema.Struct({
  ownerPath: NodeBrowserOwner.LaunchOptions.fields.ownerPath,
  browser: Schema.Struct({
    executablePath: NodeBrowserOwner.LaunchOptions.fields.executablePath,
    headless: Schema.Boolean,
    screen: Schema.Struct({ width: screenSize, height: screenSize }),
    webRtcPolicy: Schema.Literals(["default", "disable_non_proxied_udp"]),
    environment: NodeBrowserOwner.LaunchOptions.fields.environment
  }),
  startTimeoutMillis: Schema.optionalKey(milliseconds),
  closeTimeoutMillis: Schema.optionalKey(milliseconds),
  retirementTimeoutMillis: Schema.optionalKey(milliseconds)
})

/** Invalid configuration was refused before native allocation or a Run reservation. */
export class BrowserRunConfigurationError extends Schema.TaggedError<BrowserRunConfigurationError>()(
  "BrowserRunConfigurationError",
  { reason: Schema.String }
) {}

/** Cleanup is incomplete. The durable Run obligation remains the recovery entry. */
export class BrowserRunRetainedError extends Schema.TaggedError<BrowserRunRetainedError>()("BrowserRunRetainedError", {
  run: NodeBrowserOwner.OwnedRun,
  phase: Schema.Literals(["unstarted", "writers", "removal"]),
  reason: Schema.String,
  errorTag: Schema.String
}) {}

/** Observed graceful close request, separate from native writer and storage completion. */
export const Close = Schema.Union([
  Schema.TaggedStruct("Requested", {}),
  Schema.TaggedStruct("Unavailable", {
    errorTag: Schema.Literals(["CdpConnectionClosed", "CdpProtocolError", "CdpTimeout"])
  })
])

/** A callback value returned only after admitted native retirement and durable resolution. */
export interface Result<A> {
  readonly value: A
  readonly browserStatus: number
  readonly close: typeof Close.Type
}

/** Configuration, allocation, connection and retained lifetime failures. */
export type BrowserRunError =
  | BrowserRunConfigurationError
  | BrowserRunRetainedError
  | StorageState.StorageStateUnavailable
  | StorageOwnership.StorageOwnershipRetainedError
  | NodeStorageOwnership.StorageOwnershipConfigurationError
  | NodeBrowserOwner.BrowserOwnerLaunchError
  | NodeBrowserOwner.BrowserOwnerRetainedError
  | CdpError

/**
 * Allocate and use one real Browser under durable ownership. The callback's
 * scope closes before retirement. Profile deletion requires native checked
 * completed-browser removal or positive unstarted discard. Failed creation uses
 * recorded discard; failed owner acquisition tries removal, then discard only
 * for a still-pending launch refused by native removal. Cancellation and combined
 * work/cleanup failures remain observable.
 */
export const use: <A, E, R>(
  input: typeof Options.Type,
  operation: (browser: Browser.Browser) => Effect.Effect<A, E, R>
) => Effect.Effect<Result<A>, BrowserRunError | E, StorageState.StorageState | Exclude<R, Scope.Scope>> = Effect.fn(
  "BrowserRun.use"
)(function*<A, E, R>(
  input: typeof Options.Type,
  operation: (browser: Browser.Browser) => Effect.Effect<A, E, R>
) {
  const options = yield* Schema.decodeUnknownEffect(Options, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new BrowserRunConfigurationError({ reason: "Invalid owned Browser configuration" }))
  )
  if (process.platform !== "linux") {
    return yield* new BrowserRunConfigurationError({ reason: "Owned Browser lifetime requires Linux" })
  }
  const state = yield* StorageState.StorageState
  const { closeTimeoutMillis = 5_000, retirementTimeoutMillis = 10_000, startTimeoutMillis = 30_000 } = options
  return yield* Effect.scoped(Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      yield* restore(NodeStorageOwnership.execute({
        ownerPath: options.ownerPath,
        request: { ...state.root, action: "initialize" }
      }))
      const run = yield* state.reserve()
      let launchRequested = false
      let owner: NodeBrowserOwner.BrowserOwnerProcess | undefined
      let browser: Browser.Browser | undefined
      const work = yield* Effect.exit(restore(Effect.gen(function*() {
        yield* NodeStorageOwnership.execute({ ownerPath: options.ownerPath, request: { ...run, action: "create-run" } })
        // Reservation and launch intent commit before their respective native
        // mutations. No scoped filesystem finalizer can delete this payload.
        yield* Effect.uninterruptible(
          state.requestLaunch(run.runId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                launchRequested = true
              })
            )
          )
        )
        owner = yield* NodeBrowserOwner.launch({
          ownerPath: options.ownerPath,
          executablePath: options.browser.executablePath,
          arguments: Browser.switches(options.browser, `${run.rootPath}/${run.runId}/profile`),
          environment: options.browser.environment,
          readyTimeoutMillis: startTimeoutMillis,
          ownedRun: run
        })
        const connection = yield* Connection.make(yield* PipeTransport.make(owner))
        const version = yield* connection.send("Browser.getVersion", {}, { timeout: startTimeoutMillis })
        browser = { connection, version }
        return yield* Effect.scoped(operation(browser))
      })))
      if (Exit.isFailure(work) && owner === undefined) {
        const resolve = !launchRequested
          ? state.discard(run.runId, options.ownerPath)
          : state.retire(run.runId, options.ownerPath).pipe(
            Effect.asVoid,
            Effect.catchTag("StorageOwnershipRetainedError", (failure) =>
              Effect.gen(function*() {
                // A lost handoff can follow real writer admission. Only native
                // positive discard can resolve an intent with no completion;
                // recorded removal must keep its own acknowledgment family.
                const current = yield* state.get(run.runId)
                return yield* current?.phase === "LaunchRequested"
                  ? state.discard(run.runId, options.ownerPath)
                  : Effect.fail(failure)
              }))
          )
        const resolved = yield* Effect.exit(
          resolve.pipe(
            Effect.mapError((error) =>
              new BrowserRunRetainedError({
                run,
                phase: launchRequested ? "removal" : "unstarted",
                reason: "The storage obligation after failed owner acquisition remains unresolved",
                errorTag: error._tag
              })
            )
          )
        )
        return yield* Effect.failCause(
          Exit.isFailure(resolved) ? Cause.combine(work.cause, resolved.cause) : work.cause
        )
      }
      const cleanup = yield* Effect.exit(Effect.gen(function*() {
        if (!launchRequested) {
          return yield* new BrowserRunRetainedError({
            run,
            phase: "unstarted",
            reason: "The retained allocation has no native completion authority",
            errorTag: "UnstartedRun"
          })
        }
        let close: typeof Close.Type = { _tag: "Unavailable", errorTag: "CdpConnectionClosed" }
        if (browser !== undefined) {
          const requested = yield* browser.connection.send("Browser.close", {}, { timeout: closeTimeoutMillis }).pipe(
            Effect.result
          )
          close = requested._tag === "Success"
            ? { _tag: "Requested" }
            : { _tag: "Unavailable", errorTag: requested.failure._tag }
        }
        if (owner !== undefined) {
          const activeOwner = owner
          const completion = close?._tag === "Requested"
            ? activeOwner.completion.pipe(Effect.timeoutOrElse({
              duration: closeTimeoutMillis,
              orElse: () => activeOwner.retire(retirementTimeoutMillis)
            }))
            : activeOwner.retire(retirementTimeoutMillis)
          yield* completion.pipe(Effect.mapError((error) =>
            new BrowserRunRetainedError({
              run,
              phase: "writers",
              reason: "Native writer shutdown is unproven",
              errorTag: error._tag
            })
          ))
        }
        const browserStatus = yield* state.retire(run.runId, options.ownerPath).pipe(
          Effect.mapError((error) =>
            new BrowserRunRetainedError({
              run,
              phase: "removal",
              reason: "The durable storage obligation remains unresolved",
              errorTag: error._tag
            })
          )
        )
        return { browserStatus, close }
      }))
      if (Exit.isFailure(work)) {
        return yield* Effect.failCause(Exit.isFailure(cleanup) ? Cause.combine(work.cause, cleanup.cause) : work.cause)
      }
      if (Exit.isFailure(cleanup)) return yield* Effect.failCause(cleanup.cause)
      return {
        value: work.value,
        browserStatus: cleanup.value.browserStatus,
        close: cleanup.value.close
      } satisfies Result<A>
    })
  ))
})
