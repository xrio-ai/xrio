// SPDX-License-Identifier: AGPL-3.0-only
/**
 * On Windows, a file of the Engine's or `xrio`'s own, as the key file, the
 * Engine's record or a browser directory's default file, is read through one
 * handle on its entry, which gives its kind, whether it is a link or a
 * junction, its access list and its bytes (`AccessList.readFile`); each
 * folder Storage judges as it finds or opens a state directory or a browser
 * directory, and each entry `xrio` judges within a browser directory, is read
 * the same way, its bytes unread (`AccessList.readEntry`); and each folder
 * Storage makes private there is
 * made so in the call that makes it (`AccessList.makePrivateFolder`). Those
 * are synchronous calls through `node:ffi`, and a file system that stalls,
 * as a network share or a filter driver can at an open, would hold the
 * thread that makes them. So they are made on a worker thread
 * (`EntryCallsWorker.ts`), and a caller waits for its answer, which a time
 * limit or an exit it watches for can cut short, as it could cut Node's own
 * open: the caller returns, and the worker finishes the call it holds, whose
 * answer no one takes, while later calls go to another (`throughWorker`).
 */
import { Context, Effect } from "effect"
import { Worker } from "node:worker_threads"
import * as AccessList from "./AccessList.ts"
import { entryCallsWorkerScript } from "./Scripts.ts"

/**
 * A read of the entry at `path` through one handle on it: with its bytes up
 * to one byte past `limit` where it is given (`AccessList.readFile`), and
 * otherwise its kind, its names, its owner and its list alone, with no bytes
 * (`AccessList.readEntry`).
 */
export type ReadThroughOneHandle = (
  path: string,
  limit?: number
) => Effect.Effect<AccessList.ReadFile | undefined, AccessList.AccessListUnavailable>

/**
 * The folder at `path`, missing, made private in the call that makes it
 * (`AccessList.makePrivateFolder`): `true` once it is made, `false` where an
 * entry of that name appeared meanwhile.
 */
export type MakePrivateFolder = (path: string) => Effect.Effect<boolean, AccessList.AccessListUnavailable>

/** Windows' calls about an entry that are made on a worker: a read, and the making of a private folder. */
export interface Calls {
  readonly read: ReadThroughOneHandle
  readonly makePrivateFolder: MakePrivateFolder
}

/**
 * What the worker is asked, by a number of its asker's own: a read, with its
 * bytes up to `limit` where it is a number, or the making of a private folder.
 */
export type Request =
  | { readonly id: number; readonly kind: "Read"; readonly path: string; readonly limit: number | undefined }
  | { readonly id: number; readonly kind: "Make"; readonly path: string }

/**
 * What the worker answers a request with: what it read, or whether it made
 * the folder, each with the kind of the request it answers, or why it could
 * not. A message between two threads of this process, both this package's
 * own code, copied by structured clone, which keeps every value but a
 * `Buffer`'s class: its bytes arrive as a plain `Uint8Array`.
 */
export type Answer = Answered | {
  readonly id: number
  readonly failure: { readonly path: string; readonly reason: string }
}

/** An answer that is not a failure, with the kind of the request it answers. */
export type Answered =
  | { readonly id: number; readonly kind: "Read"; readonly found: AccessList.ReadFile | undefined }
  | { readonly id: number; readonly kind: "Make"; readonly made: boolean }

/** A worker this module started, with the calls it was asked and has not answered. */
interface Started {
  readonly thread: Worker
  /** Every call asked of it whose answer has not come, those given up on among them. */
  readonly unanswered: Set<number>
  /** Of those, the ones a caller still waits for, each with how its caller resumes. */
  readonly waiting: Map<number, (answer: Answer | string) => void>
  /** Set once it holds a call its caller gave up on: it is asked nothing more, and ends once it has answered all. */
  retired: boolean
}

