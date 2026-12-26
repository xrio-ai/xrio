// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeWorker from "@effect/platform-node/NodeWorker"
import {
  Clock,
  type Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Latch,
  Layer,
  Schedule,
  Scope,
  Semaphore
} from "effect"
import { RpcClient, RpcClientError } from "effect/rpc"
import { type ChildProcess, spawn as spawnProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { ResolvedMode } from "xrio-contract"
import type { CheckedFormats, Completeness, MeasuredRead } from "./Completeness.ts"
import type {
  CoverageAsked,
  CoverageRead,
  DocumentBody,
  DocumentInputsRead,
  LookInputsAsked,
  LookInputsRead,
  Mark,
  MarkInputsAsked,
  MarkInputsRead
} from "./CompleteReadText.ts"
import type { Drawn } from "./Drawn.ts"
import { PageTooLarge, type ReadFailure, UnreadableContent, UnreadablePdf } from "./Errors.ts"
import { workerScript } from "./Files.ts"
import { budgetPassed } from "./MemoryBudget.ts"
import type { FormatOptions, RenderedPage, RenderOptions, Source } from "./Reading.ts"
import { ContentRpcs } from "./Rpcs.ts"
import type { PageSignals } from "./Signals.ts"

/** How many worker processes read pages, and the memory each may take. */
export interface WorkersOptions {
  /** How many worker processes read pages at once, at least 1. */
  readonly size: number
  /**
   * The JavaScript heap each worker may take, in megabytes; by default, as
   * much as `memoryMiB` when it is given, and otherwise the one Node gives a
   * process. A page that runs a worker out of it fails.
   */
  readonly heapMb?: number | undefined
  /**
   * The resident memory each worker may take, in mebibytes, the buffers
   * outside its heap included; unbounded unless given. A thread of the
   * worker's own reads it every 10 ms and ends the worker past it, and on
   * Linux the system refuses it writable memory past it and a margin
   * (`startProcess`). A read that runs a worker past it fails. The watch is
   * sampled: a worker can pass the budget by what it takes in one interval,
   * or while the watch waits for a processor, before it is ended.
   */
  readonly memoryMiB?: number | undefined
  /** Whether the first worker starts with the pool, rather than when a page first needs it: true unless given. */
  readonly startFirst?: boolean | undefined
  /**
   * Runs as each worker's cleanup begins, as the pool closes, before the
   * worker is ended, told whether the pool had said by then that it is
   * closing: for a test that holds the cleanup, to see what the pool's calls
   * do meanwhile.
   */
  readonly beforeCleanup?: ((closing: boolean) => Effect.Effect<void>) | undefined
  /**
   * Runs as each worker's process first answers, given its process ID,
   * before the pool takes it for one that answers, and holds that until it
   * ends: for a test that holds a reader's start, to see where the pool's
   * calls go meanwhile. A process that ended while it was held is not taken
   * for one that answers; the one that takes its place runs this in turn.
   */
  readonly beforeAnswering?: ((processId: number | undefined) => Effect.Effect<void>) | undefined
}

/** A page a worker inspected, which renders from the parse that worker holds. */
interface WorkerInspected {
  readonly signals: PageSignals
  /** Renders the page, told what the browser drew of it, where it is given (`RenderOptions.drawn`). */
  readonly render: (options: FormatOptions, drawn: Drawn | undefined) => Effect.Effect<RenderedPage, ReadFailure>
}

/** Pages read in worker processes, as `Reading.ts` reads them in the calling one, and PDFs as `PdfReading.ts` reads them. */
interface Workers {
  readonly inspect: (
    source: Source,
    mode: ResolvedMode,
    scriptsRan: boolean
  ) => Effect.Effect<WorkerInspected, ReadFailure, Scope.Scope>
  readonly render: (
    source: Source,
    options: RenderOptions
  ) => Effect.Effect<RenderedPage, ReadFailure>
  /** Whether a page's Formats are complete, as `Completeness.completenessOf` checks them. */
  readonly checkCompleteness: (
    source: Source,
    formats: CheckedFormats
  ) => Effect.Effect<Completeness, ReadFailure>
  /** A page's Formats as `Completeness.measuredReadOf` reads them. */
  readonly measureRead: (
    source: Source,
    formats: CheckedFormats
  ) => Effect.Effect<MeasuredRead, ReadFailure>
  /** The inputs of the complete reads' score read from a document's text, as `CompleteReadText.documentInputsRead` reads them. */
  readonly readDocumentInputs: (body: DocumentBody, markdown: string) => Effect.Effect<DocumentInputsRead, ReadFailure>
  /** The inputs of the complete reads' score read from a DOM read's text, as `CompleteReadText.markInputsRead` reads them. */
  readonly readMarkInputs: (mark: Mark, asked: MarkInputsAsked) => Effect.Effect<MarkInputsRead, ReadFailure>
  /** What a second look reads of its HTML read's text, as `CompleteReadText.lookInputsRead` reads it. */
  readonly readLookInputs: (asked: LookInputsAsked) => Effect.Effect<LookInputsRead, ReadFailure>
  /** How much of a browser's read an early read holds, as `CompleteReadText.coverageRead` reads it. */
  readonly readCoverage: (asked: CoverageAsked) => Effect.Effect<CoverageRead, ReadFailure>
  /**
   * A PDF's text as an HTML document, as `PdfReading.readPdfText` reads it.
   * A PDF that runs its worker out of memory, its heap or its budget, is
   * `UnreadablePdf`, too large.
   */
  readonly readPdf: (body: Uint8Array) => Effect.Effect<string, UnreadablePdf | UnreadableContent>
  /**
   * Whether a call made now would wait: the worker it would go to is not
   * answering (not started, starting, or starting again after it ended), or
   * has a call in hand. The call itself chooses its worker again, so this is
   * what the pool expects, not a promise.
   */
  readonly wouldWait: () => boolean
}

/**
 * How a worker's process last ended: by its own exit code, or by a signal;
 * and whether it ran out of memory, as it said on its standard error.
 */
interface Ended {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly outOfMemory: boolean
}

/**
 * The lines a process that ran out of memory leaves on its standard error,
 * each at a line's start: its watch's (`budgetPassed`), and V8's and Node's
 * as they end a process whose heap ran out (`FATAL ERROR: ... JavaScript heap
 * out of memory`), or that could not get memory outside it (`# Fatal process
 * out of memory`, `std::bad_alloc`). A worker writes nothing else there but
 * Node's own warnings: the PDF reader leaves pdf.js silent.
 */
const outOfMemoryLine = new RegExp(
  `^(${budgetPassed}|FATAL ERROR: .*out of memory|# Fatal process out of memory|terminate called after throwing an instance of 'std::bad_alloc')`,
  "m"
)

// How much of a worker's standard error is kept as the next piece comes, so
// that a line split between two pieces is still read whole: more than any
// of `outOfMemoryLine`'s lines.
const errorOverlap = 512

// How long the pool waits, after a worker ended, for the rest of what it
// wrote on its standard error, which can come after its end does.
const errorWait = Duration.seconds(1)

/** How a process ended, in words: "with SIGKILL", "with code 1". */
const endedWith = (ended: Ended): string => ended.signal === null ? `with code ${ended.code}` : `with ${ended.signal}`

/**
 * Whether a worker that ended under a call, rather than by the pool, ran out
 * of memory, most likely on what it was reading: it said so as it ended
 * (`outOfMemoryLine`), whatever the signal. An end that says nothing of
 * memory, such as a `SIGKILL` or `SIGABRT` from outside, is no sign of what
 * it read. The pool ends a worker only with a call cut short, which has no
 * answer to give.
 */
const ranOutOfMemory = (ended: Ended | undefined): ended is Ended => ended?.outOfMemory === true

/**
 * What a call fails with when its worker failed: it stopped, or it ran out
 * of memory (`ranOutOfMemory`). Only the call that worker was running fails,
 * and the worker starts again for the calls that follow.
 */
const workerFailed = (error: RpcClientError.RpcClientError, ended: Ended | undefined): UnreadableContent =>
  new UnreadableContent({
    reason: ranOutOfMemory(ended)
      ? "reading the page took more memory than its worker has"
      : ended === undefined
      ? `the worker reading the page failed: ${error.reason.message}`
      : `the worker reading the page ended ${endedWith(ended)}`
  })

/** A call's failure for a pool that closed before a worker read its page. */
const closedError = () => new UnreadableContent({ reason: "the workers closed before the page could be read" })

/** What a call fails with for a defect from across the boundary, such as an answer that could not be encoded. */
const defectFailed = (defect: unknown): UnreadableContent =>
  new UnreadableContent({
    reason: `the worker reading the page failed: ${defect instanceof Error ? defect.message : String(defect)}`
  })

/**
 * Linux's limit on the writable memory of a worker with a budget of
 * `memoryMiB`, in KiB. Writable memory counts a buffer as it is made, before
 * it is filled, and a reader that grows a buffer holds the old one and the
 * new one, twice as large, so the limit allows twice the budget; and, past
 * that, what a worker counts before it reads anything: 1.1 GB, on Linux with
 * Node 26, almost all of it V8's ranges for compiled code, one for each of
 * its two threads, writable and unused.
 */
const writableLimitKiB = (memoryMiB: number) => (2 * memoryMiB + 1536) * 1024

/**
 * The command that starts a worker process running `script`, `Worker.ts`
 * unless given, as `startProcess` starts it: Node, with a heap of `heapMb`,
 * given its budget as its one argument, started by the shell when it is to
 * start under limits of its own (`ulimit`, an extension of POSIX that dash,
 * bash and BusyBox's shell all have):
 *
 * - On Linux, given `memoryMiB`, a limit on its writable memory
 *   (`writableLimitKiB`, `RLIMIT_DATA`), so that memory the watch did not see
 *   in time is refused: the watch reads resident memory every 10 ms, and a
 *   process can take more between two reads. A lower limit the Engine was
 *   started under is kept. The watch comes first, as pdf.js, refused memory,
 *   returns a page whose text it could not read as though it had none, which
 *   the PDF reader then reports as too large (`PdfReading.ts`).
 * - Elsewhere but Windows, no core file: a worker that crashes would leave
 *   the pages it held on disk. On Linux the Engine lowers its own core size
 *   limit, which its workers inherit, to 1 byte rather than 0, since some
 *   crash collectors do not heed 0.
 *
 * On every system but Linux the watch alone bounds a worker: macOS refuses
 * every limit on a process's memory, and leaves out of its resident size the
 * memory it has compressed, so there a worker can take more than its budget
 * while memory is short.
 */
export const workerCommand = (
  options: WorkersOptions,
  script: URL = workerScript
): { readonly file: string; readonly args: ReadonlyArray<string> } => {
  const heapMb = options.heapMb ?? options.memoryMiB
  const node = [
    ...(heapMb === undefined ? [] : [`--max-old-space-size=${heapMb}`]),
    fileURLToPath(script),
    ...(options.memoryMiB === undefined ? [] : [String(options.memoryMiB * 1024 * 1024)])
  ]
  const limits = process.platform === "linux"
    ? options.memoryMiB === undefined ? [] : [lowered("d", writableLimitKiB(options.memoryMiB))]
    : process.platform === "win32"
    ? []
    : ["ulimit -c 0"]
  return limits.length === 0
    ? { file: process.execPath, args: node }
    : { file: "/bin/sh", args: ["-c", `${limits.join("; ")}; exec "$@"`, "sh", process.execPath, ...node] }
}

/**
 * A shell command that lowers the limit `ulimit -<flag>` sets to `value`,
 * soft and hard, unless its soft limit is already lower.
 */
const lowered = (flag: string, value: number) =>
  `soft=$(ulimit -S -${flag}); if [ "$soft" = unlimited ] || [ "$soft" -gt ${value} ]; then ulimit -${flag} ${value} || exit; fi`

/**
 * Starts the worker process that runs `script`, `Worker.ts` unless a test
 * gives another (`workerCommand`). It is a process of its own, not a thread,
 * so that a page that runs it out of memory ends it alone: V8 can end a
 * whole process when a thread's heap runs out. It is given nothing of the
 * Engine's: an empty environment, so no credential, proxy setting or other
 * variable reaches it, and no standard streams, so it writes nothing to the
 * command's output; it receives only the pages it reads, and answers through
 * its channel to the Engine, which carries values as structured clones. On
 * Windows it is started with no console window: Node is a console program,
 * and Windows gives one started otherwise by an Engine that has no console,
 * as one a client starts in the background, a window of its own, which would
 * stay open on the user's desktop for as long as the worker runs.
 */
export const startProcess = (options: WorkersOptions, script: URL = workerScript): ChildProcess => {
  const { args, file } = workerCommand(options, script)
  return spawnProcess(file, args, {
    env: {},
    serialization: "advanced",
    // Its standard error to the pool, which keeps its last lines and passes nothing on.
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true
  })
}

/** Whether `child` has ended, as Node knows. */
const hasEnded = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

/** Ends `child` at once, and waits until it has exited. */
const kill = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (hasEnded(child)) return resolve()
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
  services: Context.Context<never>,
  closing: () => boolean = () => false
) {
  const scope = yield* Effect.scope
  // The process now running, which the client starts again after it ends,
  // how the last one ended, and the processes the pool itself ends, as `end`
  // and the pool's close do, each marked before it is killed.
  let child: ChildProcess | undefined
  let ended: Ended | undefined
  // The pages whose parses the process now running holds, by their numbers,
  // which go with it when it ends.
  const holding = new Set<number>()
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
  const exitedOnItsOwn = (exit: Ended, processId: number | undefined) =>
    Effect.logWarning("A worker reading pages ended, and starts again").pipe(
      Effect.annotateLogs({ ended: endedWith(exit), processId }),
      Effect.andThen(stop),
      Effect.andThen(Effect.suspend(() => answered)),
      Effect.runForkWith(services)
    )
  // When all the process now running wrote on its standard error has come.
  let errorsDone: Promise<void> = Promise.resolve()
  const spawn = () => {
    const started = startProcess(options)
    // Whether this process said it ran out of memory, read as its standard error comes.
    let outOfMemory = false
    let kept = ""
    started.stderr?.setEncoding("utf8")
    started.stderr?.on("data", (text: string) => {
      const read = kept + text
      if (outOfMemoryLine.test(read)) outOfMemory = true
      kept = read.slice(-errorOverlap)
    })
    errorsDone = new Promise((resolve) => started.once("close", () => resolve()))
    started.once("exit", (code, signal) => {
      ended = { code, signal, outOfMemory }
      holding.clear()
      if (!endedByThePool.has(started)) exitedOnItsOwn(ended, started.pid)
    })
    started.once("close", (code, signal) => {
      ended = { code, signal, outOfMemory }
    })
    child = started
    return started
  }
  /** Ends the process now running, if one is: true when it did. */
  const endRunning = Effect.suspend(() => {
    const current = child
    if (current === undefined || hasEnded(current)) {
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
  // Added last, so run first, before the client's own cleanup, which ends the calls it has in hand.
  const beforeCleanup = options.beforeCleanup
  if (beforeCleanup !== undefined) yield* Effect.addFinalizer(() => Effect.suspend(() => beforeCleanup(closing())))
  // Letting go of a page never held: a call every running worker answers,
  // asked until one does, by one fiber at a time, so that a worker that
  // cannot start, and ends each second, gathers no more of them. The process
  // that answered is taken for one that answers only if it still runs once
  // `beforeAnswering` has let it on. If it ended meanwhile, its end started no
  // ask of its own, since this one was still waiting, so this one asks again,
  // and the process that takes its place answers and runs `beforeAnswering`
  // in turn. The process a reply is taken as is the one that was running as
  // the ask was sent (`askOnce`). The check, taking the process for one that
  // answers, and the end of the ask are one step, with no yield between, so
  // that an end cannot come between them and find the ask still going.
  let waiting = false
  // Whether `process`, the one that was running when an ask was sent, is
  // still the one running, and has not ended: a reply is taken as its only
  // then, since a process that ended and the one that took its place could
  // otherwise be taken one for the other.
  const stillRunning = (process: ChildProcess | undefined): process is ChildProcess =>
    process !== undefined && process === child && !hasEnded(process)
  // One ask, giving the process that was running as it was sent.
  const askOnce = Effect.suspend(() => {
    const asked = child
    return Effect.as(client.Release({ page: -1 }), asked)
  })
  const askedUntilAnswered: Effect.Effect<void, RpcClientError.RpcClientError> = askOnce.pipe(
    Effect.retry(Schedule.spaced(Duration.millis(100))),
    Effect.andThen((asked) => {
      if (!stillRunning(asked)) return askedUntilAnswered
      return (options.beforeAnswering?.(asked.pid) ?? Effect.void).pipe(
        Effect.andThen(Effect.suspend(() => {
          if (!stillRunning(asked)) return askedUntilAnswered
          // The ask ended, and the process taken for one that answers, before the reads waiting for it run.
          answering = true
          waiting = false
          running.openUnsafe()
          return Effect.void
        }))
      )
    })
  )
  answered = Effect.suspend(() => {
    if (waiting) return Effect.void
    waiting = true
    return askedUntilAnswered.pipe(
      // A successful ask ends itself, above; only a failed or cut-short one is ended here, so that an ask
      // that ended cannot end the one an end started after it.
      Effect.onError(() => Effect.sync(() => void (waiting = false))),
      Effect.forkIn(scope),
      Effect.asVoid
    )
  })
  yield* answered
  return {
    client,
    holding,
    /**
     * How the worker's last process ended, if one has, once all it wrote on
     * its standard error has come, or `errorWait` has passed.
     */
    ended: Effect.promise(() => errorsDone).pipe(
      Effect.timeoutOption(errorWait),
      Effect.andThen(Effect.sync(() => ended))
    ),
    /** How the worker's last process ended, if one has, as far as is known now. */
    endedNow: () => ended,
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
 * Starts up to `options.size` worker processes that read pages, or PDFs, for
 * as long as the scope stays open. Each starts when a read first needs it,
 * the first at once without being waited for unless `options.startFirst` is
 * false, so that the Engine's start waits for none, and a pool that reads
 * one page at a time runs one process. A PDF goes to the first worker free. Each call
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
  // The workers, started when a read first needs one, live in a scope of
  // their own, which the pool closes as it closes, in one finalizer, once it
  // has marked itself closing: so no worker's cleanup, which may take a
  // while, begins before every call waiting for a worker has been told,
  // whatever order the caller's scope runs its finalizers in.
  const scope = yield* Scope.make()
  let closing = false
  const closed = yield* Deferred.make<void>()
  yield* Effect.addFinalizer((exit) =>
    Effect.sync(() => void (closing = true)).pipe(
      Effect.andThen(Deferred.succeed(closed, undefined)),
      Effect.andThen(Scope.close(scope, exit))
    )
  )
  const services = yield* Effect.context()
  type Started = Effect.Success<ReturnType<typeof startWorker>>
  /** A worker's place in the pool: its start, once and for all, the worker once started, and its calls in hand. */
  interface Slot {
    readonly started: Effect.Effect<Started, UnreadableContent>
    readonly worker: () => Started | undefined
    /** Whether its worker's start has begun and not yet ended. */
    readonly starting: () => boolean
    calls: number
  }
  const slots = yield* Effect.forEach(Array.from({ length: Math.max(1, options.size) }), () =>
    Effect.gen(function*() {
      let worker: Started | undefined
      // Started once, in the pool's scope and on a fiber of its own, which
      // each call joins: a call cut short while the worker starts leaves it
      // starting for the next, rather than leave its process to the pool and
      // have the next call start another. The first call marks it begun and
      // forks it in one step that cannot be cut short, and every call joins
      // that fiber, so that one the pool's closing ends before it ran ends
      // their waits too; only the join can be cut short.
      const forked = yield* Deferred.make<Fiber.Fiber<Started, UnreadableContent>>()
      let begun = false
      // The start's fiber once forked; it has ended once it has an exit,
      // however it ended, though the pool's closing ended it before it ran.
      let startFiber: Fiber.Fiber<Started, UnreadableContent> | undefined
      const start = startWorker(options, services, () => closing).pipe(
        Scope.provide(scope),
        Effect.tap((startedWorker) => Effect.sync(() => void (worker = startedWorker))),
        Effect.forkIn(scope),
        Effect.tap((fiber) =>
          Effect.andThen(
            Effect.sync(() => {
              startFiber = fiber
            }),
            Deferred.succeed(forked, fiber)
          )
        )
      )
      const started = Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (begun) return restore(Effect.flatMap(Deferred.await(forked), Fiber.join))
          begun = true
          return Effect.flatMap(start, (fiber) => restore(Fiber.join(fiber)))
        })
      )
      const slot: Slot = {
        started,
        worker: () => worker,
        starting: () => begun && startFiber?.pollUnsafe() === undefined,
        calls: 0
      }
      return slot
    }))
  if (options.startFirst !== false) yield* slots[0]?.started.pipe(Effect.ignore, Effect.forkIn(scope)) ?? Effect.void
  // The pool numbers the pages it holds, so that no two workers ever hold the
  // same number: a render that reached the wrong worker would parse its page
  // again rather than take another page's parse.
  let pages = 0
  /**
   * Runs `use` on the worker of the slot `pick` gives, started if need be,
   * counting it on that slot in the same step as it is picked, so that calls
   * made together spread across the workers, and none takes a worker another
   * has picked meanwhile. While `pick` gives none, it is asked again every
   * 10 ms, until the pool closes, which fails the call with
   * `UnreadableContent`. Only those pauses, and `use`, can be cut short, so
   * that a wait ends at once, while a worker picked is always let go.
   */
  // `closing` and `closed`, above, so that no call goes on waiting for a
  // worker the pool closes, whether to pick one or for the one it picked to
  // answer.
  // A wait for a worker, ended by the pool's closing, which fails it.
  const unlessClosed = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
    Effect.raceFirst(wait, Effect.andThen(Deferred.await(closed), Effect.fail(closedError())))
  const onSlot = <A, E, R>(
    pick: () => Slot | undefined,
    use: (worker: Started, slot: Slot) => Effect.Effect<A, E, R>
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        for (;;) {
          if (closing) return yield* closedError()
          const slot = pick()
          if (slot !== undefined) {
            slot.calls++
            return yield* restore(Effect.flatMap(unlessClosed(slot.started), (worker) => use(worker, slot))).pipe(
              Effect.ensuring(Effect.sync(() => void slot.calls--))
            )
          }
          yield* restore(Effect.sleep(Duration.millis(10)))
        }
      })
    )

  /**
   * Runs `call` on the worker of the slot `choose` picks, as `onSlot` runs
   * it. A worker that failed under the call fails it with
   * `UnreadableContent`, and so does a defect from across the boundary, such
   * as an answer that could not be encoded: either is that worker's failure,
   * and fails only this call.
   */
  const callOn = <A, R>(
    choose: () => Slot,
    call: (worker: Started, slot: Slot) => Effect.Effect<A, ReadFailure | RpcClientError.RpcClientError, R>
  ): Effect.Effect<A, ReadFailure, R> =>
    onSlot(choose, (worker, slot) =>
      call(worker, slot).pipe(
        Effect.catchTag(
          "RpcClientError",
          (error) => Effect.flatMap(worker.ended, (ended) => Effect.fail(workerFailed(error, ended)))
        ),
        Effect.catchDefect((defect) => Effect.fail(defectFailed(defect)))
      ))
  // Ties go to the first, so that a quiet Engine keeps using the same worker.
  const leastBusy = () => slots.reduce((least, slot) => slot.calls < least.calls ? slot : least)
  // A worker with nothing in hand that answers, or that has not yet started
  // and starts now: not one whose start a call cut short has left going,
  // which a call waits for as for any worker not answering.
  const findFree = () => {
    const free = slots.filter((slot) => slot.calls === 0)
    return free.find((candidate) => candidate.worker()?.answering() === true) ??
      free.find((candidate) => candidate.worker() === undefined && !candidate.starting())
  }
  /**
   * Runs `use` on the first worker free, as `onSlot` runs it, waiting for one
   * for as long as a worker is given to start (`startTimeout`), and then on
   * the least busy; the wait is timed by the monotonic clock, which a change
   * of the system's time does not move.
   */
  const onFree = <A, E, R>(use: (worker: Started, slot: Slot) => Effect.Effect<A, E, R>) =>
    Clock.clockWith((clock) => {
      const deadline = clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(startTimeout)
      return onSlot(() => findFree() ?? (clock.monotonicTimeNanosUnsafe() >= deadline ? leastBusy() : undefined), use)
    })

  /**
   * Whether `error` is `worker`'s ending under the call because it ran out
   * of memory, as it said on its standard error as it ended (`ranOutOfMemory`).
   */
  const ranOutOfHeap = (worker: Started, error: unknown): Effect.Effect<boolean> =>
    error instanceof RpcClientError.RpcClientError ? Effect.map(worker.ended, ranOutOfMemory) : Effect.succeed(false)

  /**
   * Runs `call` on `worker` once it answers, waiting for that as long as a
   * worker is given to start, or until the pool closes, which fails the call
   * with `UnreadableContent`; `starting` runs as the call starts. A call cut
   * short ends the worker with it. It takes no turn of its own: the caller
   * holds the worker's permit around it (`worker.reading`).
   */
  const whenAnswering = <A, E, R>(
    worker: Started,
    call: Effect.Effect<A, E, R>,
    starting: () => void = () => {}
  ): Effect.Effect<A, E | UnreadableContent, R> =>
    Effect.andThen(
      worker.running.await.pipe(
        unlessClosed,
        Effect.timeoutOrElse({
          duration: startTimeout,
          orElse: () => {
            const last = worker.endedNow()
            const lastEnded = last === undefined ? "" : `; it last ended ${endedWith(last)}`
            return Effect.fail(
              new UnreadableContent({ reason: `the worker to read the page did not start in time${lastEnded}` })
            )
          }
        })
      ),
      Effect.suspend(() => {
        starting()
        return call.pipe(Effect.onInterrupt(() => worker.end))
      })
    )

  /** Runs `call` on `worker` as `whenAnswering` does, one call at a time. */
  const callWhenAnswering = <A, E, R>(worker: Started, call: Effect.Effect<A, E, R>) =>
    worker.reading.withPermit(whenAnswering(worker, call))

  /**
   * Reads a page on `worker`, one at a time, once it answers, waiting for
   * that as long as a worker is given to start, or until the pool closes,
   * which fails the read with `UnreadableContent`. A read cut short, as by its
   * Fetch running out of time, ends the worker with it: the work cannot be
   * stopped otherwise, and would keep the worker from the pages after it.
   * The worker starts again a second later, without the parses it held.
   *
   * A read that runs the worker out of memory fails with `PageTooLarge` when
   * the worker held no parse but the page's own, `own`: the page alone took
   * more than a worker has. When it held another page's, that may have taken
   * the memory, so the page is read once more, in the worker started again,
   * and is `PageTooLarge` only if that runs it out too. The read keeps the
   * worker's turn from its start to its end, the second read and the wait to
   * learn how the first ended included, so that no other read can leave a
   * parse in the worker started again before the second read runs there.
   * A read that can leave its page's parse in the worker, as an inspection
   * does, gives `holds`, which names that page from the worker's answer when
   * the worker says it kept the parse: it is recorded as held within the same
   * turn, before another read can start. A render of a page
   * the worker holds names it as `own`: the parse is no longer held once the
   * render starts in the worker, which takes it whatever the render ends
   * with, and is still held when the render is cut short before it starts.
   */
  const read = <A, E, R>(
    worker: Started,
    call: Effect.Effect<A, E, R>,
    parses: { readonly own?: number; readonly holds?: (answer: A) => number | undefined } = {}
  ): Effect.Effect<A, E | UnreadableContent | PageTooLarge, R> => {
    // Whether the worker held another page's parse as this attempt began:
    // none can be added while it runs, since the read keeps the worker's turn.
    let othersHeld = false
    const attempt = whenAnswering(worker, call, () => {
      othersHeld = [...worker.holding].some((page) => page !== parses.own)
      if (parses.own !== undefined) worker.holding.delete(parses.own)
    })
    const alone = (error: E | UnreadableContent): Effect.Effect<never, E | UnreadableContent | PageTooLarge> =>
      Effect.flatMap(
        ranOutOfHeap(worker, error),
        (outOfMemory): Effect.Effect<never, E | UnreadableContent | PageTooLarge> =>
          outOfMemory && !othersHeld ? Effect.fail(new PageTooLarge()) : Effect.fail(error)
      )
    return worker.reading.withPermit(attempt.pipe(
      Effect.catch((error): Effect.Effect<A, E | UnreadableContent | PageTooLarge, R> =>
        Effect.flatMap(
          ranOutOfHeap(worker, error),
          (outOfMemory): Effect.Effect<A, E | UnreadableContent | PageTooLarge, R> =>
            !outOfMemory
              ? Effect.fail(error)
              : othersHeld
              ? attempt.pipe(Effect.catch(alone))
              : Effect.fail(new PageTooLarge())
        )
      ),
      Effect.tap((answer) =>
        Effect.sync(() => {
          const page = parses.holds?.(answer)
          if (page !== undefined) worker.holding.add(page)
        })
      )
    ))
  }

  const render = (source: Source, renderOptions: RenderOptions) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.Render({ source, options: renderOptions })))

  const checkCompleteness = (source: Source, formats: CheckedFormats) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.CheckCompleteness({ source, formats })))

  const measureRead = (source: Source, formats: CheckedFormats) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.MeasureRead({ source, formats })))

  // A body's bytes go to the worker with memory of their own, which they take with them, so that no other bytes
  // that share the body's go too.
  const readDocumentInputs = (body: DocumentBody, markdown: string) =>
    callOn(leastBusy, (worker) =>
      read(
        worker,
        worker.client.ReadDocumentInputs({
          body: body._tag === "Served" ? { _tag: "Served", bytes: new Uint8Array(body.bytes) } : body,
          markdown
        })
      ))

  const readMarkInputs = (mark: Mark, asked: MarkInputsAsked) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.ReadMarkInputs({ mark, asked })))

  const readLookInputs = (asked: LookInputsAsked) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.ReadLookInputs({ asked })))

  const readCoverage = (asked: CoverageAsked) =>
    callOn(leastBusy, (worker) => read(worker, worker.client.ReadCoverage({ asked })))

  const inspect = (source: Source, mode: ResolvedMode, scriptsRan: boolean) =>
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
            : worker.client.Release({ page }).pipe(
              Effect.ensuring(Effect.sync(() => void worker.holding.delete(page))),
              Effect.ignore,
              Effect.forkIn(scope),
              Effect.asVoid
            )
        )
        // An inspection reads no `rawHtml`, which only a render counts.
        const inspection = worker.client.Inspect({
          page,
          source: { html: source.html, url: source.url },
          mode,
          scriptsRan
        })
        const { signals } = yield* read(worker, inspection, { holds: (answer) => answer.held ? page : undefined })
        const inspected: WorkerInspected = {
          signals,
          render: (formats, drawn) =>
            callOn(() => slot, (owner) =>
              read(
                owner,
                owner.client.Render({
                  page,
                  source,
                  options: { ...formats, mode, scriptsRan, ...(drawn === undefined ? {} : { drawn }) }
                }),
                { own: page }
              ).pipe(
                Effect.tap(() => Effect.sync(() => void (rendered = true)))
              ))
        }
        return inspected
      }))

  // One permit for each worker, so that a PDF goes to a worker with nothing
  // in hand, whichever finishes first, rather than queue behind a slow one.
  // It counts PDFs alone, so in a pool that reads pages as well, a PDF may
  // still wait behind one; the PDF readers' pool reads none.
  const pdfTurns = yield* Semaphore.make(slots.length)

  /**
   * Reads a PDF on the first worker free, as `onFree` finds it, without
   * taking one that is starting again while another could read it; the wait
   * can be cut short. A PDF that ran its worker out of memory is too large to
   * read, within the limits its reader is given; any other failure of its
   * worker, or defect, fails it as `callOn` fails a page.
   */
  const readPdf = Effect.fn("Content.readPdf")(function*(body: Uint8Array) {
    // Sent as it is, unless its bytes are in memory another thread shares.
    const bytes = body.buffer instanceof ArrayBuffer
      ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      : new Uint8Array(body)
    // The turn waited for until the pool closes, as a worker is.
    return yield* Effect.scoped(Effect.andThen(
      unlessClosed(pdfTurns.takeScoped(1)),
      onFree((worker) =>
        callWhenAnswering(worker, worker.client.ReadPdf({ body: bytes })).pipe(
          Effect.catchTag("RpcClientError", (error) =>
            Effect.flatMap(worker.ended, (ended) =>
              Effect.fail(
                ranOutOfMemory(ended)
                  ? new UnreadablePdf({ reason: "tooLarge", detail: `its reader ended ${endedWith(ended)}` })
                  : workerFailed(error, ended)
              ))),
          Effect.catchDefect((defect) => Effect.fail(defectFailed(defect)))
        )
      )
    ))
  })

  const pool: Workers = {
    inspect,
    render,
    checkCompleteness,
    measureRead,
    readDocumentInputs,
    readMarkInputs,
    readLookInputs,
    readCoverage,
    readPdf,
    wouldWait: () => {
      const slot = leastBusy()
      return slot.calls > 0 || slot.worker()?.answering() !== true
    }
  }
  return pool
})
