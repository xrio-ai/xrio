// SPDX-License-Identifier: AGPL-3.0-only
import { assert, beforeEach, describe, it, layer } from "@effect/vitest"
import { childrenOf, endsWithin, idleProcess, startOf, stillStarted } from "@xrio-dev/driver/test/Processes"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Queue,
  Schedule,
  Scheduler,
  Schema,
  Scope,
  Tracer
} from "effect"
import { TestClock } from "effect/testing"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { Format } from "xrio-contract"
import * as Content from "../src/Content.ts"
import { UnreadableContent } from "../src/Errors.ts"
import * as Rpcs from "../src/Rpcs.ts"
import * as Workers from "../src/Workers.ts"
import { type Block, inflatingPdfOf, layOut, pdfOf, type Run } from "./Pdfs.ts"

const pdfUrl = "https://example.com/reports/rivers.pdf"

/** Numbers in one array, which a reader builds in its heap before it draws them. */
const numbers = { filler: "0 ", open: "[", close: "] TJ" }

/**
 * The start of each reader a case has taken, by its process ID, on Linux, as
 * `startOf` read it when the case took it: so that a reader the pool started
 * in the place of one that ended, given its ID, is not taken for it. Only
 * the reader a case takes is noted, so that a later look for another leaves
 * the start of one taken before as it was.
 */
const readerStarts = new Map<number, string | undefined>()

// Each case notes the readers it takes afresh, so that a reader of this case is never checked against a start an
// earlier case noted for its ID.
beforeEach(() => readerStarts.clear())

/**
 * Notes `processId`, a reader the case has just taken, with its start
 * (`readerStarts`). An ID already noted keeps the start it was first noted
 * with: a reader the pool started in an earlier one's place, given its ID,
 * then matches neither, so that a case that signals either by that ID fails
 * instead of signalling the other.
 */
const noteReader = (processId: number) => {
  if (!readerStarts.has(processId)) readerStarts.set(processId, startOf(processId))
  return processId
}

/**
 * The process IDs of the worker processes this test's process runs with a
 * heap of `heapMb`: a heap a test gives the readers it makes alone, so that
 * they are told from the shared Content service's, which can start again
 * meanwhile.
 */
const readerPids = (heapMb: number): ReadonlyArray<number> => childWorkers(`max-old-space-size=${heapMb} .*`)

/**
 * The process IDs of this test's process's children whose command lines
 * match `pattern` and then run a worker (`childrenOf`).
 */
const childWorkers = (pattern: string): ReadonlyArray<number> => childrenOf(process.pid, `${pattern}Worker.ts`)

/** The one reader with a heap of `heapMb` started since `before`, taken, with its start noted (`noteReader`). */
const startedSince = (heapMb: number, before: ReadonlyArray<number>) => {
  const [started] = readerPids(heapMb).filter((pid) => !before.includes(pid))
  assert.isDefined(started)
  return noteReader(started ?? 0)
}

/**
 * Whether `processId` is still the reader the case took with that ID: one of
 * this process's running workers, and, on Linux, with the start noted as the
 * case took it (`readerStarts`, `stillStarted`), which a start that could not
 * be read never matches. Elsewhere, where no start is read, a reader the pool
 * started in its place with its ID would pass, a process this test's own
 * process started.
 */
const stillReader = (processId: number) =>
  childWorkers("").includes(processId) && stillStarted(processId, readerStarts.get(processId))

/**
 * Sends `signal` to `processId`, a reader the case took and expects to be
 * running, only while it is still that reader (`stillReader`), checked in
 * the same synchronous step as the signal. Node collects a child only
 * between such steps, so a reader that passes keeps its ID until the signal;
 * one that does not fails the case instead.
 */
const signalReader = (processId: number, signal: NodeJS.Signals) => {
  assert.isTrue(stillReader(processId), `the reader ${processId} the case took is no longer running`)
  process.kill(processId, signal)
}

/**
 * A hold on readers' starts, for `Workers.make`'s `beforeAnswering`: once
 * `arm` runs, each reader's process that answers is held before the pool
 * takes it for one that answers, until `release` names it, and `next` gives
 * the next one held, once it is, within 30 seconds. A reader is held only
 * once the pool has seen its last process end, since its next process starts
 * only then.
 */
const answersHeld = () =>
  Effect.gen(function*() {
    let armed = false
    const held = yield* Queue.unbounded<number>()
    const gates = new Map<number, Deferred.Deferred<void>>()
    const gateOf = (processId: number) => {
      const gate = gates.get(processId) ?? Deferred.makeUnsafe<void>()
      gates.set(processId, gate)
      return gate
    }
    return {
      beforeAnswering: (processId: number | undefined) =>
        Effect.suspend(() =>
          !armed || processId === undefined
            ? Effect.void
            : Effect.andThen(Queue.offer(held, noteReader(processId)), Deferred.await(gateOf(processId)))
        ),
      arm: Effect.sync(() => void (armed = true)),
      next: Queue.take(held).pipe(Effect.timeout("30 seconds")),
      release: (processId: number) => Deferred.succeed(gateOf(processId), undefined)
    }
  })

/** A failure to ask whether a process the test started is there. */
class SignalFailed extends Schema.TaggedError<SignalFailed>()("SignalFailed", {
  processId: Schema.Number,
  cause: Schema.Defect()
}) {}

/**
 * Whether a process has the id `processId`, as signal 0 asks, which sends
 * nothing. A process already gone (`ESRCH`) answers false; any other failure,
 * such as no permission to signal the process, is passed on as
 * `SignalFailed`.
 */
const isThere = (processId: number) =>
  Effect.try({
    try: () => process.kill(processId, 0),
    catch: (cause) => new SignalFailed({ processId, cause })
  }).pipe(
    Effect.catchIf(
      (failed) => Predicate.hasProperty(failed.cause, "code") && failed.cause.code === "ESRCH",
      () => Effect.succeed(false)
    )
  )

/** Waits, within 30 seconds, until `processId` is gone, as the system has reaped it. */
const reaped = (processId: number) =>
  isThere(processId).pipe(
    Effect.repeat({ until: (there) => !there, schedule: Schedule.spaced("1 millis") }),
    Effect.timeout("30 seconds")
  )

/**
 * `SIGCONT` sent to `processId`, a stopped reader, which may have ended
 * already: then it is sent nothing, since it is checked as `signalReader`
 * checks one (`stillReader`).
 */
const goingOn = (processId: number) =>
  Effect.sync(() => {
    if (stillReader(processId)) process.kill(processId, "SIGCONT")
  })

/** `live`, with `replaced` in place of what it names. */
const replacing = (live: Clock.Clock, replaced: Partial<Clock.Clock>): Clock.Clock => ({
  currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
  currentTimeMillis: live.currentTimeMillis,
  currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
  currentTimeNanos: live.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: live.monotonicTimeNanos,
  sleep: (duration) => live.sleep(duration),
  ...replaced
})

/** `live`, but for its sleeps for which `noted` is true, each of which first adds `name` to `asleep`. */
const sleepsNoted = (
  live: Clock.Clock,
  asleep: Set<string>,
  name: string,
  noted: (duration: Duration.Duration) => boolean
): Clock.Clock =>
  replacing(live, {
    sleep: (duration) =>
      Effect.andThen(
        Effect.sync(() => {
          if (noted(duration)) asleep.add(name)
        }),
        live.sleep(duration)
      )
  })

/**
 * `live`, but for its sleeps, each shorter than a second of which first
 * adds `name` to `asleep`: the pool's pause while a read has no reader to
 * take, which says it waits. A read that took a reader, even one that does
 * not answer, times that reader's start in 30 seconds instead, which is not
 * counted, so that a read that took a reader too early is never seen
 * waiting.
 */
const sleepsTold = (live: Clock.Clock, asleep: Set<string>, name: string): Clock.Clock =>
  sleepsNoted(live, asleep, name, (duration) => Duration.isLessThan(duration, Duration.seconds(1)))

/**
 * `live`, but for its sleeps of 30 seconds or more, each of which first adds
 * `name` to `timed`: a read's wait for its reader to answer, which it times
 * only once that reader is built, and the pool's cleanup of it registered.
 */
const startsTimed = (live: Clock.Clock, timed: Set<string>, name: string): Clock.Clock =>
  sleepsNoted(live, timed, name, (duration) => !Duration.isLessThan(duration, Duration.seconds(30)))

/** Waits, within 30 seconds, until `check` is true, looking every millisecond. */
const until = (check: () => boolean) =>
  Effect.sync(check).pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("1 millis") }),
    Effect.timeout("30 seconds")
  )

/** Waits, within 30 seconds, until every one of `names` is in `asleep`. */
const allAsleep = (asleep: ReadonlySet<string>, names: ReadonlyArray<string>) =>
  until(() => names.every((name) => asleep.has(name)))

/**
 * Waits, within 30 seconds, until the pool would make a read wait: its
 * least busy reader has a read in hand, or does not answer.
 */
const untilBusy = (readers: { readonly wouldWait: () => boolean }) => until(readers.wouldWait)

/** A pool of `size` PDF readers with a heap of `heapMb`, whose readers' starts the test can hold (`answersHeld`). */
const heldPool = (heapMb: number, size = 2) =>
  Effect.gen(function*() {
    const holds = yield* answersHeld()
    const readers = yield* Workers.make({ size, heapMb, startFirst: false, beforeAnswering: holds.beforeAnswering })
    return { holds, readers }
  })