/**
 * How many workers may be alive at once, those retired among them. Node's
 * own thread pool, through which a file is read elsewhere, holds four
 * threads unless `UV_THREADPOOL_SIZE` says otherwise, and a fifth open waits
 * for one of them; this figure is fixed. A worker is a whole isolate, and
 * under a file system where every read stalls, a caller that reads again and
 * again would otherwise start one for each read.
 */
const mostWorkers = 4

/**
 * Windows' calls about an entry, its read and the making of a private
 * folder, made on a worker started from `script` at the first call, and kept
 * for the calls after it, each answer taken by the number its call was asked
 * under. While a call waits, its worker keeps the event loop running, and
 * otherwise it does not (`unref`), so that a call a caller gave up on keeps
 * nothing of this process waiting for it.
 *
 * A worker holding a call its caller gave up on, as at a deadline, may be
 * held in it by a file system that stalls, so it is retired: no later call
 * is sent to it, the next call starts another worker, and the retired one is
 * ended once it has answered every call it was asked. At most
 * `mostWorkers`, four, are alive at once, the retired ones counted, as
 * Node's own pool holds four threads by default: a call that would need a
 * fifth waits for one of them to end, and its caller's deadline answers it
 * meanwhile, as it answers an open that waits for a thread of Node's pool.
 * At the process's end, Node still waits for a worker held in a call that
 * has not returned, as it waits for one of its own threads held in an open:
 * neither can be cut short.
 *
 * A worker that fails or exits fails every call waiting on it, with why, and
 * only those: each worker keeps its own, so that a call a caller asks once
 * the first has failed, of the worker after it, is not failed by the first
 * one's exit, which Node gives after its error. The next call starts
 * another worker.
 */
