// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a launch on Windows asks of Windows about its directory
 * (`Operations`): the creation, the moves aside, the hold and the walk that
 * removes it, and the judgment of a placeholder at its path. Each is a
 * synchronous call, or a few, through `node:ffi` (`WindowsDirectory`), which
 * holds the thread that makes it for as long as Windows takes: on a hosted
 * Windows runner, single calls took up to 3 s with its real-time scanner. So
 * they are made on a worker thread of the driver's
 * (`WindowsDirectoryWorker.ts`, `throughWorker`), and a launch waits for each
 * answer while its event loop runs. A test that acts between two of Windows'
 * calls, as another process could, has them made in its own thread instead,
 * through calls it wraps (`inThisThread`).
 */
import { Context, Effect, PlatformError, Schema } from "effect"
import { win32 } from "node:path"
import { Worker } from "node:worker_threads"
import { directoryCallsWorkerScript } from "./Scripts.ts"
import {
  createDirectory,
  disposed,
  expirePlaceholder,
  type Identity,
  identityOf,
  type OpenedEntry,
  openEntry,
  openFunctions,
  walkCalls,
  type WindowsFunctions
} from "./WindowsDirectory.ts"
import { moveWithoutReplacing } from "./WindowsMove.ts"
import { emptiedLaunchDirectory } from "./WindowsWalk.ts"

/** A call about a launch's directory on Windows could not be made, and why. */
export class WindowsCallFailed extends Schema.TaggedError<WindowsCallFailed>()("WindowsCallFailed", {
  reason: Schema.String
}) {}

/** What a launch on Windows asks of Windows about its directory, each through handles. */
export interface Operations {
  /**
   * Creates a directory in `directory`, named `prefix` and six random
   * characters, and reads its identity from the handle that created it
   * (`WindowsDirectory.createDirectory`); or says why it could not.
   */
  readonly create: (
    directory: string,
    prefix: string
  ) => Effect.Effect<
    { readonly path: string; readonly identity: Identity } | { readonly reason: string },
    WindowsCallFailed
  >
  /** Moves the entry at `from` to `to`, never replacing an entry there (`WindowsMove.moveWithoutReplacing`). */
  readonly move: (from: string, to: string) => Effect.Effect<void, PlatformError.PlatformError | WindowsCallFailed>
  /** Opens the entry at `path` as itself, with `access` beside the listing right (`WindowsDirectory.openEntry`). */
  readonly open: (path: string, access: number) => Effect.Effect<OpenedEntry, WindowsCallFailed>
  /** The identity of the entry open as `handle`; undefined where it cannot be read. */
  readonly identity: (handle: bigint) => Effect.Effect<Identity | undefined, WindowsCallFailed>
  /** Asks Windows to remove the entry open as `handle` once the handle closes; whether it agreed. */
  readonly dispose: (handle: bigint) => Effect.Effect<boolean, WindowsCallFailed>
  /** Closes `handle`. */
  readonly close: (handle: bigint) => Effect.Effect<void, WindowsCallFailed>
  /**
   * Empties the launch's directory open as `handle`, its launcher's file,
   * named `marker`, last (`WindowsWalk.emptiedLaunchDirectory`); whether it
   * did. Every handle the walk opens is closed by the time it answers.
   */
  readonly empty: (handle: bigint, marker: string) => Effect.Effect<boolean, WindowsCallFailed>
  /**
   * Removes the file at `path` if it holds `expected` alone and was last
   * written `life` milliseconds or more before `now`
   * (`WindowsDirectory.expirePlaceholder`).
   */
  readonly expire: (
    path: string,
    now: number,
    expected: string,
    life: number
  ) => Effect.Effect<void, WindowsCallFailed>
}

/** A synchronous call's failure, as a throw out of `node:ffi`, as the call's `WindowsCallFailed`. */
const synchronously = <A>(call: () => A) =>
  Effect.try({ try: call, catch: (cause) => new WindowsCallFailed({ reason: `the call failed: ${String(cause)}` }) })