/**
 * `read`, in a fiber of its own, once it is seen waiting for a reader
 * (`sleepsTold`), on `clock`, the live one unless given.
 */
const seenWaiting = <A, E, R>(read: Effect.Effect<A, E, R>, clock?: Clock.Clock) =>
  Effect.gen(function*() {
    const asleep = new Set<string>()
    const on = clock ?? (yield* Clock.Clock)
    const fiber = yield* Effect.forkChild(read.pipe(Effect.provideService(Clock.Clock, sleepsTold(on, asleep, "read"))))
    yield* allAsleep(asleep, ["read"])
    return fiber
  })

/** The order in which reads ended, as `ended(name)` notes each. */
const endings = () => {
  const order: Array<string> = []
  return { order, ended: (name: string) => Effect.tap(() => Effect.sync(() => void order.push(name))) }
}

/**
 * A scheduler whose dispatch the test can hold: while held, what it is
 * given to run waits, and runs once it is released.
 */
const heldScheduler = () => {
  let holding = false
  const waiting: Array<() => void> = []
  const scheduler = new Scheduler.MixedScheduler("async", (run) => {
    if (holding) waiting.push(run)
    else setImmediate(run)
    return () => {}
  })
  return {
    scheduler,
    hold: () => {
      holding = true
    },
    release: () => {
      holding = false
      for (const run of waiting.splice(0)) setImmediate(run)
    }
  }
}

/** How a read fails once the pool has closed before a reader read its page. */
const closedReading = new UnreadableContent({ reason: "the workers closed before the page could be read" })

/** `read`, yielding to other fibers before each step it takes. */
const yielding = (read: Effect.Effect<string, unknown>) => Effect.provideService(read, Scheduler.MaxOpsBeforeYield, 1)

/**
 * `test`, a test clock, but for its wall time, set ahead by the
 * milliseconds `ahead` gives, as a time sync can step it; its monotonic
 * time and its sleeps are `test`'s, which move only as the test adjusts it.
 */
const aheadOf = (test: Clock.Clock, ahead: () => number): Clock.Clock => {
  const wall = () => test.currentTimeMillisUnsafe() + ahead()
  return replacing(test, {
    currentTimeMillisUnsafe: wall,
    currentTimeMillis: Effect.sync(wall),
    currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n)
  })
}

/**
 * Moves `test` on 10 ms at a time, `steps` times at most, until `done`, with
 * a live millisecond between steps, so that a worker's answers, which come
 * in live time, are read between them.
 */
const stepping = (test: TestClock.TestClock, steps: number, done: () => boolean = () => false) =>
  Effect.gen(function*() {
    for (let step = 0; step < steps && !done(); step++) {
      yield* test.adjust("10 millis")
      yield* Effect.sleep("1 millis")
    }
  })

/** The limit on writable memory a PDF reader runs under, in a process set up by the shell commands `setUp`. */
const limitOf = (setUp: string) =>
  execFileSync("sh", [
    "-c",
    `${setUp}exec "$0" "$1"`,
    process.execPath,
    fileURLToPath(new URL("./PdfReadersProcess.ts", import.meta.url))
  ], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim()

// Each group of tests reads its PDFs with one Content service, whose readers
// start once for all of them rather than once a test; the first group's on
// the live clock, as its tests that time readers need.

/** A PDF's Formats as a Fetch makes them: the HTML of its text, rendered whole. */
const renderPdf = (pdf: Uint8Array, formats: ReadonlyArray<Format> = ["markdown", "text", "metadata"]) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const html = yield* content.readPdf(pdf)
    return yield* content.render({ html, url: pdfUrl }, { formats, fullPage: true, mode: "http" })
  })

/** Why reading a PDF failed, with the Content service. */
const refusal = (pdf: Uint8Array) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* Effect.flip(content.readPdf(pdf))
  })

const rivers: ReadonlyArray<Block> = [
  { heading: 1, text: "Rivers of Europe" },
  {
    paragraph:
      "The Danube rises in the Black Forest and flows east through ten countries, past Vienna, Budapest and Belgrade, before it reaches the Black Sea."
  },
  { heading: 2, text: "Where they end" },
  { bullet: "The Danube reaches the Black Sea through its delta." },
  {
    bullet:
      "The Rhine reaches the North Sea, after a long journey north from the Alps through Switzerland, Germany and the Netherlands."
  },
  { heading: 3, text: "How to read the table" },
  { numbered: "Find the river." },
  { numbered: "Read its length." },
  { paragraph: "Lengths are in kilometres." }
]

const riversMarkdown = [
  "# Rivers of Europe",
  "The Danube rises in the Black Forest and flows east through ten countries, past Vienna, Budapest and Belgrade, before it reaches the Black Sea.",
  "## Where they end",
  "- The Danube reaches the Black Sea through its delta.\n- The Rhine reaches the North Sea, after a long journey north from the Alps through Switzerland, Germany and the Netherlands.",
  "### How to read the table",
  "- 1\\. Find the river.\n- 2\\. Read its length.",
  "Lengths are in kilometres."
].join("\n\n")

const riversText = [
  "Rivers of Europe",
  "The Danube rises in the Black Forest and flows east through ten countries, past Vienna, Budapest and Belgrade, before it reaches the Black Sea.",
  "Where they end",
  "The Danube reaches the Black Sea through its delta.\nThe Rhine reaches the North Sea, after a long journey north from the Alps through Switzerland, Germany and the Netherlands.",
  "How to read the table",
  "1. Find the river.\n2. Read its length.",
  "Lengths are in kilometres."
].join("\n\n")

/** Words as a reader counts them, in any language, in order. */
const segmenter = new Intl.Segmenter("und", { granularity: "word" })
const wordsOf = (text: string) =>
  [...segmenter.segment(text)].filter((part) => part.isWordLike).map((part) => part.segment)

/** One page's Markdown, as a Fetch makes it. */
const renderPage = (page: ReadonlyArray<Run>) => renderPdf(pdfOf({ pages: [page] }), ["markdown"])

/** Runs of body text, one a line, from `y`, at the usual spacing. */
const bodyLines = (lines: ReadonlyArray<string>, x: number, y: number): Array<Run> =>
  lines.map((text, index) => ({ text, x, y: y + index * 14, size: 11 }))