export const throughWorker = (script: URL): Calls => {
  let current: Started | undefined
  let asked = 0
  /** Every worker started and not yet exited, the retired among them. */
  const alive = new Set<Started>()
  /** The calls that wait for a worker to end, since `mostWorkers` are alive; each asks again when one does. */
  const queued = new Set<() => void>()
  /**
   * Lets the event loop end once no call waits: a worker keeps it running
   * while a call waits on it, and every worker while a call waits for one
   * of them to end.
   */
  const refWhileWaited = () => {
    for (const worker of alive) {
      if (worker.waiting.size > 0 || queued.size > 0) worker.thread.ref()
      else worker.thread.unref()
    }
  }
  const endIfDone = (worker: Started) => {
    if (worker.retired && worker.unanswered.size === 0) void worker.thread.terminate()
  }
  /** Stops waiting for the answer to `id` from `worker`. */
  const forget = (worker: Started, id: number) => {
    worker.waiting.delete(id)
    refWhileWaited()
  }
  const settle = (worker: Started, id: number, answer: Answer | string) => {
    const resume = worker.waiting.get(id)
    worker.unanswered.delete(id)
    forget(worker, id)
    resume?.(answer)
  }
  /** A caller gave up on `id`: if `worker` has not answered it yet, it may be held in it, and is retired. */
  const givenUp = (worker: Started, id: number) => {
    forget(worker, id)
    if (!worker.unanswered.has(id)) return
    worker.retired = true
    if (current === worker) current = undefined
  }
  /** The worker the next call goes to, started if none is and fewer than `mostWorkers` are alive. */
  const available = (): Started | undefined => {
    if (current !== undefined || alive.size >= mostWorkers) return current
    const made: Started = { thread: new Worker(script), unanswered: new Set(), waiting: new Map(), retired: false }
    alive.add(made)
    const ended = (why: string) => {
      made.retired = true
      if (current === made) current = undefined
      // Taken first: a caller resumed here may ask its next call at once, of the next worker.
      for (const id of Array.from(made.waiting.keys())) settle(made, id, why)
    }
    made.thread.on("message", (answer: Answer) => {
      settle(made, answer.id, answer)
      endIfDone(made)
    })
    made.thread.on("error", (error) => ended(`the worker that asks Windows about it failed: ${error.message}`))
    made.thread.on("exit", (code) => {
      ended(`the worker that asks Windows about it exited with ${code}`)
      alive.delete(made)
      const waited = Array.from(queued)
      queued.clear()
      for (const ask of waited) ask()
      refWhileWaited()
    })
    current = made
    return made
  }
  /**
   * Asks the worker `request`, given the number it is asked under, and gives
   * what `taken` makes of its answer, or fails with why it could not be had.
   */
  const call = <A>(
    request: (id: number) => Request,
    path: string,
    taken: (answer: Answered) => Effect.Effect<A, AccessList.AccessListUnavailable>
  ) =>
    Effect.callback<A, AccessList.AccessListUnavailable>((resume) => {
      const id = asked++
      let worker: Started | undefined
      const ask = () => {
        worker = available()
        if (worker === undefined) {
          queued.add(ask)
          refWhileWaited()
          return
        }
        worker.unanswered.add(id)
        worker.waiting.set(id, (answer) => {
          if (typeof answer === "string") {
            resume(Effect.fail(new AccessList.AccessListUnavailable({ path, reason: answer })))
          } else if ("failure" in answer) {
            resume(Effect.fail(new AccessList.AccessListUnavailable(answer.failure)))
          } else {
            resume(taken(answer))
          }
        })
        refWhileWaited()
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
        worker.thread.postMessage(request(id))
      }
      ask()
      // Given up on: its answer, when it comes, finds no one waiting, and a call still waiting for a worker asks none.
      return Effect.sync(() => {
        if (queued.delete(ask)) refWhileWaited()
        if (worker !== undefined) givenUp(worker, id)
      })
    })
  return {
    read: (path, limit) =>
      call((id) => ({ id, kind: "Read", path, limit }), path, (answer) => {
        if (answer.kind !== "Read") return mismatched(path, "Read", answer.kind)
        const found = answer.found
        return Effect.succeed(
          found?.contents === undefined ? found : {
            ...found,
            contents: Buffer.from(found.contents.buffer, found.contents.byteOffset, found.contents.byteLength)
          }
        )
      }).pipe(Effect.withSpan("WindowsEntryCalls.read")),
    makePrivateFolder: (path) =>
      call(
        (id) => ({ id, kind: "Make", path }),
        path,
        (answer) => answer.kind === "Make" ? Effect.succeed(answer.made) : mismatched(path, "Make", answer.kind)
      ).pipe(Effect.withSpan("WindowsEntryCalls.makePrivateFolder"))
  }
}

/**
 * The failure of a call about `path` whose answer is of another kind than
 * its request, `asked`: no answer is read as one it is not, as a make's as
 * a read that found nothing, which would send a caller on as if the entry
 * were not there.
 */
const mismatched = (path: string, asked: Request["kind"], answered: Answered["kind"]) =>
  Effect.fail(
    new AccessList.AccessListUnavailable({
      path,
      reason: `the worker answered a request of the kind ${answered} where one of the kind ${asked} was asked`
    })
  )

/** The calls through this process's workers, started from the worker script beside this module. */
const throughOwnWorker = throughWorker(entryCallsWorkerScript)

/**
 * How a file of the Engine's own, or a folder Storage judges, is read on
 * Windows, and how Storage makes a private folder there: through this
 * process's workers, unless a test gives its own.
 */
export const Calls = Context.Reference<Calls>("xrio/engine/WindowsEntryCalls/Calls", {
  defaultValue: () => throughOwnWorker
})

/**
 * What the entry at `path` is, as `AccessList.readEntry` reads it, its bytes
 * unread, made through `Calls`: the read every caller in the Engine and
 * `xrio` gives `AccessList`'s judgments (`AccessList.EntryRead`), so that no
 * judgment of an entry holds the thread that serves requests while a file
 * system stalls.
 */
export const readEntry: AccessList.EntryRead = Effect.fn("WindowsEntryCalls.readEntry")(function*(path: string) {
  const { read } = yield* Calls
  return yield* read(path)
})