/**
 * The calls made in this thread, through the functions `node:ffi` opens
 * here (`WindowsDirectory.openFunctions`), given to `wrap` once, as a test
 * wraps them to act between two of them; the worker makes them so too
 * (`WindowsDirectoryWorker.ts`).
 */
export const inThisThread = (wrap: (calls: WindowsFunctions) => WindowsFunctions): Operations => {
  let wrapped: WindowsFunctions | undefined
  const functions = Effect.suspend(() =>
    wrapped !== undefined
      ? Effect.succeed(wrapped)
      : openFunctions().pipe(
        Effect.map((opened) => (wrapped = wrap(opened))),
        Effect.mapError((error) => new WindowsCallFailed({ reason: error.reason }))
      )
  )
  const using = <A>(call: (calls: WindowsFunctions) => A) =>
    Effect.flatMap(functions, (calls) => synchronously(() => call(calls)))
  return {
    create: (directory, prefix) => using((calls) => createDirectory(calls, directory, prefix)),
    move: (from, to) => Effect.flatMap(functions, (calls) => moveWithoutReplacing(calls.MoveFileExW, from, to)),
    open: (path, access) =>
      using((calls) => openEntry(calls, Buffer.from(win32.toNamespacedPath(path), "utf16le"), access)),
    identity: (handle) => using((calls) => identityOf(calls, handle)),
    dispose: (handle) => using((calls) => disposed(calls, handle)),
    close: (handle) => using((calls) => void calls.CloseHandle(handle)),
    empty: (handle, marker) =>
      using((calls) => emptiedLaunchDirectory(walkCalls(calls), handle, Buffer.from(marker, "utf16le"))),
    expire: (path, now, expected, life) =>
      using((calls) => expirePlaceholder(calls, path, now, Buffer.from(expected), life))
  }
}

/** What the worker is asked: an operation (`Operations`) and its arguments, by a number of its asker's own. */
export type Request =
  | { readonly id: number; readonly kind: "create"; readonly directory: string; readonly prefix: string }
  | { readonly id: number; readonly kind: "move"; readonly from: string; readonly to: string }
  | { readonly id: number; readonly kind: "open"; readonly path: string; readonly access: number }
  | { readonly id: number; readonly kind: "identity"; readonly handle: bigint }
  | { readonly id: number; readonly kind: "dispose"; readonly handle: bigint }
  | { readonly id: number; readonly kind: "close"; readonly handle: bigint }
  | { readonly id: number; readonly kind: "empty"; readonly handle: bigint; readonly marker: string }
  | {
    readonly id: number
    readonly kind: "expire"
    readonly path: string
    readonly now: number
    readonly expected: string
    readonly life: number
  }

/**
 * What the worker answers, by the number of the request it answers: what the
 * operation gave, with its kind; a move's failure as the file system's,
 * which the asker makes again; or why the call failed. A message between two
 * threads of this process, copied by structured clone, which keeps every
 * value here, a handle's `bigint` among them.
 */
export type Answer =
  | Answered
  | {
    readonly id: number
    readonly moveFailure: { readonly tag: string; readonly path: string; readonly description: string }
  }
  | { readonly id: number; readonly failure: string }

/** An answer that is not a failure, with the kind of the request it answers. */
type Answered =
  | { readonly id: number; readonly kind: "create"; readonly value: Effect.Success<ReturnType<Operations["create"]>> }
  | { readonly id: number; readonly kind: "move" }
  | { readonly id: number; readonly kind: "open"; readonly value: OpenedEntry }
  | { readonly id: number; readonly kind: "identity"; readonly value: Identity | undefined }
  | { readonly id: number; readonly kind: "dispose" | "empty"; readonly value: boolean }
  | { readonly id: number; readonly kind: "close" | "expire" }

