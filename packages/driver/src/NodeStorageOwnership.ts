// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { type ChildProcess, execFile } from "node:child_process"
import * as NodeBrowserOwner from "./NodeBrowserOwner.ts"
import * as StorageOwnership from "./StorageOwnership.ts"

const root = {
  rootId: NodeBrowserOwner.OwnedRun.fields.rootId,
  rootPath: NodeBrowserOwner.OwnedRun.fields.rootPath
}
const Request = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["initialize", "check-root"]), ...root }),
  Schema.Struct({
    action: Schema.Literals([
      "create-run",
      "check-run",
      "check-completed-run",
      "remove-run",
      "acknowledge-run",
      "discard-run",
      "acknowledge-discard"
    ]),
    ...NodeBrowserOwner.OwnedRun.fields
  })
])

/** Internal native command configuration. The caller owns allocation and durable progress. */
export const CommandOptions = Schema.Struct({
  ownerPath: NodeBrowserOwner.LaunchOptions.fields.ownerPath,
  request: Request,
  timeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 })))
})

/** Configuration is invalid before any native mutation can begin. */
export class StorageOwnershipConfigurationError extends Schema.TaggedError<StorageOwnershipConfigurationError>()(
  "StorageOwnershipConfigurationError",
  { reason: Schema.String }
) {}

const decodeOptions = Schema.decodeUnknownEffect(CommandOptions, { onExcessProperty: "error" })

const retained = () =>
  new StorageOwnership.StorageOwnershipRetainedError({
    reason: "The native storage command failed or was interrupted; retain its obligation"
  })

const cancelCommand = Effect.fn("NodeStorageOwnership.cancelCommand")((child: ChildProcess) =>
  Effect.callback<void>((stopped) => {
    const closed = () => stopped(Effect.void)
    if (child.exitCode !== null || child.signalCode !== null) {
      closed()
      return Effect.void
    }
    child.once("close", closed)
    child.kill("SIGKILL")
    return Effect.sync(() => {
      child.removeListener("close", closed)
    })
  }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.void }))
)

/**
 * Execute one internal Linux storage command. Mutations may precede failure or
 * cancellation; callers retain the requested obligation until its result is
 * admitted. Acknowledgment requires prior durable caller recording of removal or discard.
 */
export const execute = Effect.fn("NodeStorageOwnership.execute")(function*(input: typeof CommandOptions.Type) {
  const options = yield* decodeOptions(input).pipe(
    Effect.mapError(() =>
      new StorageOwnershipConfigurationError({ reason: "Invalid native storage command configuration" })
    )
  )
  if (process.platform !== "linux") {
    return yield* new StorageOwnership.StorageOwnershipRetainedError({
      reason: "The native storage commands require Linux"
    })
  }
  const { request } = options
  const commandArguments = ["--storage-root", request.action, request.rootId, request.rootPath]
  if ("runId" in request) commandArguments.push(request.runId)
  const completed = yield* Effect.callback<
    { output: Uint8Array; exitCode: number },
    StorageOwnership.StorageOwnershipRetainedError
  >(
    (resume) => {
      const child = execFile(options.ownerPath, commandArguments, {
        encoding: "buffer",
        // The command opens its authority from absolute paths and needs no
        // browser environment, loader overrides or Engine credentials.
        env: {},
        timeout: options.timeoutMillis ?? 30_000,
        maxBuffer: 32_768,
        killSignal: "SIGKILL"
      }, (error, stdout) => {
        if (error !== null && (error.code !== 2 || error.killed || error.signal != null)) {
          resume(Effect.fail(retained()))
          return
        }
        resume(Effect.succeed({ output: stdout, exitCode: error === null ? 0 : 2 }))
      })
      // execFile does not forward killSignal to spawn's AbortSignal handler.
      // Keep its terminal callback and timeout intact, and cancel this exact
      // child ourselves rather than accepting abort as terminal completion.
      return cancelCommand(child)
    }
  ).pipe(Effect.catchDefect(() => Effect.fail(retained())))
  return yield* StorageOwnership.confirm(request.action, completed.output, completed.exitCode)
})
