// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, Layer, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { fileURLToPath } from "node:url"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"

/**
 * Items are words, and each succeeds in capitals, except two: `held` waits,
 * the first time it runs, until its Engine is killed, and `stop` stops its
 * Engine every time it runs.
 */
export const Words = JobQueue.makeKind("words", { item: Schema.String, result: Schema.String, error: Schema.String })

/** How long an item's lease lasts in this Engine: short, so that the next Engine takes up its items soon. */
const lease = "1 second"

const handler = JobQueue.handle(Words, (word, { attempt }) =>
  Console.log(`started ${word} ${attempt}`).pipe(
    Effect.andThen(
      word === "stop"
        // As a crash or `kill -9` would: no finalizer runs, and the lease is left behind.
        ? Effect.sync(() => process.kill(process.pid, "SIGKILL"))
        : word === "held" && attempt === 1
        ? Effect.never
        : Effect.void
    ),
    Effect.as(word.toUpperCase())
  ))

/**
 * An Engine's job queue on the state directory in its first argument, which
 * runs one item of words at a time. With `submit` and words, it submits a job
 * of them and prints `job <id>`; with `resume` and a job's id, it goes on with
 * that job. Either way, it prints `started <word> <attempt>` as each item
 * starts, and ends once the job has.
 */
const main = Effect.gen(function*() {
  const [, , , command, ...rest] = process.argv
  const queue = yield* JobQueue.JobQueue
  const job = command === "submit"
    ? yield* queue.submit(Words, rest)
    : JobQueue.JobId.make(rest[0] ?? "")
  yield* Console.log(`job ${job}`)
  yield* Stream.runDrain(queue.events(Words, job))
})

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.splitLines)

/**
 * Starts that process with `args` after the state directory, and gives the
 * lines it prints, as it prints them, and its handle.
 */
export const start = Effect.fn("JobQueueProcess.start")(function*(
  directory: string,
  args: ReadonlyArray<string>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [fileURLToPath(import.meta.url), directory, ...args])
  )
  return { handle, lines: text(handle.stdout) }
})

if (import.meta.main) {
  const directory = process.argv[2] ?? ""
  NodeRuntime.runMain(
    main.pipe(
      Effect.provide(
        JobQueue.layer({ handlers: [handler], concurrency: 1, lease }).pipe(
          Layer.provide(Storage.layer(directory)),
          Layer.provide(NodeServices.layer)
        )
      )
    )
  )
}
