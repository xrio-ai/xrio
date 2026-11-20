// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeWorker from "@effect/platform-node/NodeWorker"
import type { ResolvedMode } from "@xrio/contract"
import { type Context, Duration, Effect, Latch, Layer, Schedule, Scope, Semaphore } from "effect"
import { RpcClient, type RpcClientError } from "effect/rpc"
import { type ChildProcess, fork } from "node:child_process"
import { UnreadableContent } from "./Errors.ts"
import type { FormatOptions, RenderedPage, RenderOptions, Source } from "./Reading.ts"
import { ContentRpcs } from "./Rpcs.ts"
import type { PageSignals } from "./Signals.ts"

/** How many worker processes read pages, and the heap each may take. */
export interface WorkersOptions {
  /** How many worker processes read pages at once, at least 1. */
  readonly size: number
  /**
   * The JavaScript heap each worker may take, in megabytes; by default, the
   * one Node gives a process. A page that runs a worker out of it fails.
   */
  readonly heapMb?: number | undefined
}

/** A page a worker inspected, which renders from the parse that worker holds. */
interface WorkerInspected {
  readonly signals: PageSignals
  readonly render: (options: FormatOptions) => Effect.Effect<RenderedPage, UnreadableContent>
}

/** Pages read in worker processes, as `Reading.ts` reads them in the calling one. */
interface Workers {
  readonly inspect: (
    source: Source,
    mode: ResolvedMode
  ) => Effect.Effect<WorkerInspected, UnreadableContent, Scope.Scope>
  readonly render: (source: Source, options: RenderOptions) => Effect.Effect<RenderedPage, UnreadableContent>
  /**
   * Whether a call made now would wait: the worker it would go to is not
   * answering (not started, starting, or starting again after it ended), or
   * has a call in hand. The call itself chooses its worker again, so this is
   * what the pool expects, not a promise.
   */
  readonly wouldWait: () => boolean
}

/** How a worker's process last ended: by its own exit code, or by a signal. */
interface Ended {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

/** How a process ended, in words: "with SIGKILL", "with code 1". */
const endedWith = (ended: Ended): string => ended.signal === null ? `with code ${ended.code}` : `with ${ended.signal}`

/**
 * What a call fails with when its worker failed: it stopped, or its heap ran
 * out, most likely on the page itself, which V8 ends a process for with
 * `SIGABRT`. Only the call that worker was running fails, and the worker
 * starts again for the calls that follow.
 */
const workerFailed = (error: RpcClientError.RpcClientError, ended: Ended | undefined): UnreadableContent =>
  new UnreadableContent({
    reason: ended?.signal === "SIGABRT"
      ? "reading the page took more memory than its worker has"
      : ended === undefined
      ? `the worker reading the page failed: ${error.reason.message}`
      : `the worker reading the page ended ${endedWith(ended)}`
  })

/**
 * Starts the worker process that `Worker.ts` runs. It is a process of its
 * own, not a thread, so that a page that runs it out of memory ends it alone:
 * V8 can end a whole process when a thread's heap runs out. It is given
 * nothing of the Engine's: an empty environment, so no credential, proxy
 * setting or other variable reaches it, and no standard streams, so it
 * writes nothing to the command's output; it receives only the pages it
 * reads, and answers through its channel to the Engine, which carries
 * values as structured clones. `heapMb` caps its JavaScript heap.
 */
const startProcess = (options: WorkersOptions): ChildProcess =>
  fork(new URL("./Worker.ts", import.meta.url), [], {
    env: {},
    execArgv: options.heapMb === undefined ? [] : [`--max-old-space-size=${options.heapMb}`],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  })

/** Ends `child` at once, and waits until it has exited. */
const kill = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", () => resolve())
    child.kill("SIGKILL")
  })

// How long a read waits for its worker to start and answer, the first time
// or after the worker was ended: it loads the reading code, which takes a
// fraction of a second on an idle machine.
const startTimeout = Duration.seconds(30)

/**
 * One worker process, with its own client, so that a call can go to the
 * worker that holds its page. The warning for an exit of its own goes
 * through `services`, the pool's, whichever call first needed the worker;
 * the line `end` logs, through the context of the read that was cut short.
 */
