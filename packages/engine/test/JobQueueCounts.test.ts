// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import * as JobQueue from "../src/JobQueue.ts"
import * as Storage from "../src/Storage.ts"
import { hidingEvents } from "./HiddenEvents.ts"

/** A job queue on `storage` that runs `handlers`, one item at a time, open until the scope closes. */
const openQueueOn = (
  storage: Storage.Storage["Service"],
  handlers: JobQueue.JobQueueOptions<never>["handlers"],
  maxStoredBytes?: number
) =>
  JobQueue.layer({ handlers, concurrency: 1, ...(maxStoredBytes === undefined ? {} : { maxStoredBytes }) }).pipe(
    Layer.provide(Layer.succeed(Storage.Storage, storage)),
    Layer.build,
    Effect.map(Context.get(JobQueue.JobQueue))
  )

/** Storage in memory, open until the scope closes. */
const memoryStorage = Storage.layerMemory.pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))

/** A job queue in memory that runs `handlers`, one item at a time, open until the scope closes. */
const openQueue = (handlers: JobQueue.JobQueueOptions<never>["handlers"], maxStoredBytes?: number) =>
  Effect.flatMap(memoryStorage, (storage) => openQueueOn(storage, handlers, maxStoredBytes))

/** A label of `count` letters. */
const letters = (count: number) => "l".repeat(count)

// Pages by name, each held once by its name. A page succeeds with its name,
// but one whose name holds `fail` fails with it. A result is labelled by its
// name: one that starts `skip` as `skipped`, one that starts `label ` by the
// rest of its name, and any other with none.
const Page = JobQueue.makeKind("page", { item: Schema.String, result: Schema.String, error: Schema.String }, {
  keyOf: (page) => page,
  labelOf: (result) =>
    result.startsWith("skip") ? "skipped" : result.startsWith("label ") ? result.slice("label ".length) : undefined
})

// Pages that are never labelled, as a Batch's.
const Plain = JobQueue.makeKind("plain", { item: Schema.String, result: Schema.String, error: Schema.String })

/** A handler of pages that adds the pages `links` names for each, then ends as its name says. */
const linking = (links: Readonly<Record<string, ReadonlyArray<string>>>) =>
  JobQueue.handle(Page, (page, context) =>
    context.add(links[page] ?? []).pipe(
      Effect.andThen(page.includes("fail") ? Effect.fail(page) : Effect.succeed(page))
    ))

/** Why a read of the queue failed: the storage's reason, or the error's tag. */
const whyFailed = (read: Effect.Effect<unknown, JobQueue.JobQueueFailed | JobQueue.JobNotFound>) =>
  Effect.map(Effect.flip(read), (failed) => failed._tag === "JobQueueFailed" ? failed.reason : failed._tag)

/** Waits for a job to end, by its events. */
const ended = (queue: JobQueue.JobQueue["Service"], job: JobQueue.JobId) =>
  Stream.runDrain(queue.events(Page, job)).pipe(Effect.timeout("10 seconds"))

