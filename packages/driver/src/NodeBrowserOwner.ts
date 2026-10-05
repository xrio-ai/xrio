// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeSink from "@effect/platform-node/NodeSink"
import * as NodeStream from "@effect/platform-node/NodeStream"
import { Deferred, Effect, Exit, Ref, Schema, Sink, Stream } from "effect"
import { spawn } from "node:child_process"
import { Socket } from "node:net"
import { environmentFrom } from "./Browser.ts"
import * as BrowserOwner from "./BrowserOwner.ts"

const argument = Schema.String.check(Schema.makeFilter((value) => !value.includes("\0")))
const absolutePath = argument.check(Schema.makeFilter((value) => value.startsWith("/")))
const storageIdentity = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/))
const storageRootPath = absolutePath.check(
  Schema.makeFilter((value) => new TextEncoder().encode(value).length <= 4_096),
  Schema.makeFilter((value) =>
    value.slice(1).split("/").every((component) => component !== "" && component !== "." && component !== "..")
  )
)

/** A preallocated native Run. The allocator supplies fresh identities and a private root. */
export const OwnedRun = Schema.Struct({
  rootId: storageIdentity,
  rootPath: storageRootPath,
  runId: storageIdentity
})

const milliseconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_600_000 }))

/** Internal Node launch configuration for the unprivileged Linux owner. */
export const LaunchOptions = Schema.Struct({
  ownerPath: absolutePath,
  executablePath: absolutePath,
  arguments: Schema.Array(argument),
  environment: Schema.Record(
    argument.check(Schema.makeFilter((value) => value.length > 0 && !value.includes("="))),
    argument
  ),
  readyTimeoutMillis: Schema.optionalKey(milliseconds),
  ownedRun: Schema.optionalKey(OwnedRun)
})

/** A launch failed before a native owner was successfully spawned. */
export class BrowserOwnerLaunchError extends Schema.TaggedError<BrowserOwnerLaunchError>()("BrowserOwnerLaunchError", {
  message: Schema.String
}) {}

/** Writer shutdown is unproven; retain storage and its ownership obligation. */
export class BrowserOwnerRetainedError extends Schema.TaggedError<BrowserOwnerRetainedError>()(
  "BrowserOwnerRetainedError",
  { ownerPid: Schema.Int, message: Schema.String }
) {}

/** A private browser pipe failed independently of the ancestry barrier. */
export class BrowserOwnerPipeError extends Schema.TaggedError<BrowserOwnerPipeError>()("BrowserOwnerPipeError", {
  message: Schema.String
}) {}

/** The native barrier and root wait status from this exact owned helper. */
export interface Completion {
  readonly browserPid: number
  readonly browserStatus: number
}

/**
 * Private CDP pipes and a repeatable completion wait. Scope close requests
 * retirement but never kills the helper. PIDs are diagnostic, not deletion proof.
 */
export interface BrowserOwnerProcess {
  readonly ownerPid: number
  readonly browserPid: number
  readonly commands: Sink.Sink<void, Uint8Array, never, BrowserOwnerPipeError>
  readonly events: Stream.Stream<Uint8Array, BrowserOwnerPipeError>
  readonly stderrTail: Effect.Effect<string>
  readonly completion: Effect.Effect<Completion, BrowserOwnerRetainedError>
  /** Request retirement and bound only this caller's wait, preserving the monitor. */
  readonly retire: (timeoutMillis: number) => Effect.Effect<Completion, BrowserOwnerRetainedError>
}

const decodeOptions = Schema.decodeUnknownEffect(LaunchOptions, { onExcessProperty: "error" })
const decodePipes = Schema.decodeUnknownEffect(Schema.Struct({
  commands: Schema.instanceOf(Socket),
  events: Schema.instanceOf(Socket),
  control: Schema.instanceOf(Socket),
  reports: Schema.instanceOf(Socket),
  stderr: Schema.instanceOf(Socket)
}))
const decodeTimeout = Schema.decodeUnknownEffect(milliseconds)
const pipeError = (error: unknown) =>
  new BrowserOwnerPipeError({ message: error instanceof Error ? error.message : "The private pipe failed" })
const maximumStderrBytes = 32_768

/**
 * Launch the real native owner with private descriptors and a filtered browser
 * environment. Its report/terminal monitor outlives the caller's scope. This
 * allocates or removes no directory. With `ownedRun`, native admission opens
 * authority capabilities and publishes the matching durable completion receipt.
 * Live completion alone never authorizes deletion; checked removal is separate.
 */
