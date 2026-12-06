// SPDX-License-Identifier: AGPL-3.0-only
/**
 * On Windows, a file of the Engine's own, as the key file or the Engine's
 * record, is read through one handle on its entry, which gives its kind,
 * whether it is a link or a junction, its access list and its bytes
 * (`AccessList.readFile`). Those are synchronous calls through `node:ffi`,
 * and a file system that stalls, as a network share or a filter driver can
 * at an open, would hold the thread that makes them. So they are made on a
 * worker thread (`FileReaderWorker.ts`), and a caller waits for its answer,
 * which a time limit or an exit it watches for can cut short, as it could
 * cut Node's own open: the caller returns, and the worker finishes the read
 * it holds, whose answer no one takes, while later reads go to another
 * (`throughWorker`).
 */
import { AccessList } from "@xrio-dev/engine"
import { Context, Effect } from "effect"
import { Worker } from "node:worker_threads"
import { fileReaderWorkerScript } from "./Scripts.ts"

/** A read of the file at `path` through one handle on it, up to one byte past `limit` (`AccessList.readFile`). */
export type ReadThroughOneHandle = (
  path: string,
  limit: number
) => Effect.Effect<AccessList.ReadFile | undefined, AccessList.AccessListUnavailable>

/** What the worker is asked: a read, by a number of its asker's own. */
export interface Request {
  readonly id: number
  readonly path: string
  readonly limit: number
}

/**
 * What the worker answers a request with: what it read, or why it could not
 * read it. A message between two threads of this process, both this
 * package's own code, copied by structured clone, which keeps every value
 * but a `Buffer`'s class: its bytes arrive as a plain `Uint8Array`.
 */
export type Answer =
  | { readonly id: number; readonly found: AccessList.ReadFile | undefined }
  | { readonly id: number; readonly failure: { readonly path: string; readonly reason: string } }

/** A worker this module started, with the reads it was asked and has not answered. */
interface Started {
  readonly thread: Worker
  /** Every read asked of it whose answer has not come, those given up on among them. */
  readonly unanswered: Set<number>
  /** Of those, the ones a caller still waits for, each with how its caller resumes. */
  readonly waiting: Map<number, (answer: Answer | string) => void>
  /** Set once it holds a read its caller gave up on: it is asked nothing more, and ends once it has answered all. */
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
 * Reads through a worker started from `script` at the first read, and kept
 * for the reads after it, each answer taken by the number its read was asked
 * under. While a read waits, its worker keeps the event loop running, and
 * otherwise it does not (`unref`), so that a read a caller gave up on keeps
 * nothing of this process waiting for it.
 *
 * A worker holding a read its caller gave up on, as at a deadline, may be
 * held in a call to a file system that stalls, so it is retired: no later
 * read is sent to it, the next read starts another worker, and the retired
 * one is ended once it has answered every read it was asked. At most
 * `mostWorkers`, four, are alive at once, the retired ones counted, as
 * Node's own pool holds four threads by default: a read that would need a
 * fifth waits for one of them to end, and its caller's deadline answers it
 * meanwhile, as it answers a read that waits for a thread of Node's pool. At
 * the process's end, Node still waits for a worker held in a call that has
 * not returned, as it waits for one of its own threads held in an open:
 * neither can be cut short.
 *
 * A worker that fails or exits fails every read waiting on it, with why, and
 * only those: each worker keeps its own, so that a read a caller asks once
 * the first has failed, of the worker after it, is not failed by the first
 * one's exit, which Node gives after its error. The next read starts
 * another worker.
 */
export const throughWorker = (script: URL): ReadThroughOneHandle => {
  let current: Started | undefined
  let asked = 0
  /** Every worker started and not yet exited, the retired among them. */
  const alive = new Set<Started>()
  /** The reads that wait for a worker to end, since `mostWorkers` are alive; each asks again when one does. */
  const queued = new Set<() => void>()
  /**
   * Lets the event loop end once no read waits: a worker keeps it running
   * while a read waits on it, and every worker while a read waits for one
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
  /** The worker the next read goes to, started if none is and fewer than `mostWorkers` are alive. */
  const available = (): Started | undefined => {
    if (current !== undefined || alive.size >= mostWorkers) return current
    const made: Started = { thread: new Worker(script), unanswered: new Set(), waiting: new Map(), retired: false }
    alive.add(made)
    const ended = (why: string) => {
      made.retired = true
      if (current === made) current = undefined
      // Taken first: a caller resumed here may ask its next read at once, of the next worker.
      for (const id of Array.from(made.waiting.keys())) settle(made, id, why)
    }
    made.thread.on("message", (answer: Answer) => {
      settle(made, answer.id, answer)
      endIfDone(made)
    })
    made.thread.on("error", (error) => ended(`the worker that reads it failed: ${error.message}`))
    made.thread.on("exit", (code) => {
      ended(`the worker that reads it exited with ${code}`)
      alive.delete(made)
      const waited = Array.from(queued)
      queued.clear()
      for (const ask of waited) ask()
      refWhileWaited()
    })
    current = made
    return made
  }
  return (path, limit) =>
    Effect.callback<AccessList.ReadFile | undefined, AccessList.AccessListUnavailable>((resume) => {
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
            const found = answer.found
            resume(Effect.succeed(
              found?.contents === undefined ? found : {
                ...found,
                contents: Buffer.from(found.contents.buffer, found.contents.byteOffset, found.contents.byteLength)
              }
            ))
          }
        })
        refWhileWaited()
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
        worker.thread.postMessage({ id, path, limit } satisfies Request)
      }
      ask()
      // Given up on: its answer, when it comes, finds no one waiting, and a read still waiting for a worker asks none.
      return Effect.sync(() => {
        if (queued.delete(ask)) refWhileWaited()
        if (worker !== undefined) givenUp(worker, id)
      })
    }).pipe(Effect.withSpan("WindowsFileReads.read"))
}

/** The reads through this process's workers, started from the worker script beside this module. */
const throughOwnWorker = throughWorker(fileReaderWorkerScript)

/** How a file of the Engine's own is read on Windows: through this process's workers, unless a test gives its own. */
export const Reader = Context.Reference<ReadThroughOneHandle>("xrio/xrio/WindowsFileReads/Reader", {
  defaultValue: () => throughOwnWorker
})