describe("JobQueue's summary and items, read for a job's own counts", () => {
  it.effect("count a job's items by their results' labels, and give its most items, its drops and each item's adds", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue([
        linking({ a: ["skip 1", "b", "c", "d"], b: ["fail 1"] })
      ])
      // Five items, at most seven: `a` adds `b` and `c`, `skip 1` being held
      // already, and drops `d`, past the seventh; `b`'s one add, `fail 1`,
      // is passed over, as the job holds its key, so it adds and drops none.
      const job = yield* queue.submit(Page, ["a", "skip 1", "skip 2", "fail 1", "label x"], { maxItems: 7 })
      yield* ended(queue, job)
      const summary = yield* queue.get(job)
      assert.deepStrictEqual(summary.labels, { skipped: 2, x: 1 })
      assert.deepStrictEqual([summary.maxItems, summary.droppedItems, summary.items.total], [7, 1, 7])
      const { items } = yield* queue.items(Page, job, { limit: 10 })
      assert.deepStrictEqual(
        items.map((item) => [item.input, item.status, item.adds]),
        [
          ["a", "succeeded", { added: 2, dropped: 1 }],
          ["skip 1", "succeeded", undefined],
          ["skip 2", "succeeded", undefined],
          ["fail 1", "failed", undefined],
          ["label x", "succeeded", undefined],
          ["b", "succeeded", { added: 0, dropped: 0 }],
          ["c", "succeeded", undefined]
        ]
      )
    }).pipe(Effect.scoped))

  it.effect("keep a label of the most characters, and none of another form or on an error", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue([linking({})])
      const job = yield* queue.submit(Page, [
        `label ${letters(JobQueue.maxLabelBytes)}`,
        `label ${letters(JobQueue.maxLabelBytes - 3)}-_9`,
        `label ${letters(JobQueue.maxLabelBytes + 1)}`,
        "label ",
        "label two words",
        "label é",
        // A failure whose error, were it labelled as a result is, would be `skipped`.
        "skip fail"
      ])
      yield* ended(queue, job)
      const summary = yield* queue.get(job)
      assert.deepStrictEqual(summary.labels, {
        [letters(JobQueue.maxLabelBytes)]: 1,
        [`${letters(JobQueue.maxLabelBytes - 3)}-_9`]: 1
      })
      assert.deepStrictEqual([summary.items.succeeded, summary.items.failed], [6, 1])
      assert.deepStrictEqual([summary.maxItems, summary.droppedItems], [undefined, 0])
    }).pipe(Effect.scoped))

  it.effect("keep no label that holds a NUL, which SQLite's JSON would cut, so that no label's count stands for another's", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue([linking({})])
      // Two `skipped`, and a label that SQLite's JSON would cut to `skipped`,
      // whose count of 1 would then stand in the summary for theirs.
      const job = yield* queue.submit(Page, ["skip 1", "skip 2", "label skipped\u0000one"])
      yield* ended(queue, job)
      const summary = yield* queue.get(job)
      assert.strictEqual(summary.items.succeeded, 3)
      assert.deepStrictEqual(summary.labels, { skipped: 2 })
    }).pipe(Effect.scoped))

  it.effect("count no label of a result its job could not keep, which ends with the queue's own outcome", () =>
    Effect.gen(function*() {
      // Room for the inputs with their keys, about 2,030 bytes, and the
      // first result, of about 40, alone: the second's takes about 1,040.
      const pages = ["skip a", `skip ${"b".repeat(1_000)}`]
      const queue = yield* openQueue([linking({})], 2_100)
      const job = yield* queue.submit(Page, pages)
      yield* ended(queue, job)
      const summary = yield* queue.get(job)
      assert.deepStrictEqual([summary.items.succeeded, summary.items.abandoned], [1, 1])
      assert.deepStrictEqual(summary.labels, { skipped: 1 })
    }).pipe(Effect.scoped))

  it.effect("give each job's own labels when every job is listed", () =>
    Effect.gen(function*() {
      const queue = yield* openQueue([linking({})])
      const first = yield* queue.submit(Page, ["skip 1", "a"])
      const second = yield* queue.submit(Page, ["b"])
      const third = yield* queue.submit(Page, ["skip 2", "skip 3", "label most"])
      for (const job of [first, second, third]) yield* ended(queue, job)
      const listed = yield* queue.list
      assert.deepStrictEqual(listed.map((summary) => [summary.id, summary.labels]), [
        [first, { skipped: 1 }],
        [second, {}],
        [third, { skipped: 2, most: 1 }]
      ])
    }).pipe(Effect.scoped))

  it.effect("fail, with the events hidden, any statement that reads one of their rows by the table's name alone, as a summary that counts labels", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const queue = yield* openQueueOn(storage, [linking({})])
      const job = yield* queue.submit(Page, ["skip 1", "a"])
      yield* ended(queue, job)
      const events = hidingEvents(storage)
      yield* events.hide
      // Whichever columns a statement reads, none included, and its
      // conditions in any order.
      for (
        const read of [
          storage.sql`SELECT COUNT(*) FROM job_events`,
          storage.sql`SELECT sequence, label FROM job_events`,
          storage.sql`SELECT 1 FROM job_events WHERE type = 'ItemEnded' AND label IS NOT NULL AND job_id = ${job}`
        ]
      ) {
        assert.include(Storage.reasonOf(yield* Effect.flip(read)), "malformed JSON")
      }
      // A statement that names the table with its schema reads the table.
      const [counted] = yield* storage.sql<{ readonly rows: number }>`SELECT COUNT(*) AS rows FROM main.job_events`
      assert.isAbove(counted?.rows ?? 0, 0)
      assert.include(yield* whyFailed(queue.get(job)), "malformed JSON")
      assert.include(yield* whyFailed(queue.list), "malformed JSON")
      yield* events.restore
      assert.deepStrictEqual((yield* queue.get(job)).labels, { skipped: 1 })
    }).pipe(Effect.scoped))

  it.effect("count the labels of a kind whose handler here gives them, when one that gives none was given for it before", () =>
    Effect.gen(function*() {
      // The queue runs a kind by the last handler given for it.
      const Unlabelled = JobQueue.makeKind(Page.name, {
        item: Schema.String,
        result: Schema.String,
        error: Schema.String
      })
      const queue = yield* openQueue([JobQueue.handle(Unlabelled, Effect.succeed), linking({})])
      const job = yield* queue.submit(Page, ["skip 1", "a"])
      yield* ended(queue, job)
      assert.deepStrictEqual((yield* queue.get(job)).labels, { skipped: 1 })
    }).pipe(Effect.scoped))

  it.effect("count the labels of a job whose kind is not run here, which a newer Engine on the same database may run", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      const runner = yield* openQueueOn(storage, [linking({})])
      const job = yield* runner.submit(Page, ["skip 1", "skip 2", "a"])
      yield* ended(runner, job)
      const reader = yield* openQueueOn(storage, [JobQueue.handle(Plain, Effect.succeed)])
      assert.deepStrictEqual((yield* reader.get(job)).labels, { skipped: 2 })
    }).pipe(Effect.scoped))

  it.live("read no column of an item's row past its status for a job's summary, so that no outcome is read on the way to a label", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Each statement that reads the items' table while a summary is read,
      // compiled to its SQL and its parameters.
      let reading = false
      const read: Array<readonly [string, ReadonlyArray<unknown>]> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const statement: unknown = Reflect.apply(target, self, args)
          const [strings] = args
          const compiled: unknown = reading && Array.isArray(strings) && strings[0]?.trimStart().startsWith("SELECT") &&
              strings.join("").includes("job_items") &&
              typeof statement === "object" && statement !== null && "compile" in statement &&
              typeof statement.compile === "function"
            ? statement.compile()
            : undefined
          if (Array.isArray(compiled) && typeof compiled[0] === "string" && Array.isArray(compiled[1])) {
            read.push([compiled[0], compiled[1]])
          }
          return statement
        }
      })
      const queue = yield* openQueueOn({ ...storage, sql }, [linking({ a: ["skip 1"] })])
      const job = yield* queue.submit(Page, ["a", "skip 2", "label x"])
      yield* ended(queue, job)
      reading = true
      const summary = yield* queue.get(job)
      yield* queue.list
      yield* queue.cancel(job)
      reading = false
      assert.deepStrictEqual(summary.labels, { skipped: 2, x: 1 })
      // The table's own pages, which a cursor opened on its root page reads,
      // and its columns by their places, `status` before `outcome`.
      const [table] = yield* storage.sql<{ readonly rootpage: number }>`SELECT rootpage FROM sqlite_schema
        WHERE type = 'table' AND name = 'job_items'`
      const columns = yield* storage.sql<{ readonly cid: number; readonly name: string }>`SELECT cid, name
        FROM pragma_table_info('job_items')`
      const place = (name: string) => columns.find((column) => column.name === name)?.cid ?? -1
      assert.isDefined(table)
      assert.isBelow(place("status"), place("outcome"))
      // The summary's statement among those read: the check is not passed by
      // reading none.
      assert.isTrue(read.some(([text]) => text.includes("AS labels")))
      for (const [text, params] of read) {
        const program = yield* storage.sql.unsafe<
          { readonly opcode: string; readonly p1: number; readonly p2: number }
        >(`EXPLAIN ${text}`, params)
        const cursors = new Set(
          program.filter(({ opcode, p2 }) => opcode === "OpenRead" && p2 === table?.rootpage).map(({ p1 }) => p1)
        )
        const past = program.filter(({ opcode, p1, p2 }) =>
          opcode === "Column" && cursors.has(p1) && p2 > place("status")
        )
        assert.deepStrictEqual(past.map(({ p2 }) => columns.find((column) => column.cid === p2)?.name), [], text)
      }
    }).pipe(Effect.scoped))

  it.live("read a part's adds in the part's own statement, from its items' rows, and none of the job's events", () =>
    Effect.gen(function*() {
      const storage = yield* memoryStorage
      // Each statement the queue runs as it reads a part, by its text.
      let reading = false
      const read: Array<string> = []
      const sql = new Proxy(storage.sql, {
        apply: (target, self, args: Parameters<typeof storage.sql>) => {
          const [strings] = args
          if (reading && Array.isArray(strings)) read.push(strings.join("?"))
          return Reflect.apply(target, self, args)
        }
      })
      const pages = Array.from({ length: 300 }, (_, index) => `p${index}`)
      const queue = yield* openQueueOn({ ...storage, sql }, [
        linking(Object.fromEntries(pages.map((page) => [page, [`${page} next`]])))
      ])
      const job = yield* queue.submit(Page, pages)
      yield* ended(queue, job)
      reading = true
      const part = yield* queue.items(Page, job, { after: 99, limit: 10 })
      reading = false
      assert.deepStrictEqual(
        part.items.map((item) => [item.input, item.adds]),
        pages.slice(100, 110).map((page) => [page, { added: 1, dropped: 0 }])
      )
      // One statement reads the items, their counts among them, so that no
      // removal of the job's events between two reads can leave a part
      // without its counts; and no statement reads the events.
      const itemsRead = read.filter((text) => text.includes("FROM job_items i JOIN job_item_inputs q"))
      assert.strictEqual(itemsRead.length, 1)
      assert.isFalse(read.some((text) => text.includes("job_events")))
    }).pipe(Effect.scoped))
})