export const launch = Effect.fn("NodeBrowserOwner.launch")(function*(input: typeof LaunchOptions.Type) {
  const options = yield* decodeOptions(input).pipe(
    Effect.mapError(() => new BrowserOwnerLaunchError({ message: "Invalid native owner launch configuration" }))
  )
  if (process.platform !== "linux") {
    return yield* new BrowserOwnerLaunchError({ message: "The native browser owner requires Linux" })
  }
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const spawned = yield* Deferred.make<number, BrowserOwnerLaunchError>()
      const terminal = yield* Deferred.make<number, BrowserOwnerPipeError>()
      const ready = yield* Deferred.make<number, BrowserOwnerRetainedError>()
      const completed = yield* Deferred.make<Completion, BrowserOwnerRetainedError>()
      const recentStderr = yield* Ref.make(new Uint8Array())
      const child = yield* Effect.try({
        try: () => {
          const ownership = options.ownedRun === undefined
            ? []
            : ["--owned-run", options.ownedRun.rootId, options.ownedRun.rootPath, options.ownedRun.runId]
          const helper = spawn(options.ownerPath, [...ownership, options.executablePath, ...options.arguments], {
            env: environmentFrom(options.environment),
            detached: true,
            stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "pipe", "pipe"]
          })
          helper.once("spawn", () => {
            if (helper.pid !== undefined) Deferred.doneUnsafe(spawned, Exit.succeed(helper.pid))
          })
          helper.on("error", () => {
            Deferred.doneUnsafe(
              spawned,
              Exit.fail(new BrowserOwnerLaunchError({ message: "Could not spawn the native owner" }))
            )
            Deferred.doneUnsafe(
              terminal,
              Exit.fail(new BrowserOwnerPipeError({ message: "The native owner process failed" }))
            )
          })
          helper.once("exit", (code, signal) => {
            Deferred.doneUnsafe(
              terminal,
              code === null
                ? Exit.fail(new BrowserOwnerPipeError({ message: `The native owner died from ${signal}` }))
                : Exit.succeed(code)
            )
          })
          // A pipe can fail between readers/writes, including acquisition.
          for (const pipe of helper.stdio) if (pipe instanceof Socket) pipe.on("error", () => {})
          return helper
        },
        catch: () => new BrowserOwnerLaunchError({ message: "Could not spawn the native owner" })
      })
      const descriptors = Array.from(child.stdio)
      let retiring = false
      let waiters = 0
      const releaseReferences = () => {
        if (!retiring || waiters !== 0) return
        child.unref()
        for (const pipe of descriptors) if (pipe instanceof Socket) pipe.unref()
      }
      const requestStop = Effect.fn("NodeBrowserOwner.requestStop")(() =>
        Effect.sync(() => {
          if (retiring) return
          retiring = true
          // EOF is the owner's retirement request. Never signal or kill it.
          descriptors[5]?.destroy()
          descriptors[3]?.destroy()
          descriptors[4]?.destroy()
          releaseReferences()
        })
      )
      // Register retirement before a caller can interrupt acquisition.
      yield* Effect.addFinalizer(requestStop)
      const ownerPid = yield* Deferred.await(spawned)
      const retained = (message: string) => new BrowserOwnerRetainedError({ ownerPid, message })
      const pipes = yield* decodePipes({
        commands: descriptors[3],
        events: descriptors[4],
        control: descriptors[5],
        reports: descriptors[6],
        stderr: child.stderr
      }).pipe(
        Effect.mapError(() => retained("The native owner did not supply all private pipes")),
        Effect.onError(requestStop)
      )
      yield* NodeStream.fromReadable({ evaluate: () => pipes.stderr, onError: pipeError }).pipe(
        Stream.runForEach(
          Effect.fn("NodeBrowserOwner.retainStderr")((bytes) =>
            Ref.update(recentStderr, (previous) => {
              const tail = bytes.subarray(Math.max(0, bytes.length - maximumStderrBytes))
              const prefix = previous.subarray(Math.max(0, previous.length + tail.length - maximumStderrBytes))
              const result = new Uint8Array(prefix.length + tail.length)
              result.set(prefix)
              result.set(tail, prefix.length)
              return result
            })
          )
        ),
        Effect.ignore,
        Effect.interruptible,
        Effect.forkDetach
      )
      yield* BrowserOwner.confirmCompletion(
        NodeStream.fromReadable({ evaluate: () => pipes.reports, onError: pipeError }),
        Deferred.await(terminal),
        Effect.fn("NodeBrowserOwner.ready")((browserPid) => Deferred.succeed(ready, browserPid).pipe(Effect.asVoid))
      ).pipe(
        Effect.mapError((error) => retained(error._tag === "BrowserOwnerPipeError" ? error.message : error.reason)),
        Effect.catchDefect(() =>
          Effect.fail(retained("The owner monitor failed unexpectedly; writer shutdown is unproven"))
        ),
        Effect.onError(requestStop),
        Effect.exit,
        Effect.flatMap((result) =>
          Effect.gen(function*() {
            yield* Deferred.done(completed, result)
            if (Exit.isFailure(result)) yield* Deferred.failCause(ready, result.cause)
          })
        ),
        Effect.interruptible,
        Effect.forkDetach
      )
      const browserPid = yield* restore(
        Deferred.await(ready).pipe(
          Effect.timeoutOrElse({
            duration: options.readyTimeoutMillis ?? 30_000,
            orElse: () => Effect.fail(retained("The native owner readiness wait expired; writer shutdown is unproven"))
          }),
          Effect.onError(requestStop)
        )
      )
      // A pending Promise alone cannot keep Node alive. Each active waiter
      // keeps its observation alive, without keeping a cancelled caller alive.
      const completion = Effect.acquireUseRelease(
        Effect.sync(() => {
          waiters++
          child.ref()
          for (const pipe of descriptors) if (pipe instanceof Socket) pipe.ref()
        }),
        () => Deferred.await(completed),
        () =>
          Effect.sync(() => {
            waiters--
            releaseReferences()
          })
      )
      const owner: BrowserOwnerProcess = {
        ownerPid,
        browserPid,
        commands: NodeSink.fromWritable({ evaluate: () => pipes.commands, onError: pipeError, endOnDone: false }),
        events: NodeStream.fromReadable({ evaluate: () => pipes.events, onError: pipeError }),
        stderrTail: Ref.get(recentStderr).pipe(Effect.map((bytes) => new TextDecoder().decode(bytes))),
        completion,
        retire: Effect.fn("NodeBrowserOwner.retire")(function*(timeoutMillis) {
          const duration = yield* decodeTimeout(timeoutMillis).pipe(
            Effect.mapError(() => retained("Invalid retirement wait; writer shutdown is unproven"))
          )
          yield* requestStop()
          return yield* completion.pipe(Effect.timeoutOrElse({
            duration,
            orElse: () => Effect.fail(retained("The retirement wait expired; writer shutdown is unproven"))
          }))
        })
      }
      return owner
    })
  )
})