/** What `request`'s operation gives, made through `operations`, as an answer that is not a failure. */
const answered = (
  operations: Operations,
  request: Request
): Effect.Effect<Answered, PlatformError.PlatformError | WindowsCallFailed> => {
  const { id } = request
  if (request.kind === "create") {
    return Effect.map(operations.create(request.directory, request.prefix), (value) => ({ id, kind: "create", value }))
  }
  if (request.kind === "move") {
    return Effect.as(operations.move(request.from, request.to), { id, kind: "move" } as const)
  }
  if (request.kind === "open") {
    return Effect.map(operations.open(request.path, request.access), (value) => ({ id, kind: "open", value }))
  }
  if (request.kind === "identity") {
    return Effect.map(operations.identity(request.handle), (value) => ({ id, kind: "identity", value }))
  }
  if (request.kind === "dispose") {
    return Effect.map(operations.dispose(request.handle), (value) => ({ id, kind: "dispose", value }))
  }
  if (request.kind === "close") return Effect.as(operations.close(request.handle), { id, kind: "close" } as const)
  if (request.kind === "empty") {
    return Effect.map(operations.empty(request.handle, request.marker), (value) => ({ id, kind: "empty", value }))
  }
  return Effect.as(
    operations.expire(request.path, request.now, request.expected, request.life),
    { id, kind: "expire" } as const
  )
}

/** The answer to `request`, made through `operations`, as the worker gives it. */
export const answerTo = (operations: Operations, request: Request): Effect.Effect<Answer> => {
  const { id } = request
  return answered(operations, request).pipe(
    Effect.catch((error): Effect.Effect<Answer> =>
      Effect.succeed(
        error._tag === "WindowsCallFailed"
          ? { id, failure: error.reason }
          : {
            id,
            moveFailure: {
              tag: error.reason._tag,
              path: "pathOrDescriptor" in error.reason ? String(error.reason.pathOrDescriptor ?? "") : "",
              description: error.reason.description ?? error.message
            }
          }
      )
    )
  )
}

/** The file system's reason a move gave, as `PlatformError.systemError` takes it. */
const moveReason = (tag: string) => (tag === "AlreadyExists" || tag === "NotFound" ? tag : "Unknown")

/** An answer's value, wrapped so that `undefined`, an answer itself, is told from a mismatched answer. */
const some = <A>(value: A) => ({ value })

/** The value `some` wrapped. */
const unwrapped = <A>(effect: Effect.Effect<{ readonly value: A }, WindowsCallFailed>) =>
  Effect.map(effect, ({ value }) => value)

/**
 * The calls made on a worker started from `script` at the first call and
 * kept for the calls after it, each answer taken by the number its call was
 * asked under. While a call waits, the worker keeps the event loop running,
 * and otherwise it does not (`unref`). A call waits for its answer whatever
 * interrupts its caller: the walk on the worker holds handles under a
 * directory the caller holds open, which the caller closes only once the
 * walk has answered, so that no handle is ever closed under a call that
 * uses it. A worker that fails or exits fails every call waiting on it, with
 * why, and the next call starts another.
 */