const startWorker = Effect.fnUntraced(function*(
  options: WorkersOptions,
  services: Context.Context<never>
) {
  const scope = yield* Effect.scope
  // The process now running, which the client starts again after it ends,
  // how the last one ended, and the processes the pool itself ends, as `end`
  // and the pool's close do, each marked before it is killed.
  let child: ChildProcess | undefined
  let ended: Ended | undefined
  const endedByThePool = new WeakSet<ChildProcess>()
  // Open while the worker runs, closed until it first answers and again from
  // when it ends until the next process answers, so that no read is sent to a
  // process that is not running.
  const running = yield* Latch.make(false)
  // Whether `running` is open, for the pool to read without waiting.
  let answering = false
  const stop = Effect.andThen(running.close, Effect.sync(() => void (answering = false)))
  // Filled in once the client exists: the call every running worker answers.
  let answered: Effect.Effect<unknown> = Effect.void
  // An exit the pool did not cause is logged, since a worker writes nothing
  // of its own anywhere: the system ending it, a page that ran it out of
  // memory, or a worker that cannot start and is started again each second.
  const exitedOnItsOwn = (exit: Ended) =>
    Effect.logWarning("A worker reading pages ended, and starts again").pipe(
      Effect.annotateLogs({ ended: endedWith(exit) }),
      Effect.andThen(stop),
      Effect.andThen(Effect.suspend(() => answered)),
      Effect.runForkWith(services)
    )
  const spawn = () => {
    const started = startProcess(options)
    started.once("exit", (code, signal) => {
      ended = { code, signal }
      if (!endedByThePool.has(started)) exitedOnItsOwn(ended)
    })
    child = started
    return started
  }
  /** Ends the process now running, if one is: true when it did. */
  const endRunning = Effect.suspend(() => {
    const current = child
    if (current === undefined || current.exitCode !== null || current.signalCode !== null) {
      return Effect.succeed(false)
    }
    endedByThePool.add(current)
    return Effect.as(Effect.promise(() => kill(current)), true)
  })
  // Built into the caller's scope, so that the worker lives as long as the pool.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolWorker({ size: 1 }).pipe(Layer.provide(NodeWorker.layer(spawn)))
  ).pipe(
    Effect.mapError((error) =>
      new UnreadableContent({ reason: `the worker to read the page could not start: ${error.message}` })
    )
  )
  // Closed first, at once: a worker holds nothing to keep, and one closed while
  // it starts may miss the request to close and keep the pool waiting for it.
  yield* Effect.addFinalizer(() => Effect.asVoid(endRunning))
  const client = yield* RpcClient.make(ContentRpcs).pipe(Effect.provideContext(protocol))
  // Letting go of a page never held: a call every running worker answers,
  // asked until one does, by one fiber at a time, so that a worker that
  // cannot start, and ends each second, gathers no more of them.
  let waiting = false
  answered = Effect.suspend(() => {
    if (waiting) return Effect.void
    waiting = true
    return client.Release({ page: -1 }).pipe(
      Effect.retry(Schedule.spaced(Duration.millis(100))),
      Effect.andThen(running.open),
      Effect.andThen(Effect.sync(() => void (answering = true))),
      Effect.ensuring(Effect.sync(() => void (waiting = false))),
      Effect.forkIn(scope),
      Effect.asVoid
    )
  })
  yield* answered
  return {
    client,
    /** How the worker's last process ended, if one has. */
    ended: () => ended,
    /** Whether the worker's process now running has answered. */
    answering: () => answering,
    // One page at a time, so that the page being read is always the call
    // that holds this, which `end` may then stop with its worker.
    reading: yield* Semaphore.make(1),
    running,
    /**
     * Ends the process now running, and whatever it is reading with it, and
     * holds the reads that follow until the client has started it again and
     * it answers. A process that has ended already, which the client is
     * starting again, is left to that.
     */
    end: Effect.gen(function*() {
      yield* stop
      const endedOne = yield* endRunning
      yield* Effect.annotateCurrentSpan("content.ended", endedOne)
      if (endedOne) yield* Effect.logInfo("A page's reading was cut short, so its worker is ended and starts again")
      yield* answered
    }).pipe(Effect.withSpan("Content.endWorker"))
  }
})

/**
 * Starts up to `options.size` worker processes that read pages, for as long
 * as the scope stays open. Each starts when a page first needs it, the first
 * at once without being waited for, so that the Engine's start waits for
 * none, and a pool that reads one page at a time runs one process. Each call
 * goes to the worker with the fewest calls in hand, but a render of an
 * inspected page, which goes to the worker that holds its parse: the page is
 * parsed once for both. A worker reads one page at a time, so that one whose
 * heap runs out fails only the page it was reading, and a read cut short, as
 * by its Fetch's time running out, ends the worker with it, since nothing
 * else can stop that work. A worker that failed or was ended starts again
 * about a second later, and the calls for it wait meanwhile; the parses it
 * held are lost with it, and their pages are parsed again when they are
 * rendered.
 */
