// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, Layer, Schema, Stream } from "effect"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"
import { startProgram } from "./TestProcess.ts"

/**
 * Items are words, and each succeeds in capitals, except two: `held` waits,
 * the first time it runs, until its Engine is killed, and `stop` stops its
 * Engine every time it runs.
 */
export const Words = JobQueue.makeKind("words", { item: Schema.String, result: Schema.String, error: Schema.String })

/**
 * Items are pages, each held once in its job by its name, as a Crawl's pages
 * are by their URLs. Each first adds the pages `links` gives it, then
 * succeeds with the length of its name, except two: `held` prints
 * `holding held` and waits, the first time it runs, until its Engine is
 * killed, and `stop` stops its Engine every time it runs.
 */
export const Pages = JobQueue.makeKind("pages", { item: Schema.String, result: Schema.Number, error: Schema.String }, {
  keyOf: (page) => page
})

/** The pages each page links to: none for a page it does not name. */
export const links: Readonly<Record<string, ReadonlyArray<string>>> = {
  root: ["a", "held", "b"],
  a: ["c", "held"],
  held: ["c", "d"],
  c: ["e", "a"],
  stopper: ["s1", "stop"],
  stop: ["lost", "s1"]
}

/** How long an item's lease lasts in this Engine: short, so that the next Engine takes up its items soon. */
const lease = "1 second"

// As a crash or `kill -9` would: no finalizer runs, and the lease is left behind.
const stopEngine = Effect.sync(() => process.kill(process.pid, "SIGKILL"))

const words = JobQueue.handle(Words, (word, { attempt }) =>
  Console.log(`started ${word} ${attempt}`).pipe(
    Effect.andThen(
      word === "stop"
        ? stopEngine
        : word === "held" && attempt === 1
        ? Effect.never
        : Effect.void
    ),
    Effect.as(word.toUpperCase())
  ))

const pages = JobQueue.handle(Pages, (page, { attempt, add }) =>
  Console.log(`started ${page} ${attempt}`).pipe(
    Effect.andThen(add(links[page] ?? [])),
    Effect.andThen(
      page === "stop"
        ? stopEngine
        : page === "held" && attempt === 1
        ? Console.log(`holding ${page}`).pipe(Effect.andThen(Effect.never))
        : Effect.void
    ),
    Effect.as(page.length)
  ))

/** An event of a job of pages as a line: its number, its kind and, for an item's end, its position and what it added. */
const lineOf = (event: JobQueue.JobEvent<number, string>) =>
  event._tag === "ItemEnded"
    ? `event ${event.sequence} ItemEnded ${event.position} ${event.added ?? 0}`
    : `event ${event.sequence} ${event._tag}`

/**
 * An Engine's job queue on the state directory in its first argument, which
 * runs one item at a time. With `submit` and words, it submits a job of them
 * and prints `job <id>`; with `resume` and a job's id, it goes on with that
 * job of words. With `grow` and pages, it submits a job of them and prints
 * `job <id>`; with `follow`, a job's id and the number of the last event a
 * follower saw, it goes on with that job of pages; either way it prints each
 * of the job's events after that number as `event <number> <kind>`, with an
 * item's position and how many items its end added, or, for a job ended at
 * or before that number, its end again, as the queue gives a follower that
 * is past the end. It prints
 * `started <item> <attempt>` as each item starts, and `holding held` as that
 * page waits, and ends once the job has.
 */
const main = Effect.gen(function*() {
  const [, , , command, ...rest] = process.argv
  const queue = yield* JobQueue.JobQueue
  if (command === "submit" || command === "resume") {
    const job = command === "submit" ? yield* queue.submit(Words, rest) : JobQueue.JobId.make(rest[0] ?? "")
    yield* Console.log(`job ${job}`)
    yield* Stream.runDrain(queue.events(Words, job))
  } else {
    const job = command === "grow" ? yield* queue.submit(Pages, rest) : JobQueue.JobId.make(rest[0] ?? "")
    yield* Console.log(`job ${job}`)
    yield* Stream.runForEach(
      queue.events(Pages, job, { after: command === "grow" ? 0 : Number(rest[1]) }),
      (event) => Console.log(lineOf(event))
    )
  }
})

/** Starts that process with `args` after the state directory, and gives the lines it prints, as it prints them, and its handle. */
export const start = (directory: string, args: ReadonlyArray<string>) =>
  startProgram(import.meta.url, [directory, ...args])

if (import.meta.main) {
  const directory = process.argv[2] ?? ""
  NodeRuntime.runMain(
    main.pipe(
      Effect.provide(
        JobQueue.layer({ handlers: [words, pages], concurrency: 1, lease }).pipe(
          Layer.provide(Storage.layer(directory)),
          Layer.provide(NodeServices.layer)
        )
      )
    )
  )
}