layer(Content.layer, { excludeTestServices: true })("Content.readPdf", (it) => {
  it.effect("reads headings, paragraphs and lists in reading order, with the title and language the PDF names", () =>
    Effect.gen(function*() {
      const rendered = yield* renderPdf(pdfOf({ title: "Rivers", language: "en-GB", pages: layOut(rivers) }))
      assert.deepStrictEqual(rendered, {
        markdown: riversMarkdown,
        text: riversText,
        metadata: { title: "Rivers", language: "en-GB" }
      })
    }))

  it.effect("reads two columns one after the other, as the content stream draws them", () =>
    Effect.gen(function*() {
      // Each column's lines sit at the same heights as the other's.
      const page = [
        ...bodyLines(["The left column starts the text", "and ends its first paragraph."], 72, 100),
        ...bodyLines(["The right column goes on with", "the second paragraph."], 320, 100)
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "The left column starts the text and ends its first paragraph.\n\nThe right column goes on with the second paragraph."
      )
    }))

  it.effect(
    "keeps page numbers where they stand, between a paragraph's halves, and starts a paragraph at an indent",
    () =>
      Effect.gen(function*() {
        const first = [
          ...bodyLines(
            [
              "A paragraph that runs to the foot of the page, where its sentence is cut off by",
              "the page break, and where the page's number sits below it, centered on its line,"
            ],
            72,
            680
          ),
          { text: "1", x: 300, y: 760, size: 9 }
        ]
        const second = [
          { text: "2", x: 300, y: 40, size: 9 },
          ...bodyLines(["goes on at the top of the next page, and ends there.", ""], 72, 86),
          // A first line indented by more than its size, with no gap above it.
          ...bodyLines(
            [
              "Another paragraph starts at an indent, without a gap above it, and wraps",
              "onto a second line."
            ],
            72,
            100
          ).map((run, index) => index === 0 ? { ...run, x: 96 } : run)
        ]
        const rendered = yield* renderPdf(pdfOf({ pages: [first, second] }), ["markdown"])
        assert.strictEqual(
          rendered.markdown,
          // A page number cannot be told from a number in the text, so it stays, and parts the paragraph.
          "A paragraph that runs to the foot of the page, where its sentence is cut off by the page break, and where the page's number sits below it, centered on its line,\n\n1 2\n\ngoes on at the top of the next page, and ends there.\n\nAnother paragraph starts at an indent, without a gap above it, and wraps onto a second line."
        )
      })
  )

  it.effect("starts a paragraph after a line that ends short of where a line wraps, at the usual spacing", () =>
    Effect.gen(function*() {
      const lines = [
        "The first paragraph fills its first line out to the right margin, as wrapped lines do, and",
        "then ends short.",
        "The second one follows at the same spacing, with no gap or indent to mark it."
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [bodyLines(lines, 72, 100)] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "The first paragraph fills its first line out to the right margin, as wrapped lines do, and then ends short.\n\nThe second one follows at the same spacing, with no gap or indent to mark it."
      )
    }))

  it.effect("keeps numbers at pages' feet that count up page by page, as years may", () =>
    Effect.gen(function*() {
      const pages = ["2025", "2026"].map((year) => [
        { text: "Survey year", x: 72, y: 700, size: 11 },
        { text: year, x: 72, y: 740, size: 11 }
      ])
      const rendered = yield* renderPdf(pdfOf({ pages }), ["text"])
      assert.deepStrictEqual(wordsOf(rendered.text ?? ""), ["Survey", "year", "2025", "Survey", "year", "2026"])
    }))

  it.effect("keeps a line-ending hyphen and the space after it, as a hyphen may stand for a word left out", () =>
    Effect.gen(function*() {
      const lines = [
        "A long river and its many tributaries drain a basin that a well-",
        "known survey mapped in detail, measuring both the high-",
        "and low-pressure systems over it."
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [bodyLines(lines, 72, 100)] }), ["text"])
      assert.strictEqual(
        rendered.text,
        "A long river and its many tributaries drain a basin that a well- known survey mapped in detail, measuring both the high- and low-pressure systems over it."
      )
    }))

  it.effect("keeps a footnote mark on its line, raised as LaTeX raises one, within a line or at its end", () =>
    Effect.gen(function*() {
      // 7 pt, raised about 4.1 pt above 10 pt text.
      const page = [
        { text: "The river", x: 72, y: 100, size: 10 },
        { text: "1", x: 111.5, y: 95.9, size: 7 },
        { text: "flows east to the sea, past farms, towns and old stone bridges, and", x: 118, y: 100, size: 10 },
        { text: "into the delta.", x: 72, y: 112, size: 10 },
        { text: "2", x: 136, y: 107.9, size: 7 }
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["text"])
      assert.strictEqual(
        rendered.text,
        "The river 1 flows east to the sea, past farms, towns and old stone bridges, and into the delta. 2"
      )
    }))

  it.effect("keeps a number at a page's foot that no other page's number confirms", () =>
    Effect.gen(function*() {
      const page = [
        { text: "Invoice total", x: 72, y: 700, size: 11 },
        { text: "42", x: 72, y: 740, size: 11 }
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["text"])
      // A page of two lines has no spacing but theirs to go by, so they read as one paragraph.
      assert.strictEqual(rendered.text, "Invoice total 42")
    }))

  it.effect("reads a page of one column top to bottom, whatever order its content stream draws it in", () =>
    Effect.gen(function*() {
      // The paragraph is drawn first, and the heading above it after.
      const page = [
        ...bodyLines(
          [
            "The paragraph under the heading is drawn first, though it sits below the heading,",
            "as a producer that adds its headings last may draw it."
          ],
          72,
          130
        ),
        { text: "Heading at the top", x: 72, y: 100, size: 22 }
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "# Heading at the top\n\nThe paragraph under the heading is drawn first, though it sits below the heading, as a producer that adds its headings last may draw it."
      )
    }))

  it.effect("keeps a number that is the page's text, as a heading or a paragraph's last line", () =>
    Effect.gen(function*() {
      const page = [
        { text: "2026", x: 72, y: 200, size: 22 },
        ...bodyLines(
          [
            "The answer to the question the survey asked of every river in the basin was",
            "42"
          ],
          72,
          230
        )
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "# 2026\n\nThe answer to the question the survey asked of every river in the basin was 42"
      )
    }))

  it.effect("reads numbered headings as headings that keep their numbers", () =>
    Effect.gen(function*() {
      const page = [
        { text: "1. Introduction", x: 72, y: 100, size: 16 },
        ...bodyLines(["The rivers of the basin are listed here.", ""], 72, 124),
        { text: "2. Results", x: 72, y: 160, size: 16 },
        ...bodyLines(["Each river's length was measured twice.", ""], 72, 184)
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "# 1. Introduction\n\nThe rivers of the basin are listed here.\n\n# 2. Results\n\nEach river's length was measured twice."
      )
    }))

  it.effect("reads an initial or a dash at a paragraph's edge, in a line that runs on, as the paragraph's text", () =>
    Effect.gen(function*() {
      const lines = [
        "The survey of the delta was carried out over two springs by the field team of",
        "J. Smith, who mapped each of its channels and the small islands between them,",
        "– and the marshes – before the floods of the second spring came."
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [bodyLines(lines, 72, 100)] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "The survey of the delta was carried out over two springs by the field team of J. Smith, who mapped each of its channels and the small islands between them, – and the marshes – before the floods of the second spring came."
      )
    }))

  it.effect("joins a list item, or a paragraph that goes on with a capital, that a page break cuts", () =>
    Effect.gen(function*() {
      // Long enough to run onto a second page, where the next item's bullet sits left of its text.
      const long = Array.from({ length: 900 }, () => "river").join(" ")
      const pages = layOut([{ bullet: long }, { bullet: "The next item." }])
      assert.lengthOf(pages, 2)
      const item = yield* renderPdf(pdfOf({ pages }), ["markdown"])
      assert.strictEqual(item.markdown, `- ${long}\n- The next item.`)
      const first = bodyLines(
        [
          "A paragraph that fills each of its lines out to the right margin, as wrapped lines",
          "do, and reaches the foot of the page, where it says that the river flows through"
        ],
        72,
        700
      )
      const second = bodyLines(["Austria and then Hungary.", ""], 72, 86)
      const paragraph = yield* renderPdf(pdfOf({ pages: [first, second] }), ["markdown"])
      assert.strictEqual(
        paragraph.markdown,
        "A paragraph that fills each of its lines out to the right margin, as wrapped lines do, and reaches the foot of the page, where it says that the river flows through Austria and then Hungary."
      )
    }))

  it.effect("reads two columns whose lines are staggered one after the other, as the stream draws them", () =>
    Effect.gen(function*() {
      const page = [
        ...[
          "The left column starts here and ends",
          "with the river Danube."
        ].map((text, index) => ({ text, x: 72, y: 100 + index * 16, size: 11 })),
        ...[
          "The right column starts here and ends",
          "with the river Rhine."
        ].map((text, index) => ({ text, x: 330, y: 108 + index * 16, size: 11 }))
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["text"])
      assert.strictEqual(
        rendered.text,
        "The left column starts here and ends with the river Danube.\n\nThe right column starts here and ends with the river Rhine."
      )
    }))

  it.effect("keeps a heading of nothing but a number in the top margin", () =>
    Effect.gen(function*() {
      const page = [
        { text: "2026", x: 72, y: 72, size: 22 },
        ...bodyLines(
          [
            "The year the survey of the basin's rivers was carried out, from the delta up to",
            "the springs."
          ],
          72,
          110
        )
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "# 2026\n\nThe year the survey of the basin's rivers was carried out, from the delta up to the springs."
      )
    }))

  it.effect("starts a list after a line that ends with a colon, set flush with the text above", () =>
    Effect.gen(function*() {
      const lines = [
        "The survey of the delta found two things, which the field team reported to the",
        "council:",
        "1. The river is longer than mapped.",
        "2. Its delta is growing."
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [bodyLines(lines, 72, 100)] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "The survey of the delta found two things, which the field team reported to the council:\n\n- 1\\. The river is longer than mapped.\n- 2\\. Its delta is growing."
      )
    }))

  it.effect("reads a page turned half a turn as it shows, upright", () =>
    Effect.gen(function*() {
      const page = [
        { text: "Heading at the top", x: 72, y: 100, size: 22 },
        ...bodyLines(
          [
            "The page is turned half a turn, and its text drawn upside down, so that it shows",
            "upright, heading first."
          ],
          72,
          135
        )
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page], rotated: true }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "# Heading at the top\n\nThe page is turned half a turn, and its text drawn upside down, so that it shows upright, heading first."
      )
    }))

  it.effect("reads Japanese text set in a font that needs a predefined character map", () =>
    Effect.gen(function*() {
      const page = [{ text: "日本の川と湖", x: 72, y: 100, size: 11, japanese: true }]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["text"])
      assert.strictEqual(rendered.text, "日本の川と湖")
    }))

  it.effect("reads a centered heading drawn after its paragraph first, beside the paragraph's short last line", () =>
    Effect.gen(function*() {
      const page = [
        ...bodyLines(
          [
            "This paragraph sits under the centered heading and is drawn before that heading.",
            "It ends here."
          ],
          72,
          130
        ),
        { text: "Abstract", x: 270, y: 100, size: 22 }
      ]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(
        rendered.markdown,
        "# Abstract\n\nThis paragraph sits under the centered heading and is drawn before that heading. It ends here."
      )
    }))

  it.effect("reads an initial that opens a paragraph as its text, with no list around it", () =>
    Effect.gen(function*() {
      const page = [{ text: "J. Smith surveyed the river and published the results.", x: 72, y: 100, size: 11 }]
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown", "text"])
      assert.deepStrictEqual(rendered, {
        markdown: "J. Smith surveyed the river and published the results.",
        text: "J. Smith surveyed the river and published the results."
      })
    }))

  it.effect("reads a lettered or roman list whose items wrap as a list", () =>
    Effect.gen(function*() {
      for (const [first, second] of [["a.", "b."], ["i.", "ii."]]) {
        const page = [
          {
            text: `${first} The first finding is that the river runs farther than the survey of the basin`,
            x: 72,
            y: 100,
            size: 11
          },
          { text: "had mapped it.", x: 88, y: 114, size: 11 },
          {
            text: `${second} The second finding is that its delta is growing, year by year, into the`,
            x: 72,
            y: 128,
            size: 11
          },
          { text: "sea.", x: 88, y: 142, size: 11 }
        ]
        const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
        assert.strictEqual(
          rendered.markdown,
          `- ${first} The first finding is that the river runs farther than the survey of the basin had mapped it.\n- ${second} The second finding is that its delta is growing, year by year, into the sea.`,
          first
        )
      }
    }))

  it.effect("reads an initial beside a list of numbers or bullets as the paragraph's text", () =>
    Effect.gen(function*() {
      // A numbered item, then a paragraph that opens with an initial, apart from it, and the other way round.
      const item = { text: "1. Survey the river.", x: 80, size: 11 }
      const initial = { text: "J. Smith published the results.", x: 72, size: 11 }
      assert.strictEqual(
        (yield* renderPage([{ ...item, y: 100 }, { ...initial, y: 150 }])).markdown,
        "- 1\\. Survey the river.\n\nJ. Smith published the results."
      )
      assert.strictEqual(
        (yield* renderPage([{ ...initial, y: 100 }, { ...item, y: 150 }])).markdown,
        "J. Smith published the results.\n\n- 1\\. Survey the river."
      )
      // A paragraph that opens with an initial and introduces bullets, and one that follows them.
      const bullets = [
        { text: "• The Danube", x: 80, y: 114, size: 11 },
        { text: "• The Rhine", x: 80, y: 128, size: 11 }
      ]
      assert.strictEqual(
        (yield* renderPage([
          { text: "J. Smith listed the rivers the survey mapped:", x: 72, y: 100, size: 11 },
          ...bullets
        ]))
          .markdown,
        "J. Smith listed the rivers the survey mapped:\n\n- The Danube\n- The Rhine"
      )
      assert.strictEqual(
        (yield* renderPage([...bullets, { text: "J. Smith mapped both deltas.", x: 72, y: 150, size: 11 }])).markdown,
        "- The Danube\n- The Rhine\n\nJ. Smith mapped both deltas."
      )
    }))

  it.effect("reads letters, roman numerals and parentheses as list markers", () =>
    Effect.gen(function*() {
      const items = ["a. The first", "b. The second", "iv) The fourth", "(c) The third"]
      const page = items.map((text, index) => ({ text, x: 80, y: 100 + index * 14, size: 11 }))
      const rendered = yield* renderPdf(pdfOf({ pages: [page] }), ["markdown"])
      assert.strictEqual(rendered.markdown, "- a. The first\n- b. The second\n- iv) The fourth\n- (c) The third")
    }))

  it.effect("reads a PDF encrypted with an owner password alone, as anyone can open it", () =>
    Effect.gen(function*() {
      const pdf = pdfOf({
        title: "Rivers",
        pages: layOut(rivers),
        encryption: { userPassword: "", ownerPassword: "owner" }
      })
      assert.deepStrictEqual(yield* renderPdf(pdf, ["markdown", "metadata"]), {
        markdown: riversMarkdown,
        metadata: { title: "Rivers" }
      })
    }))

  it.effect("refuses a PDF that needs a password to open", () =>
    Effect.gen(function*() {
      const pdf = pdfOf({ pages: layOut(rivers), encryption: { userPassword: "user", ownerPassword: "owner" } })
      assert.deepInclude(yield* refusal(pdf), { _tag: "UnreadablePdf", reason: "needsPassword" })
    }))

  it.effect("refuses a damaged PDF, or one cut short before its cross-reference table", () =>
    Effect.gen(function*() {
      const whole = Buffer.from(pdfOf({ pages: layOut(rivers) }))
      for (
        const pdf of [
          Buffer.from("%PDF-1.7\nnot a PDF at all"),
          whole.subarray(0, whole.indexOf("xref")),
          Buffer.alloc(0)
        ]
      ) {
        assert.deepInclude(yield* refusal(pdf), { _tag: "UnreadablePdf", reason: "damaged" })
      }
    }))

  it.effect("reads the other pages of a PDF whose page fails with the words of a refused allocation", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      // pdf.js fails the first page with `Bad filter name "Array buffer allocation failed"`, V8's words for an
      // allocation refused, which no allocation was: only one the reader saw refused makes a PDF too large.
      const html = yield* content.readPdf(
        pdfOf({ pages: [{ filterNotAName: "Array buffer allocation failed" }, ...layOut(rivers)] })
      )
      assert.include(html, "Rivers of Europe")
    }))

  it.effect("reads a page that is only an image as no text, keeping the title the PDF names", () =>
    Effect.gen(function*() {
      const pdf = pdfOf({ title: "Scanned letter", pages: [{ image: true }] })
      assert.deepStrictEqual(yield* renderPdf(pdf), { markdown: "", text: "", metadata: { title: "Scanned letter" } })
      const signals = yield* Effect.gen(function*() {
        const content = yield* Content.Content
        const html = yield* content.readPdf(pdf)
        return (yield* Effect.scoped(content.inspect({ html, url: pdfUrl }, { mode: "headless" }))).signals
      })
      assert.strictEqual(signals.words, 0)
    }))

  it.effect(
    "refuses a PDF whose streams inflate past its reader's memory as too large, and reads the PDFs after it",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        // A few megabytes that inflate to 4 GiB, past the reader's 2 GiB.
        const error = yield* Effect.flip(content.readPdf(inflatingPdfOf(4096)))
        assert.deepInclude(error, { _tag: "UnreadablePdf", reason: "tooLarge" })
        assert.include(yield* content.readPdf(pdfOf({ pages: layOut(rivers) })), "Rivers of Europe")
      }),
    { timeout: 120_000 }
  )

  it.effect(
    "refuses a PDF that runs its reader out of heap as too large",
    () =>
      Effect.gen(function*() {
        // An array of 33 million numbers, which the reader builds in its heap, far smaller than its budget,
        // so that V8 ends it, saying why, before its watch would.
        const readers = yield* Workers.make({ size: 1, heapMb: 64, memoryMiB: 2048, startFirst: false })
        const error = yield* Effect.flip(readers.readPdf(inflatingPdfOf(64, numbers)))
        assert.deepInclude(error, { _tag: "UnreadablePdf", reason: "tooLarge" })
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect("records each read of a PDF in its own span", () =>
    Effect.gen(function*() {
      const readers = yield* Workers.make({ size: 1, startFirst: false })
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options)
          spans.push(span)
          return span
        }
      })
      yield* readers.readPdf(pdfOf({ pages: layOut(rivers) })).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(spans.map((span) => span.name).filter((name) => name === "Content.readPdf"), [
        "Content.readPdf"
      ])
    }).pipe(Effect.scoped), { timeout: 60_000 })

  it.effect(
    "reads a PDF on the first reader free, rather than behind a slow one",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2016)
        const quick = pdfOf({ pages: layOut(rivers) })
        const html = yield* readers.readPdf(quick)
        const first = startedSince(2016, [])
        yield* Effect.all([readers.readPdf(quick), readers.readPdf(quick)], { concurrency: 2 })
        const second = startedSince(2016, [first])
        // The second ended, and the process that takes its place held, so that the slow PDF can only go to the
        // first, which is stopped while it holds it: it is not read until the case lets the first go on.
        yield* holds.arm
        signalReader(second, "SIGKILL")
        const secondAgain = yield* holds.next
        // Held by the stop, not by its size.
        const slow = yield* Effect.forkChild(readers.readPdf(quick))
        signalReader(first, "SIGSTOP")
        yield* untilBusy(readers)
        // The second let answer: two quick PDFs are read on it, the first reader free, rather than behind the
        // slow one, which is still in the first's hands after both.
        yield* holds.release(secondAgain)
        assert.deepStrictEqual(
          yield* Effect.all([readers.readPdf(quick), readers.readPdf(quick)], { concurrency: 2 }),
          [html, html]
        )
        assert.isUndefined(slow.pollUnsafe())
        signalReader(first, "SIGCONT")
        yield* Fiber.join(slow)
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "fails a PDF whose reader something else ended as the reader's failure, not as too large",
    () =>
      Effect.gen(function*() {
        const readers = yield* Workers.make({ size: 1, heapMb: 2001, memoryMiB: 2048, startFirst: false })
        // As something outside ends it, or a crash: neither says anything of the PDF.
        for (const signal of ["SIGKILL", "SIGABRT"] as const) {
          // The one reader running after the warm-up: the process before it was reaped before its end was
          // reported, so it is the only one.
          yield* readers.readPdf(pdfOf({ pages: layOut(rivers) }))
          const running = readerPids(2001)
          assert.lengthOf(running, 1)
          const reader = noteReader(running[0] ?? 0)
          // The reader stopped before it is given the PDF, so that it holds it until the signal, which a stopped
          // process takes once it goes on; SIGKILL ends it stopped or not.
          signalReader(reader, "SIGSTOP")
          const reading = yield* Effect.forkChild(Effect.flip(readers.readPdf(pdfOf({ pages: layOut(rivers) }))))
          // Once the PDF is in the reader's hands: counted on it, with only the pool's own steps, and no wait,
          // between that and its call's sending.
          yield* untilBusy(readers)
          signalReader(reader, signal)
          yield* goingOn(reader)
          const error = yield* Fiber.join(reading)
          assert.deepInclude(error, {
            _tag: "UnreadableContent",
            reason: `the worker reading the page ended with ${signal}`
          }, signal)
        }
        // The reader starts again, and reads.
        assert.include(yield* readers.readPdf(pdfOf({ pages: layOut(rivers) })), "Rivers of Europe")
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "reads a PDF on a reader that answers while another starts again, or as soon as one is free",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2002)
        const quick = pdfOf({ pages: layOut(rivers) })
        // The first reader alone, then both.
        const html = yield* readers.readPdf(quick)
        const first = startedSince(2002, [])
        yield* Effect.all([readers.readPdf(quick), readers.readPdf(quick)], { concurrency: 2 })
        const second = startedSince(2002, [first])
        // The first ended from outside, and the process that takes its place held before the pool takes it for
        // one that answers. That process starts only once the pool has seen the last one end, so by then it
        // takes the first for one that does not answer: the next PDF is read on the second, rather than wait
        // for the first to start.
        yield* holds.arm
        signalReader(first, "SIGKILL")
        const firstAgain = yield* holds.next
        assert.strictEqual(yield* readers.readPdf(quick), html)
        // The first is let answer, so that the slow PDF goes to it, the first free in order: with both idle,
        // the pool waits only if the first, which it would pick on a tie, does not answer.
        yield* holds.release(firstAgain)
        yield* Effect.sync(readers.wouldWait).pipe(
          Effect.repeat({ until: (waits) => !waits, schedule: Schedule.spaced("50 millis") })
        )
        // The first, given the slow PDF, stopped while it holds it; the second ended, and the process that takes
        // its place held. The next PDF, seen waiting before the first goes on, is read only if it waits for the
        // first, rather than go to the second and wait for its start; and it is read as soon as the first is
        // free, after the slow one.
        const { order, ended } = endings()
        // Held by the stop, not by its size.
        const slow = yield* Effect.forkChild(readers.readPdf(quick).pipe(ended("slow")))
        signalReader(firstAgain, "SIGSTOP")
        signalReader(second, "SIGKILL")
        yield* holds.next
        const next = yield* seenWaiting(readers.readPdf(quick).pipe(ended("next")))
        signalReader(firstAgain, "SIGCONT")
        yield* Fiber.join(slow)
        assert.strictEqual(yield* Fiber.join(next), html)
        assert.deepStrictEqual(order, ["slow", "next"])
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "reads two PDFs that wait together on the reader that answers first, one after the other",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2004)
        const quick = pdfOf({ pages: layOut(rivers) })
        const html = yield* readers.readPdf(quick)
        const first = startedSince(2004, [])
        yield* Effect.all([readers.readPdf(quick), readers.readPdf(quick)], { concurrency: 2 })
        const second = startedSince(2004, [first])
        // Each reader ended from outside, and the process that takes its place held before the pool takes it for
        // one that answers. That process starts only once the pool has seen the last one end, so once both are
        // held, it takes neither reader for one that answers, however late the system told it of the ends.
        yield* holds.arm
        signalReader(first, "SIGKILL")
        yield* holds.next
        signalReader(second, "SIGKILL")
        const secondAgain = yield* holds.next
        // Two PDFs wait together, each yielding before every step it takes, so that both look while the other
        // is between its steps; both are seen waiting before the second reader, not the first the pool would
        // pick on a tie, is let answer, and the first never is. Both are read only if neither read took a
        // reader before it answered, and the one that does not get the second waits for it, rather than for
        // the first to start: so both are read on the second, one after the other.
        const asleep = new Set<string>()
        const live = yield* Clock.Clock
        const reading = (name: string) =>
          Effect.forkChild(
            yielding(readers.readPdf(quick)).pipe(
              Effect.provideService(Clock.Clock, sleepsTold(live, asleep, name))
            )
          )
        const one = yield* reading("one")
        const other = yield* reading("other")
        yield* allAsleep(asleep, ["one", "other"])
        yield* holds.release(secondAgain)
        assert.deepStrictEqual(yield* Effect.all([Fiber.join(one), Fiber.join(other)]), [html, html])
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "takes no reader whose process ended while its start was held for one that answers, and holds the next in turn",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2017, 1)
        const quick = pdfOf({ pages: layOut(rivers) })
        const html = yield* readers.readPdf(quick)
        // The reader ended from outside, its next process held, and that one ended too while it is held, and
        // the end seen, before the hold is let go.
        yield* holds.arm
        signalReader(startedSince(2017, []), "SIGKILL")
        const ended = yield* holds.next
        signalReader(ended, "SIGKILL")
        yield* reaped(ended)
        yield* holds.release(ended)
        // The pool does not take the ended process for one that answers, and the process that takes its place is
        // held in turn; once it is let go, it reads.
        const after = yield* holds.next
        assert.notStrictEqual(after, ended)
        assert.isTrue(readers.wouldWait())
        yield* holds.release(after)
        assert.strictEqual(yield* readers.readPdf(quick), html)
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "waits for a reader by the monotonic clock, whatever the system's time does meanwhile",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2006)
        const quick = pdfOf({ pages: layOut(rivers) })
        const html = yield* readers.readPdf(quick)
        const first = startedSince(2006, [])
        yield* Effect.all([readers.readPdf(quick), readers.readPdf(quick)], { concurrency: 2 })
        const second = startedSince(2006, [first])
        // The second ended from outside, and the process that takes its place held before the pool takes it
        // for one that answers; the first, given a PDF, stopped while it holds it. The next PDF can be read only
        // on the first, once it goes on.
        yield* holds.arm
        signalReader(second, "SIGKILL")
        yield* holds.next
        // Held by the stop, not by its size.
        const slow = yield* Effect.forkChild(readers.readPdf(quick))
        signalReader(first, "SIGSTOP")
        // The next PDF waits on a test clock, which moves a second meanwhile, and whose wall time steps a minute
        // ahead once it is seen waiting, past the 30 s a reader is given to start. A wait timed by the wall would
        // give up on the first then and take the second, which never answers; timed by the monotonic clock, it
        // waits on.
        const test = yield* TestClock.make()
        let ahead = 0
        const next = yield* seenWaiting(readers.readPdf(quick), aheadOf(test, () => ahead))
        ahead = 60_000
        yield* stepping(test, 100)
        assert.isUndefined(next.pollUnsafe())
        // The first goes on, reads the slow PDF, and is free: the next PDF goes to it as the pool next looks, a
        // step of the test clock on.
        signalReader(first, "SIGCONT")
        yield* Fiber.join(slow)
        yield* stepping(test, 1_000, () => next.pollUnsafe() !== undefined)
        assert.strictEqual(yield* Fiber.join(next), html)
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "leaves one reader starting when the reads that started it are cut short",
    () =>
      Effect.gen(function*() {
        const readers = yield* Workers.make({ size: 1, heapMb: 2005, startFirst: false })
        const quick = pdfOf({ pages: layOut(rivers) })
        // The first read cut short as soon as the reader's process it started is up, while the start, each
        // step of it yielding, still goes on; the second finds that start, and starts no process of its own.
        const appeared: Array<boolean> = []
        for (let cut = 0; cut < 2; cut++) {
          const before = readerPids(2005)
          const reading = yield* Effect.forkChild(yielding(readers.readPdf(quick)))
          // The first process is waited for as long as it takes to appear; that the second read starts none is
          // seen over 3 seconds, a window load can only make it pass in, not fail.
          const found = yield* Effect.sync(() => readerPids(2005).filter((pid) => !before.includes(pid)).length).pipe(
            Effect.repeat({ until: (count) => count > 0, schedule: Schedule.spaced("1 millis") }),
            cut === 0 ? Effect.asSome : Effect.timeoutOption("3 seconds")
          )
          appeared.push(Option.isSome(found))
          yield* Fiber.interrupt(reading)
        }
        assert.deepStrictEqual(appeared, [true, false])
        assert.include(yield* readers.readPdf(quick), "Rivers of Europe")
        yield* Effect.sleep("1500 millis")
        assert.lengthOf(readerPids(2005), 1)
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "leaves one reader starting however early the reads that start it are cut short",
    () =>
      Effect.gen(function*() {
        const readers = yield* Workers.make({ size: 1, heapMb: 2007, startFirst: false })
        const quick = pdfOf({ pages: layOut(rivers) })
        // Each read, every step of it yielding, cut short a step later than the one before, 200 of them, so that
        // one cut falls between its start beginning and the start being kept for the reads after it.
        for (let steps = 0; steps < 200; steps++) {
          const reading = yield* Effect.forkChild(yielding(readers.readPdf(quick)))
          for (let step = 0; step < steps; step++) yield* Effect.yieldNow
          yield* Fiber.interrupt(reading)
        }
        assert.include(yield* readers.readPdf(quick), "Rivers of Europe")
        yield* Effect.sleep("1500 millis")
        assert.lengthOf(readerPids(2007), 1)
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "reads on the reader that answers rather than on one whose start a read cut short left going",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2010)
        const quick = pdfOf({ pages: layOut(rivers) })
        const html = yield* readers.readPdf(quick)
        const first = startedSince(2010, [])
        // The first takes a slow PDF, and is stopped while it holds it; meanwhile a read starts the second, and
        // is cut short once its process answers, which is held before the pool takes it for one that answers,
        // so that its start does not end.
        const { order, ended } = endings()
        // Held by the stop, not by its size.
        const slow = yield* Effect.forkChild(readers.readPdf(quick).pipe(ended("slow")))
        signalReader(first, "SIGSTOP")
        yield* untilBusy(readers)
        yield* holds.arm
        const cut = yield* Effect.forkChild(yielding(readers.readPdf(quick)))
        yield* holds.next
        yield* Fiber.interrupt(cut)
        // The next PDF, seen waiting before the first goes on, is read only if it waits for the first, rather
        // than for the start left going, and so after the slow one.
        const next = yield* seenWaiting(readers.readPdf(quick).pipe(ended("next")))
        signalReader(first, "SIGCONT")
        yield* Fiber.join(slow)
        assert.strictEqual(yield* Fiber.join(next), html)
        assert.deepStrictEqual(order, ["slow", "next"])
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "ends a read waiting on a reader's start when the pool closes before the start has run",
    () =>
      Effect.gen(function*() {
        const pool = yield* Scope.make()
        const readers = yield* Workers.make({ size: 1, heapMb: 2009, startFirst: false }).pipe(Scope.provide(pool))
        const reading = yield* Effect.forkChild(readers.readPdf(pdfOf({ pages: layOut(rivers) })))
        yield* Effect.yieldNow
        yield* Scope.close(pool, Exit.void)
        // Ended by the close, rather than left waiting for good on a start the close ended: the case's own time out
        // is what a read left waiting meets.
        assert.deepStrictEqual(yield* Effect.flip(Fiber.join(reading)), closedReading)
      }),
    { timeout: 60_000 }
  )

  it.effect(
    "ends a read waiting for a reader when the pool closes",
    () =>
      Effect.gen(function*() {
        const pool = yield* Scope.make()
        const readers = yield* Workers.make({ size: 1, heapMb: 2011, startFirst: false }).pipe(Scope.provide(pool))
        // Closed however the case ends, which ends the stopped reader too.
        yield* Effect.addFinalizer(() => Scope.close(pool, Exit.void))
        const quick = pdfOf({ pages: layOut(rivers) })
        yield* readers.readPdf(quick)
        // The one reader, given a PDF, stopped while it holds it, so that it reads it only once the pool has
        // closed, which ends it; another read waits for it meanwhile.
        const slow = yield* Effect.forkChild(readers.readPdf(quick))
        signalReader(startedSince(2011, []), "SIGSTOP")
        yield* untilBusy(readers)
        // The waiting read waits for its turn behind the held one, which no clock shows: given a moment to take
        // its place, though a close that comes before it does fails it the same way. Nothing else can end it.
        const waiting = yield* Effect.forkChild(readers.readPdf(quick))
        yield* Effect.sleep("100 millis")
        yield* Scope.close(pool, Exit.void)
        // Ended, rather than left waiting for good: the case's own time out is what a read left waiting meets.
        assert.deepStrictEqual(yield* Effect.flip(Fiber.join(waiting)), closedReading)
        yield* Fiber.await(slow)
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )

  it.effect(
    "ends a read waiting for its reader to answer, and one queued behind it, when the pool closes",
    () =>
      Effect.gen(function*() {
        const pool = yield* Scope.make()
        // A budget below what a Node process takes as it starts: the reader never answers.
        const readers = yield* Workers.make({ size: 1, heapMb: 1024, memoryMiB: 32, startFirst: false }).pipe(
          Scope.provide(pool)
        )
        const quick = pdfOf({ pages: layOut(rivers) })
        const first = yield* Effect.forkChild(readers.readPdf(quick))
        const queued = yield* Effect.forkChild(readers.readPdf(quick))
        // Given a moment to take their places, though a close that comes before they do fails them the same way.
        yield* Effect.sleep("200 millis")
        yield* Scope.close(pool, Exit.void)
        // Both ended by the close, rather than left waiting for good, which would meet the case's own time out,
        // or ended when the reader's 30 seconds to start ran out.
        const settled = yield* Effect.all([Fiber.await(first), Fiber.await(queued)])
        assert.deepStrictEqual(
          settled.map((exit) => Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit),
          [closedReading, closedReading]
        )
      }),
    { timeout: 60_000 }
  )

  it.effect(
    "fails a read waiting for its reader, and one queued behind it, before the pool's cleanup of its readers",
    () =>
      Effect.forEach(["sequential", "parallel"] as const, (strategy) =>
        Effect.gen(function*() {
          const cleanupReached = yield* Deferred.make<void>()
          const cleanupHeld = yield* Deferred.make<void>()
          // In a scope that runs its finalizers one after another, or all at once.
          const pool = yield* Scope.make(strategy)
          const quick = pdfOf({ pages: layOut(rivers) })
          // Whether the pool had said it is closing when the reader's cleanup began: it must have.
          const atCleanup: Array<boolean> = []
          const barrier = (closing: boolean) =>
            Effect.sync(() => void atCleanup.push(closing)).pipe(
              Effect.andThen(Deferred.succeed(cleanupReached, undefined)),
              Effect.andThen(Deferred.await(cleanupHeld))
            )
          // The pool made under a scheduler the test can hold, which its finalizers then run under, a step at a
          // time: held as the close starts, so that of finalizers run at once, any not yet begun waits.
          const held = heldScheduler()
          // A budget below what a Node process takes as it starts: the reader never answers.
          const readers = yield* Workers.make({
            size: 1,
            heapMb: 1024,
            memoryMiB: 32,
            startFirst: false,
            beforeCleanup: barrier
          }).pipe(
            Scope.provide(pool),
            Effect.provideService(Scheduler.Scheduler, held.scheduler),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)
          )
          // Closed however the case ends, the scheduler and the cleanup let go on first, which ends a reader
          // still starting.
          yield* Effect.addFinalizer(() =>
            Effect.sync(held.release).pipe(
              Effect.andThen(Deferred.succeed(cleanupHeld, undefined)),
              Effect.andThen(Scope.close(pool, Exit.void))
            )
          )
          // One of the reads, whichever took the reader, seen timing its start, which it does only once the
          // reader is built and its cleanup registered; the other given a moment to take its place, though a
          // close that comes before it does fails it the same way.
          const timed = new Set<string>()
          const live = yield* Clock.Clock
          const reading = (name: string) =>
            Effect.forkChild(
              readers.readPdf(quick).pipe(Effect.provideService(Clock.Clock, startsTimed(live, timed, name)))
            )
          const first = yield* reading("first")
          const queued = yield* reading("queued")
          yield* until(() => timed.size > 0)
          yield* Effect.sleep("100 millis")
          held.hold()
          const closing = yield* Effect.forkChild(Scope.close(pool, Exit.void), { startImmediately: true })
          held.release()
          yield* Deferred.await(cleanupReached)
          // Both ended while the readers' cleanup is held. A read the close's notice missed would be left for
          // the cleanup to end, or for its reader's 30 seconds to start to run out, which fails the assertion
          // below; a read left waiting meets the case's own time out, and the finalizer then lets the cleanup
          // go on, so that the close ends.
          const exits = yield* Effect.all([Fiber.await(first), Fiber.await(queued)])
          const closedMeanwhile = closing.pollUnsafe() !== undefined
          yield* Deferred.succeed(cleanupHeld, undefined)
          yield* Fiber.join(closing)
          assert.isFalse(closedMeanwhile, strategy)
          assert.deepStrictEqual(atCleanup, [true], `${strategy}: closing said before cleanup began`)
          assert.deepStrictEqual(
            exits.map((exit) => Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit),
            [closedReading, closedReading],
            strategy
          )
        }).pipe(Effect.scoped), { discard: true }),
    { timeout: 60_000 }
  )

  it.effect(
    "fails a PDF queued behind one its reader has taken before the pool's cleanup of its readers",
    () =>
      Effect.gen(function*() {
        const cleanupReached = yield* Deferred.make<void>()
        const cleanupHeld = yield* Deferred.make<void>()
        const pool = yield* Scope.make()
        const readers = yield* Workers.make({
          size: 1,
          heapMb: 2015,
          startFirst: false,
          beforeCleanup: () => Effect.andThen(Deferred.succeed(cleanupReached, undefined), Deferred.await(cleanupHeld))
        }).pipe(Scope.provide(pool))
        // Closed however the case ends, its cleanup let go on first, which ends the stopped reader too.
        yield* Effect.addFinalizer(() =>
          Effect.andThen(Deferred.succeed(cleanupHeld, undefined), Scope.close(pool, Exit.void))
        )
        const quick = pdfOf({ pages: layOut(rivers) })
        yield* readers.readPdf(quick)
        // The warmed reader held stopped first, and then given a PDF, which it takes and cannot end, so that the
        // PDF stays in hand until the cleanup ends the reader; another waits for its turn behind it.
        const [found] = readerPids(2015)
        assert.isDefined(found)
        const reader = noteReader(found ?? 0)
        signalReader(reader, "SIGSTOP")
        const slow = yield* Effect.forkChild(readers.readPdf(inflatingPdfOf(32, numbers)))
        yield* untilBusy(readers)
        // Started at once, so that it runs, before the case goes on, to its wait for the pool's one PDF turn,
        // which the first holds: what ends it then is the close's notice to that wait, and nothing else.
        const queued = yield* Effect.forkChild(readers.readPdf(quick), { startImmediately: true })
        const closing = yield* Effect.forkChild(Scope.close(pool, Exit.void))
        // From the close on, the cleanup is let go on however the case ends, even cut short by its time out, so
        // that the close ends.
        const { queuedExit, slowStill } = yield* Effect.gen(function*() {
          yield* Deferred.await(cleanupReached)
          // While the reader still reads the first, which keeps its turn until it ends, and the cleanup is held:
          // nothing else could end it, so a PDF left for the cleanup to end would wait to the case's own time
          // out.
          const exit = yield* Fiber.await(queued)
          // The first still read a while after, its turn kept while the cleanup is held.
          yield* Effect.sleep("50 millis")
          return { queuedExit: exit, slowStill: slow.pollUnsafe() === undefined }
        }).pipe(Effect.ensuring(Deferred.succeed(cleanupHeld, undefined)))
        yield* Fiber.join(closing)
        yield* Fiber.await(slow)
        assert.isTrue(slowStill, "the first PDF had ended, which tells nothing")
        assert.deepStrictEqual(Exit.isFailure(queuedExit) ? Cause.squash(queuedExit.cause) : queuedExit, closedReading)
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )

  it.effect(
    "answers no read before its watch has read its memory",
    () =>
      Effect.gen(function*() {
        // A budget below what a Node process takes as it starts: the watch's first reading ends the reader,
        // which then never answers, so a read waits rather than reach a reader nothing watches.
        const readers = yield* Workers.make({ size: 1, heapMb: 1024, memoryMiB: 32, startFirst: false })
        const read = yield* readers.readPdf(pdfOf({ pages: layOut(rivers) })).pipe(
          Effect.exit,
          Effect.timeoutOption("3 seconds")
        )
        assert.isTrue(Option.isNone(read))
        assert.isTrue(readers.wouldWait())
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it.effect(
    "stops waiting for a reader as soon as the read is cut short",
    () =>
      Effect.gen(function*() {
        const { holds, readers } = yield* heldPool(2003, 1)
        yield* readers.readPdf(pdfOf({ pages: layOut(rivers) }))
        // The one reader ended from outside, and the process that takes its place held for good: a read waits
        // for it, on a test clock the case never moves, is seen waiting, and is cut short. Its wait ends at once,
        // or never: the clock it would wait out does not move, so a wait that did not end with the read would
        // last to the case's own time out.
        yield* holds.arm
        signalReader(startedSince(2003, []), "SIGKILL")
        yield* holds.next
        const test = yield* TestClock.make()
        // The clock moved past every wait as the case ends, however it ends, from before the read starts, so that
        // a wait that was not cut short ends then, rather than hold the case's teardown.
        yield* Effect.gen(function*() {
          const waiting = yield* seenWaiting(readers.readPdf(pdfOf({ pages: layOut(rivers) })), test)
          yield* Fiber.interrupt(waiting)
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiting)))
        }).pipe(Effect.ensuring(test.adjust("1 minute")))
      }).pipe(Effect.scoped),
    { timeout: 60_000 }
  )

  it("sends a PDF's bytes to its reader as bytes, not as text", () => {
    // As the RPC client encodes a call's payload for a worker.
    const readPdf = Rpcs.ContentRpcs.requests.get("ReadPdf")
    assert.isDefined(readPdf)
    const body = new Uint8Array([37, 80, 68, 70, 45])
    const encoded = Schema.encodeUnknownSync(Schema.toCodecJson(readPdf?.payloadSchema ?? Schema.Never))({ body })
    const { body: sent } = Schema.decodeUnknownSync(Schema.Struct({ body: Schema.Unknown }))(encoded)
    assert.instanceOf(sent, Uint8Array)
  })

  it.effect.skipIf(process.platform === "linux" || process.platform === "win32")(
    "starts a reader that writes no core file outside Linux",
    () =>
      Effect.sync(() => {
        const { args, file } = Workers.workerCommand(
          { size: 1, memoryMiB: 512 },
          new URL("./CoreLimitProcess.ts", import.meta.url)
        )
        // From an Engine started where core files are on, as the Mac's are off unless a process turns them on.
        assert.strictEqual(
          execFileSync("sh", ["-c", `ulimit -S -c unlimited && exec "$@"`, "sh", file, ...args], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"]
          }).trim(),
          "0"
        )
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "reads a PDF its reader was refused memory for as too large, not as a page without its text",
    () =>
      Effect.sync(() => {
        // pdf.js meets the limit and goes on, as a reader may when its watch
        // has not yet seen the memory taken; read in this process alone. It
        // fails a page whose content is joined, returns a page whose one
        // stream it was reading without its text, and a PDF whose XMP
        // metadata it was reading without its metadata. Which allocation
        // meets the limit first is the process's to say: when it is one of
        // V8's own heap, rather than a buffer pdf.js makes, V8 ends the
        // process saying it ran out of memory, which the pool reads as too
        // large too (`Workers`); in `xrio-ci-runner`, 1 run in 10 to 30 of
        // the joined page, as the heap's last pages happened to come.
        for (const content of ["joined", "one", "metadata"]) {
          const ended = spawnSync("sh", [
            "-c",
            `ulimit -d 2097152 && exec "$0" "$1" 1024 "$2"`,
            process.execPath,
            fileURLToPath(new URL("./PdfUnderLimit.ts", import.meta.url)),
            content
          ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 })
          // Its output read whole, or the end tells nothing.
          assert.isUndefined(ended.error, content)
          const read = ended.stdout.trim()
          // As the pool reads a reader's end (`Workers`): V8's or Node's own
          // line for memory it could not get, after the read began.
          const afterReading = ended.stderr.split(/^reading$/m)[1] ?? ""
          const saidOutOfMemory =
            /^(FATAL ERROR: .*out of memory|# Fatal process out of memory|terminate called after throwing an instance of 'std::bad_alloc')/m
              .test(afterReading)
          assert.isTrue(
            (ended.status === 0 && read === "tooLarge") || (ended.status !== 0 && read === "" && saidOutOfMemory),
            `${content}: ${read || `ended ${ended.signal ?? ended.status}`}; its standard error ended: ${
              ended.stderr.slice(-2000)
            }`
          )
        }
      }),
    { timeout: 120_000 }
  )

  it.effect.skipIf(process.platform !== "linux")(
    "starts a reader under its limit on writable memory, keeping a lower one the process has",
    () =>
      Effect.sync(() => {
        // Twice the 512 MiB budget and 1.5 GiB.
        assert.strictEqual(limitOf(""), String((2 * 512 + 1536) * 1024 * 1024))
        assert.strictEqual(limitOf("ulimit -S -d 2097152 && "), String(2 * 1024 * 1024 * 1024))
      }),
    { timeout: 120_000 }
  )

  it.effect(
    "refuses a PDF that runs its reader past a smaller budget, the same in every reader",
    () =>
      Effect.gen(function*() {
        const readers = yield* Workers.make({ size: 2, memoryMiB: 512, startFirst: false })
        const errors = yield* Effect.forEach(
          [inflatingPdfOf(1024), inflatingPdfOf(1024)],
          (pdf) => Effect.flip(readers.readPdf(pdf)),
          { concurrency: 2 }
        )
        for (const error of errors) assert.deepInclude(error, { _tag: "UnreadablePdf", reason: "tooLarge" })
        assert.include(yield* readers.readPdf(pdfOf({ pages: layOut(rivers) })), "Rivers of Europe")
      }).pipe(Effect.scoped),
    { timeout: 120_000 }
  )

  it.effect("leaves the caller's bytes as they were", () =>
    Effect.gen(function*() {
      const pdf = pdfOf({ pages: layOut(rivers) })
      const before = Buffer.from(pdf)
      yield* renderPdf(pdf)
      assert.isTrue(before.equals(pdf))
    }))
})

/** Words of a generated document: letters only, so that none reads as a list marker or a page number. */
const Word = Schema.Literals(["river", "delta", "bridge", "harbor", "valley", "stone", "current", "estuary"])
// Enough words to wrap onto a second line, as prose does: a paragraph or an
// item of one line gives no line spacing or line end to tell it from the next.
const Words = Schema.Array(Word).check(Schema.isMinLength(20), Schema.isMaxLength(40))
const GeneratedBlock = Schema.Union([
  Schema.Struct({
    heading: Schema.Literals([1, 2, 3]),
    words: Schema.Array(Word).check(Schema.isMinLength(1), Schema.isMaxLength(6))
  }),
  Schema.Struct({ kind: Schema.Literals(["paragraph", "bullet", "numbered", "lettered"]), words: Words })
])

/** The characters of a block's words, which decide the size most of a document's text has. */
const lengthOf = (block: typeof GeneratedBlock.Type) => block.words.join(" ").length

/**
 * A document whose body text outweighs its headings, so that the body's size
 * is the size most of its text has, as in any document with paragraphs to
 * read; one of headings alone has no body to tell them from.
 */
const GeneratedDocument = Schema.Array(GeneratedBlock).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(12),
  Schema.makeFilter((blocks) => {
    const headings = blocks.filter((block) => "heading" in block).reduce((sum, block) => sum + lengthOf(block), 0)
    const body = blocks.filter((block) => !("heading" in block)).reduce((sum, block) => sum + lengthOf(block), 0)
    return body > headings ? undefined : "Expected more body text than headings"
  })
)

/**
 * Checks that `generated`, laid out as a word processor lays it out, reads
 * back block by block, in order, each with its kind.
 */
const readsBack = Effect.fn("readsBack")(function*(generated: typeof GeneratedDocument.Type) {
  // Lettered items come two at a time, as a list's do: one alone reads as a paragraph that opens with an initial.
  const blocks: Array<Block> = generated.flatMap((block): Array<Block> => {
    const text = block.words.join(" ")
    if ("heading" in block) return [{ heading: block.heading, text }]
    if (block.kind === "paragraph") return [{ paragraph: text }]
    if (block.kind === "bullet") return [{ bullet: text }]
    return block.kind === "numbered" ? [{ numbered: text }] : [{ lettered: text }, { lettered: text }]
  })
  const content = yield* Content.Content
  const html = yield* content.readPdf(pdfOf({ pages: layOut(blocks) }))
  // Each block as the HTML holds it: its tag and its text, in order.
  const read = [...html.matchAll(/<(h[1-6]|p|li)>([^<]*)<\/\1>/g)].map((match) => [match[1], match[2]])
  // A heading's level is its size's rank among the headings the document has.
  const levels = [...new Set(blocks.flatMap((block) => "heading" in block ? [block.heading] : []))].toSorted((
    a,
    b
  ) => a - b)
  // An item keeps its label, as the writer numbers or letters it, from 1 after each heading or paragraph.
  let number = 0
  assert.deepStrictEqual(
    read,
    blocks.map((block) => {
      if ("heading" in block || "paragraph" in block) number = 0
      if ("heading" in block) return [`h${levels.indexOf(block.heading) + 1}`, block.text]
      if ("paragraph" in block) return ["p", block.paragraph]
      if ("bullet" in block) return ["li", block.bullet]
      number++
      return "numbered" in block
        ? ["li", `${number}. ${block.numbered}`]
        : ["li", `${String.fromCodePoint(0x60 + number)}. ${block.lettered}`]
    }),
    JSON.stringify(blocks)
  )
})

layer(Content.layer)("Content.readPdf, for any document laid out as a word processor lays one out", (it) => {
  it.effect.prop(
    "reads back each block, in order, with its kind",
    [GeneratedDocument],
    ([generated]) => readsBack(generated),
    // Each run starts a worker that loads pdf.js, about a fifth of a second.
    { timeout: 60_000, arbitrary: { runs: 15 } }
  )

  it.effect("reads back a list item numbered past 9, whose wider marker pushes its text to the next tab stop", () =>
    // The property's case that made the tenth item's text start over its
    // marker: four lettered blocks, two items each, around two numbered ones.
    readsBack(
      Schema.decodeUnknownSync(GeneratedDocument)(
        [
          [
            "lettered",
            "delta current current river estuary valley stone valley river river",
            "delta bridge harbor harbor current river harbor delta harbor stone"
          ],
          [
            "lettered",
            "stone delta harbor harbor stone estuary bridge current bridge valley",
            "estuary stone harbor harbor harbor bridge bridge current stone delta"
          ],
          [
            "lettered",
            "valley current river delta estuary river current delta estuary delta",
            "river harbor valley bridge current estuary current bridge river estuary"
          ],
          [
            "numbered",
            "stone bridge valley bridge delta stone delta bridge estuary valley",
            "current river estuary river harbor estuary current stone estuary current"
          ],
          [
            "lettered",
            "delta valley harbor bridge bridge bridge current current stone estuary",
            "harbor stone stone valley bridge delta delta bridge harbor bridge"
          ],
          [
            "numbered",
            "delta bridge river stone river stone harbor harbor delta current",
            "harbor harbor valley harbor harbor valley current harbor valley estuary"
          ]
        ].map(([kind, ...halves]) => ({ kind, words: halves.join(" ").split(" ") }))
      )
    ), { timeout: 60_000 })
})

// Tokens of text a page may hold, those that read as list markers, initials,
// dashes, hyphens and page numbers among them.
const Token = Schema.Literals([
  "42",
  "2026",
  "river",
  "Delta",
  "stone",
  "harbor,",
  "J.",
  "a.",
  "b.",
  "iv.",
  "v.",
  "(c)",
  "1.",
  "2.",
  "3)",
  "•",
  "–",
  "well-",
  "known",
  "basin:"
])
// A line of text anywhere on a page, at any size, some way below the line
// before, with a mark after its first token, raised as a footnote's is or
// lowered as a subscript is, or none.
const GeneratedLine = Schema.Struct({
  tokens: Schema.Array(Token).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  x: Schema.Literals([60, 72, 80, 84, 88, 100, 200, 330]),
  size: Schema.Literals([9, 11, 13, 16, 22]),
  gap: Schema.Literals([10, 14, 16, 21, 30, 48]),
  mark: Schema.Literals(["none", "raised", "lowered"])
})

layer(Content.layer)("Content.readPdf, for any layout", (it) => {
  it.effect.prop(
    "gives every word of the text, in order, whatever it makes of the layout",
    [Schema.Array(GeneratedLine).check(Schema.isMinLength(1), Schema.isMaxLength(40))],
    ([lines]) =>
      Effect.gen(function*() {
        // Drawn top to bottom, onto a new page past the foot of one, each line
        // cut to fit the page, past whose edge a reader shows nothing.
        const pages: Array<Array<Run>> = [[]]
        const drawn: Array<string> = []
        let y = 72
        for (const line of lines) {
          y += line.gap
          if (y > 720) {
            pages.push([])
            y = 72 + line.gap
          }
          const fits = (tokens: ReadonlyArray<string>) => tokens.join(" ").length * line.size * 0.7 <= 560 - line.x
          const tokens = line.tokens.filter((_, index) => index === 0 || fits(line.tokens.slice(0, index + 1)))
          const [first = "", ...rest] = tokens
          const page = pages.at(-1)!
          if (line.mark === "none" || rest.length === 0) {
            drawn.push(tokens.join(" "))
            page.push({ text: tokens.join(" "), x: line.x, y, size: line.size })
          } else {
            // The mark's place along the line, past the first token, and the rest past the mark.
            const after = line.x + (first.length + 1) * line.size * 0.6
            const shift = (line.mark === "raised" ? -0.41 : 0.15) * line.size
            drawn.push([first, "7", ...rest].join(" "))
            page.push(
              { text: first, x: line.x, y, size: line.size },
              { text: "7", x: after, y: y + shift, size: line.size * 0.7 },
              { text: rest.join(" "), x: after + line.size * 0.7, y, size: line.size }
            )
          }
        }
        const rendered = yield* renderPdf(pdfOf({ pages }), ["text", "markdown"])
        const expected = wordsOf(drawn.join(" "))
        assert.deepStrictEqual(wordsOf(rendered.text ?? ""), expected, `text: ${JSON.stringify(lines)}`)
        assert.deepStrictEqual(wordsOf(rendered.markdown ?? ""), expected, `markdown: ${JSON.stringify(lines)}`)
      }),
    // Each run starts a worker that loads pdf.js, about a fifth of a second.
    { timeout: 60_000, arbitrary: { runs: 25 } }
  )
})

describe("the PDF test's own signals", () => {
  it.live("send nothing to a child of this test's process that runs no worker, and fail the case instead", () =>
    Effect.gen(function*() {
      const child = yield* idleProcess()
      assert.throws(() => signalReader(child.pid ?? 0, "SIGTERM"), /is no longer running/u)
      assert.isFalse(yield* endsWithin(child, 1_000), "a process that runs no worker was signalled")
    }).pipe(Effect.scoped))

  // On Linux, where a reader's start is read.
  it.live.skipIf(process.platform !== "linux")(
    "send nothing to a worker of this process whose start is not the one the case took with its id",
    () =>
      Effect.gen(function*() {
        // A child that runs as a reader does, by its command line, in the place of the one the case took.
        const child = yield* idleProcess(["Worker.ts"])
        const pid = child.pid ?? 0
        readerStarts.set(pid, "0")
        assert.throws(() => signalReader(pid, "SIGTERM"), /is no longer running/u)
        assert.isFalse(yield* endsWithin(child, 1_000), "a reader the case did not take was signalled")
      }).pipe(Effect.scoped)
  )

  // On Linux, where a reader's start is read.
  it.live.skipIf(process.platform !== "linux")(
    "keep the start of a reader the case took first, when a later one is taken with its id",
    () =>
      Effect.gen(function*() {
        // As a reader the case took, noted with its start, whose ID the pool's replacement then has.
        const child = yield* idleProcess(["Worker.ts"])
        const pid = child.pid ?? 0
        readerStarts.set(pid, "0")
        noteReader(pid)
        assert.throws(() => signalReader(pid, "SIGTERM"), /is no longer running/u)
        assert.isFalse(yield* endsWithin(child, 1_000), "the replacement was taken for the earlier reader")
      }).pipe(Effect.scoped)
  )
})