export const make = Effect.fn("Content.workers")(function*(options: WorkersOptions) {
  const scope = yield* Effect.scope
  const services = yield* Effect.context()
  type Started = Effect.Success<ReturnType<typeof startWorker>>
  /** A worker's place in the pool: its start, once and for all, the worker once started, and its calls in hand. */
  interface Slot {
    readonly started: Effect.Effect<Started, UnreadableContent>
    readonly worker: () => Started | undefined
    calls: number
  }
  const slots = yield* Effect.forEach(Array.from({ length: Math.max(1, options.size) }), () =>
    Effect.gen(function*() {
      let worker: Started | undefined
      const started = yield* Effect.cached(
        startWorker(options, services).pipe(
          Scope.provide(scope),
          Effect.tap((startedWorker) => Effect.sync(() => void (worker = startedWorker)))
        )
      )
      const slot: Slot = { started, worker: () => worker, calls: 0 }
      return slot
    }))
  yield* slots[0]?.started.pipe(Effect.ignore, Effect.forkIn(scope)) ?? Effect.void
  // The pool numbers the pages it holds, so that no two workers ever hold the
  // same number: a render that reached the wrong worker would parse its page
  // again rather than take another page's parse.
  let pages = 0
  /**
   * Runs `call` on the worker of the slot `choose` picks, started if need be,
   * counting it on that slot from when it is chosen, in the same step, so
   * that calls made together spread across the workers. A worker that failed
   * under the call fails it with `UnreadableContent`, and so does a defect
   * from across the boundary, such as an answer that could not be encoded:
   * either is that worker's failure, and fails only this call.
   */
  const callOn = <A, R>(
    choose: () => Slot,
    call: (worker: Started, slot: Slot) => Effect.Effect<A, UnreadableContent | RpcClientError.RpcClientError, R>
  ): Effect.Effect<A, UnreadableContent, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const slot = choose()
        slot.calls++
        return slot
      }),
      (slot) =>
        Effect.flatMap(slot.started, (worker) =>
          call(worker, slot).pipe(
            Effect.catchTag("RpcClientError", (error) => Effect.fail(workerFailed(error, worker.ended()))),
            Effect.catchDefect((defect) =>
              Effect.fail(
                new UnreadableContent({
                  reason: `the worker reading the page failed: ${
                    defect instanceof Error ? defect.message : String(defect)
                  }`
                })
              )
            )
          )),
      (slot) => Effect.sync(() => void slot.calls--)
    )
  // Ties go to the first, so that a quiet Engine keeps using the same worker.
  const leastBusy = () => slots.reduce((least, slot) => slot.calls < least.calls ? slot : least)

  /**
   * Reads a page on `worker`, one at a time. A read cut short, as by its
   * Fetch running out of time, ends the worker with it: the work cannot be
   * stopped otherwise, and would keep the worker from the pages after it.
   * The worker starts again a second later, without the parses it held.
   */
  const read = <A, E, R>(worker: Started, call: Effect.Effect<A, E | UnreadableContent, R>) =>
    worker.reading.withPermit(
      Effect.andThen(
        worker.running.await.pipe(
          Effect.timeoutOrElse({
            duration: startTimeout,
            orElse: () => {
              const last = worker.ended()
              const lastEnded = last === undefined ? "" : `; it last ended ${endedWith(last)}`
              return Effect.fail(
                new UnreadableContent({ reason: `the worker to read the page did not start in time${lastEnded}` })
              )
            }
          })
        ),
        call.pipe(Effect.onInterrupt(() => worker.end))
      )
    )

  const render = (source: Source, renderOptions: RenderOptions) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.Render({ source, options: renderOptions })))

  const inspect = (source: Source, mode: ResolvedMode) =>
    callOn(leastBusy, (worker, slot) =>
      Effect.gen(function*() {
        const page = pages++
        let rendered = false
        // A render takes the parse, so a page once rendered needs no letting go.
        // One not rendered is let go when the scope closes, without waiting
        // for the worker, which reads its messages in order and may be
        // reading another page meanwhile: the finalizer is added before the
        // inspection is sent, so that one cut short leaves nothing held.
        yield* Effect.addFinalizer(() =>
          rendered
            ? Effect.void
            : worker.client.Release({ page }).pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid)
        )
        const signals = yield* read(worker, worker.client.Inspect({ page, source, mode }))
        const inspected: WorkerInspected = {
          signals,
          render: (formats) =>
            callOn(() => slot, (owner) =>
              read(owner, owner.client.Render({ page, source, options: { ...formats, mode } })).pipe(
                Effect.tap(() => Effect.sync(() => void (rendered = true)))
              ))
        }
        return inspected
      }))

  const pool: Workers = {
    inspect,
    render,
    wouldWait: () => {
      const slot = leastBusy()
      return slot.calls > 0 || slot.worker()?.answering() !== true
    }
  }
  return pool
})
