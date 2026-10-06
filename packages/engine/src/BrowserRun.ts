// SPDX-License-Identifier: AGPL-3.0-only
import { Browser, type CdpError, Connection, PipeTransport, StorageOwnership } from "@xrio/driver"
import * as NodeBrowserOwner from "@xrio/driver/NodeBrowserOwner"
import * as NodeStorageOwnership from "@xrio/driver/NodeStorageOwnership"
import { Cause, Effect, Exit, Fiber, Schema, Scope } from "effect"
import * as StorageState from "./StorageState.ts"

const milliseconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))
const workMilliseconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 }))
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
  /** Native Run creation, launch, CDP readiness and callback budget; cleanup is joined afterward. */
  workTimeoutMillis: Schema.optionalKey(workMilliseconds),
  startTimeoutMillis: Schema.optionalKey(milliseconds),
  closeTimeoutMillis: Schema.optionalKey(milliseconds),
  retirementTimeoutMillis: Schema.optionalKey(milliseconds)
})

/** Invalid configuration was refused before native allocation or a Run reservation. */
export class BrowserRunConfigurationError extends Schema.TaggedError<BrowserRunConfigurationError>()(
  "BrowserRunConfigurationError",
  { reason: Schema.String }
) {}

/** The reserved Run's work exceeded its budget. Cleanup is joined before this failure returns. */
export class BrowserRunWorkTimeoutError extends Schema.TaggedError<BrowserRunWorkTimeoutError>()(
  "BrowserRunWorkTimeoutError",
  { run: NodeBrowserOwner.OwnedRun, timeoutMillis: workMilliseconds }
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
  | BrowserRunWorkTimeoutError
  | BrowserRunRetainedError
  | StorageState.StorageStateUnavailable
  | StorageOwnership.StorageOwnershipRetainedError
  | NodeStorageOwnership.StorageOwnershipConfigurationError
  | NodeBrowserOwner.BrowserOwnerLaunchError
  | NodeBrowserOwner.BrowserOwnerRetainedError
  | CdpError

const withinWorkBudget = Effect.fn("BrowserRun.withinWorkBudget")(function*<A, E, R>(
  operation: Effect.Effect<A, E, R>,
  run: typeof NodeBrowserOwner.OwnedRun.Type,
  timeoutMillis: number
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const running = yield* Effect.forkChild(restore(operation))
      const deadline = yield* Effect.forkChild(restore(Effect.sleep(timeoutMillis)))
      // Race only the wait. Joining the owned work separately preserves release
      // defects that the generic timeout helper drops when interrupting its loser.
      const waited = yield* Effect.exit(restore(Effect.raceFirst(
        Fiber.await(running),
        Fiber.await(deadline).pipe(Effect.andThen(new BrowserRunWorkTimeoutError({ run, timeoutMillis })))
      )))
      yield* Fiber.interrupt(deadline)
      if (Exit.isSuccess(waited)) return yield* waited.value
      yield* Fiber.interrupt(running)
      const stopped = yield* Fiber.await(running)
      return yield* Effect.failCause(
        Exit.isFailure(stopped)
          ? Cause.combine(
            waited.cause,
            Cause.fromReasons(stopped.cause.reasons.filter((reason) => !Cause.isInterruptReason(reason)))
          )
          : waited.cause
      )
    })
  )
})

/**
 * Allocate and use one real Browser under durable ownership. The callback's
 * scope closes before retirement. Profile deletion requires native checked
 * completed-browser removal or positive unstarted discard. Failed creation uses
 * recorded discard; failed owner acquisition tries removal, then discard only
 * for a still-pending launch refused by native removal. Cancellation and combined
 * work/cleanup failures remain observable. An optional work budget starts after
 * native Root initialization and durable reservation. It bounds Run creation,
 * launch, CDP readiness and the callback, excluding joined scoped release and
 * native cleanup. It is not an end-to-end wall-clock limit.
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
      yield* restore(
        NodeStorageOwnership.execute({
          ownerPath: options.ownerPath,
          request: { ...state.root, action: "initialize" }
        }).pipe(state.withNativeAdmission)
      )
      const run = yield* state.reserve()
      let launchRequested = false
      let owner: NodeBrowserOwner.BrowserOwnerProcess | undefined
      let browser: Browser.Browser | undefined
      const callbackScope = yield* Scope.make()
      const perform = Effect.gen(function*() {
        owner = yield* state.withNativeAdmission(Effect.gen(function*() {
          yield* NodeStorageOwnership.execute({
            ownerPath: options.ownerPath,
            request: { ...run, action: "create-run" }
          })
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
          return yield* NodeBrowserOwner.launch({
            ownerPath: options.ownerPath,
            executablePath: options.browser.executablePath,
            arguments: Browser.switches(options.browser, `${run.rootPath}/${run.runId}/profile`),
            environment: options.browser.environment,
            readyTimeoutMillis: startTimeoutMillis,
            ownedRun: run
          })
        }))
        const connection = yield* Connection.make(yield* PipeTransport.make(owner))
        const version = yield* connection.send("Browser.getVersion", {}, { timeout: startTimeoutMillis })
        browser = { connection, version }
        return yield* operation(browser).pipe(Effect.provideService(Scope.Scope, callbackScope))
      })
      const workTimeoutMillis = options.workTimeoutMillis
      const worked = yield* Effect.exit(restore(
        workTimeoutMillis === undefined
          ? perform
          : withinWorkBudget(perform, run, workTimeoutMillis)
      ))
      const released = yield* Effect.exit(Scope.close(callbackScope, worked))
      const work = Exit.isFailure(released)
        ? Exit.failCause(Exit.isFailure(worked) ? Cause.combine(worked.cause, released.cause) : released.cause)
        : worked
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