export const throughWorker = (script: URL): Operations => {
  let worker: Worker | undefined
  let asked = 0
  const waiting = new Map<number, (answer: Answer | string) => void>()
  const refWhileWaited = () => {
    if (worker === undefined) return
    if (waiting.size > 0) worker.ref()
    else worker.unref()
  }
  const started = () => {
    if (worker !== undefined) return worker
    const made = new Worker(script)
    const ended = (why: string) => {
      if (worker === made) worker = undefined
      for (const [id, resume] of Array.from(waiting)) {
        waiting.delete(id)
        resume(why)
      }
    }
    made.on("message", (answer: Answer) => {
      const resume = waiting.get(answer.id)
      waiting.delete(answer.id)
      refWhileWaited()
      resume?.(answer)
    })
    made.on(
      "error",
      (error) => ended(`the worker that asks Windows about a launch's directory failed: ${error.message}`)
    )
    made.on("exit", (code) => ended(`the worker that asks Windows about a launch's directory exited with ${code}`))
    worker = made
    return made
  }
  /** Asks the worker `request`, given the number it is asked under, and gives what `taken` makes of its answer. */
  const call = <A>(
    request: (id: number) => Request,
    taken: (answer: Answered) => Effect.Effect<A, PlatformError.PlatformError | WindowsCallFailed> | undefined
  ) =>
    Effect.callback<A, PlatformError.PlatformError | WindowsCallFailed>((resume) => {
      const id = asked++
      waiting.set(id, (answer) => {
        if (typeof answer === "string") return resume(Effect.fail(new WindowsCallFailed({ reason: answer })))
        if ("failure" in answer) return resume(Effect.fail(new WindowsCallFailed({ reason: answer.failure })))
        if ("moveFailure" in answer) {
          const { tag, path, description } = answer.moveFailure
          return resume(Effect.fail(PlatformError.systemError({
            _tag: moveReason(tag),
            module: "WindowsMove",
            method: "moveWithoutReplacing",
            pathOrDescriptor: path,
            description
          })))
        }
        resume(taken(answer) ?? Effect.fail(new WindowsCallFailed({ reason: "the worker answered another call" })))
      })
      const thread = started()
      refWhileWaited()
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
      thread.postMessage(request(id))
    }).pipe(Effect.uninterruptible)
  /** `call`, for an operation that fails with `WindowsCallFailed` alone. */
  const ask = <A>(request: (id: number) => Request, taken: (answer: Answered) => A | undefined) =>
    call(request, (answer) => {
      const value = taken(answer)
      return value === undefined ? undefined : Effect.succeed(value)
    }).pipe(
      Effect.catchIf(
        (error): error is PlatformError.PlatformError => error._tag === "PlatformError",
        (error) => Effect.fail(new WindowsCallFailed({ reason: error.message }))
      )
    )
  return {
    create: (directory, prefix) =>
      unwrapped(
        ask((id) => ({ id, kind: "create", directory, prefix }), (a) => a.kind === "create" ? some(a.value) : undefined)
      ),
    move: (from, to) =>
      call((id) => ({ id, kind: "move", from, to }), (a) => a.kind === "move" ? Effect.void : undefined),
    open: (path, access) =>
      unwrapped(
        ask((id) => ({ id, kind: "open", path, access }), (a) => a.kind === "open" ? some(a.value) : undefined)
      ),
    identity: (handle) =>
      unwrapped(
        ask((id) => ({ id, kind: "identity", handle }), (a) => a.kind === "identity" ? some(a.value) : undefined)
      ),
    dispose: (handle) =>
      unwrapped(
        ask((id) => ({ id, kind: "dispose", handle }), (a) => a.kind === "dispose" ? some(a.value) : undefined)
      ),
    close: (handle) =>
      unwrapped(ask((id) => ({ id, kind: "close", handle }), (a) => a.kind === "close" ? some(undefined) : undefined)),
    empty: (handle, marker) =>
      unwrapped(
        ask((id) => ({ id, kind: "empty", handle, marker }), (a) => a.kind === "empty" ? some(a.value) : undefined)
      ),
    expire: (path, now, expected, life) =>
      unwrapped(
        ask(
          (id) => ({ id, kind: "expire", path, now, expected, life }),
          (a) => a.kind === "expire" ? some(undefined) : undefined
        )
      )
  }
}

/**
 * How a launch on Windows makes its calls about its directory: on this
 * process's worker of the driver's (`throughWorker`), unless a test gives its
 * own, as calls made in its own thread that it wraps (`inThisThread`), or a
 * worker of its own that stalls on cue.
 */
export const Calls = Context.Reference<Operations>("xrio/driver/WindowsDirectoryCalls/Calls", {
  defaultValue: () => throughWorker(directoryCallsWorkerScript)
})
