// SPDX-License-Identifier: AGPL-3.0-only
/**
 * On Windows, a file of the Engine's own, as the key file or the Engine's
 * record, is read through one handle on its entry, which gives its kind,
 * whether it is a link or a junction, its access list and its bytes
 * (`AccessList.readFile`). Those are synchronous calls through `node:ffi`,
 * and a file system that stalls, as a network share or a filter driver can
 * at an open, would hold the thread that makes them. So they are made on a
 * worker thread this process keeps (`FileReaderWorker.ts`), and a caller
 * waits for its answer, which a time limit or an exit it watches for can cut
 * short, as it could cut Node's own open: the caller returns, and the worker
 * finishes the read it holds, whose answer no one takes.
 */
import { AccessList } from "@xrio-dev/engine"
import { Context, Effect } from "effect"
import { Worker } from "node:worker_threads"
import { fileReaderWorkerScript } from "./Scripts.ts"

/** A read of the file at `path` through one handle on it, up to one byte past `limit` (`AccessList.readFile`). */
export type ReadFile = (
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

/**
 * Reads through a worker started from `script` at the first read, and kept
 * for the reads after it, each answer taken by the number its read was
 * asked under. While a read
 * waits, the worker keeps the process running, and otherwise it does not
 * (`unref`), so that a read a caller gave up on never holds the process past
 * its end. A worker that fails or exits fails every read waiting on it, with
 * why, and the next read starts another.
 */
export const throughWorker = (script: URL): ReadFile => {
  let worker: Worker | undefined
  let asked = 0
  const waiting = new Map<number, (answer: Answer | string) => void>()
  /** Stops waiting for the answer to `id`, and lets the process end once no read waits. */
  const forget = (id: number) => {
    waiting.delete(id)
    if (waiting.size === 0) worker?.unref()
  }
  const settle = (id: number, answer: Answer | string) => {
    const resume = waiting.get(id)
    forget(id)
    resume?.(answer)
  }
  const started = (): Worker => {
    if (worker !== undefined) return worker
    const made = new Worker(script)
    const ended = (why: string) => {
      if (worker === made) worker = undefined
      // The reads waiting now, taken first: a caller resumed here may ask its next read at once, of the next worker.
      for (const id of Array.from(waiting.keys())) settle(id, why)
    }
    made.on("message", (answer: Answer) => settle(answer.id, answer))
    made.on("error", (error) => ended(`the worker that reads it failed: ${error.message}`))
    made.on("exit", (code) => ended(`the worker that reads it exited with ${code}`))
    worker = made
    return made
  }
  return (path, limit) =>
    Effect.callback<AccessList.ReadFile | undefined, AccessList.AccessListUnavailable>((resume) => {
      const id = asked++
      waiting.set(id, (answer) => {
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
      const reader = started()
      reader.ref()
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, which takes no origin; the rule is for a window's.
      reader.postMessage({ id, path, limit } satisfies Request)
      // Given up on: its answer, when it comes, finds no one waiting.
      return Effect.sync(() => forget(id))
    }).pipe(Effect.withSpan("WindowsFileReads.read"))
}

/** The reads through this process's one worker, started from the worker script beside this module. */
const throughOwnWorker = throughWorker(fileReaderWorkerScript)

/** How a file of the Engine's own is read on Windows: through this process's worker, unless a test gives its own. */
export const Reader = Context.Reference<ReadFile>("xrio/xrio/WindowsFileReads/Reader", {
  defaultValue: () => throughOwnWorker
})
