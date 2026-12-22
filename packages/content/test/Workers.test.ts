// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { childrenOf, endsWithin, idleProcess, startOf, stillStarted } from "@xrio-ai/driver/test/Processes"
import { Duration, Effect, Fiber, Layer, Logger, Option, Scheduler, Tracer } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { type Format, maxPageDepth, maxPageElements, type ResolvedMode } from "xrio-contract"
import * as Content from "../src/Content.ts"
import { longestHold } from "./Holds.ts"
import * as Pages from "./Pages.ts"
import { spansOf } from "./Spans.ts"

// Pages no browser drew, which these tests give Content directly.
const noBrowser = { _tag: "NoBrowser" } as const

const pageUrl = "https://example.com/blog/tides"
const allFormats: ReadonlyArray<Format> = ["markdown", "html", "rawHtml", "text", "links", "metadata"]

/** One section of a long article: a heading, a sentence and a link. */
const section = (index: number) =>
  `<h2>Section ${index}</h2><p>The tide rose over the flats at the turn of the hour, and the gulls `
  + `followed it inland, crying over the reeds. <a href="/notes/${index}">Notes</a> on section ${index}.</p>`

/** An article of about `megabytes` megabytes, long enough that reading it holds a thread for a while. */
const largeArticle = (megabytes: number) => {
  const sections = Math.ceil(megabytes * 1024 * 1024 / section(0).length)
  return Pages.articleWith("Tides", Array.from({ length: sections }, (_, index) => section(index)).join("\n"))
}

/**
 * A page `inspect` reads, then renders in every Format, with what they warn
 * of, and the same page rendered on its own.
 */
const readBothWays = (html: string, mode: ResolvedMode) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const source = { html, url: pageUrl }
    const inspected = yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* content.inspect(source, { mode })
      const { rendered, warnings } = yield* page.render(
        { formats: allFormats, fullPage: false, warningsFor: allFormats },
        noBrowser
      )
      return { signals: page.signals, rendered, warnings }
    }))
    const rendered = yield* content.render(source, { formats: allFormats, fullPage: false, mode })
    return { ...inspected, renderedAlone: rendered }
  })

/** A short article made exactly `length` characters long, with spaces before its end. */
const padded = (length: number) =>
  Pages.headlineUnlikeTitle.replace("</body>", `${" ".repeat(length - Pages.headlineUnlikeTitle.length)}</body>`)

/** How many times the page was parsed, by the spans of its parses: the calling thread's alone. */
const parses = (spans: ReadonlyArray<Tracer.Span>) => spans.filter((span) => span.name === "Content.parse").length

/** For each render, whether it parsed the page itself, as its span records it on the calling thread. */
const rendersParsed = (spans: ReadonlyArray<Tracer.Span>) =>
  spans.filter((span) => span.name === "Content.render").map((span) => span.attributes.get("content.parsed"))

// Pages read once, and whether their inspection parses them twice: only in
// `http` Mode, for a page whose parse made a `<noscript>`, which is parsed
// again with scripting off, as its Formats read it, and that parse kept for
// them, so that they never parse it again.
const articleWithoutNoscript = Pages.article.replace("<noscript>Please turn on JavaScript.</noscript>", "")
const onceAndAgain: ReadonlyArray<
  { readonly name: string; readonly html: string; readonly mode: ResolvedMode; readonly parsedTwice: boolean }
> = [
  { name: "in a browser Mode", html: Pages.article, mode: "headless", parsedTwice: false },
  { name: "in http Mode without <noscript>", html: articleWithoutNoscript, mode: "http", parsedTwice: false },
  {
    name: "in http Mode with <noscript> written only in a comment and a script",
    html: Pages.articleWith(
      "Field notes",
      `<!-- <noscript> --><script>const fallback = "<noscript>"</script><p>No fallback here.</p>`
    ),
    mode: "http",
    parsedTwice: false
  },
  { name: "with shadow roots, in a browser Mode", html: Pages.webComponents, mode: "headless", parsedTwice: false },
  {
    name: "in http Mode as a page of frames without <noscript>",
    html: `<head><title>Old site</title></head><frameset><frame src="/main.html"></frameset>`,
    mode: "http",
    parsedTwice: false
  },
  {
    name: "in http Mode as a page of frames that writes <noscript> only in a comment and a script",
    html:
      `<head><title>Old site</title><!-- <noscript> --><script>const fallback = "<noscript>"</script></head><frameset><frame src="/main.html"></frameset>`,
    mode: "http",
    parsedTwice: false
  },
  { name: "with shadow roots, in http Mode", html: Pages.webComponents, mode: "http", parsedTwice: false },
  { name: "in http Mode with <noscript>", html: Pages.articleInNoscript, mode: "http", parsedTwice: true },
  {
    // A host's children that fill no slot go when its shadow root is put in
    // place, and with them this `<noscript>`, which still changed the parse.
    name: "in http Mode with a <noscript> that putting shadow roots in place drops",
    html:
      `<div><template shadowrootmode="open"><p>Shadow text.</p></template><noscript></div><p>Outside text.</p></noscript>`,
    mode: "http",
    parsedTwice: true
  },
  {
    // With scripting on, the `<frameset>` takes away the body that holds the
    // `<noscript>`; with scripting off, the text in it keeps the body.
    name: "in http Mode with a <noscript> that a <frameset> takes away",
    html:
      `<head><title>Old site</title></head><noscript>Please turn on JavaScript.</noscript><frameset><frame src="/main.html"></frameset>`,
    mode: "http",
    parsedTwice: true
  }
]

/** What `effect` gives, and how long it took, in milliseconds. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const startedAt = performance.now()
    const value = yield* effect
    return { value, tookMs: performance.now() - startedAt }
  })

/** Whether the process `pid` is still running. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Starts `WorkersProcess.ts`, which reads two pages in two workers, and gives
 * it once it says so, with its workers' process ids and what it has written
 * to its standard output and error: its logger writes to the first.
 */
const startWorkersProcess = async () => {
  const parent = spawn(process.execPath, [fileURLToPath(new URL("./WorkersProcess.ts", import.meta.url))], {
    stdio: ["ignore", "pipe", "pipe"]
  })
  let written = ""
  const collect = (data: Buffer) => {
    written += data.toString()
  }
  parent.stdout.on("data", collect)
  parent.stderr.on("data", collect)
  await new Promise<void>((resolve, reject) => {
    parent.stdout.on("data", () => written.includes("ready") && resolve())
    parent.once(
      "exit",
      (code) => reject(new Error(`the process ended with code ${code} before it was ready: ${written}`))
    )
  })
  const workers = childrenOf(parent.pid ?? 0)
  assert.strictEqual(workers.length, 2)
  for (const worker of workers) workerStarts.set(worker, startOf(worker))
  return { parent, workers, output: () => written }
}

/** The start of each worker a case has found, by its process ID, on Linux, as `startOf` read it then. */
const workerStarts = new Map<number, string | undefined>()

/**
 * Sends `signal` to `worker`, a worker of `parent`'s the case found and
 * expects to be running, only while all of these hold, read in the same
 * synchronous step as the signal: Node has not collected `parent`, this
 * process's child, so that its ID is still its own; `parent` still has
 * `worker` as a child; and, on Linux, `worker`'s start is the one noted as
 * the case found it (`workerStarts`, `stillStarted`), which a start that
 * could not be read never matches. Once `parent` has collected a worker that
 * ended, the system can give its ID to another process, which is not
 * signalled; the case fails instead. `parent` could collect it between that
 * read and the signal, the window any signal sent by a process's number
 * leaves. Elsewhere, where no start is read, a worker `parent` started in
 * its place with its ID would pass, a process this test's own child started.
 */
const signalWorker = (parent: ChildProcess, worker: number, signal: NodeJS.Signals) => {
  assert.isTrue(parent.exitCode === null && parent.signalCode === null, `the parent ${parent.pid} has ended`)
  assert.include(
    childrenOf(parent.pid ?? 0),
    worker,
    `the worker ${worker} is no longer a child of process ${parent.pid}`
  )
  assert.isTrue(stillStarted(worker, workerStarts.get(worker)), `the worker ${worker} is not the one the case found`)
  process.kill(worker, signal)
}

const inProcess: Layer.Layer<Content.Content> = Content.layer

describe("Content.inspect", () => {
  it.effect("parses a page once for its signals and its Formats, and an http page with <noscript> twice, for both", () =>
    Effect.gen(function*() {
      for (const { name, html, mode, parsedTwice } of onceAndAgain) {
        const { spans, value } = yield* spansOf(readBothWays(html, mode))
        // The inspected page, parsed once or twice, and its render, which parses
        // it no more, then the page rendered on its own.
        assert.strictEqual(parses(spans), parsedTwice ? 3 : 2, name)
        assert.deepStrictEqual(rendersParsed(spans), [false, true], name)
        assert.deepStrictEqual(value.rendered, value.renderedAlone, name)
      }
      // Its signals leave `<noscript>` out, and its Formats keep it.
      const { value } = yield* spansOf(readBothWays(Pages.articleInNoscript, "http"))
      assert.strictEqual(value.signals.words, 1)
      assert.include(value.rendered.markdown ?? "", "Notes from the shore")
    }).pipe(Effect.provide(inProcess)))

  it.effect("parses a page rendered twice again for its second render, which gets the same Formats", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      const twice = Effect.scoped(Effect.gen(function*() {
        const page = yield* content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" })
        const first = yield* page.render({ formats: allFormats, fullPage: false }, noBrowser)
        return { first, second: yield* page.render({ formats: allFormats, fullPage: false }, noBrowser) }
      }))
      const { spans, value } = yield* spansOf(twice)
      assert.strictEqual(parses(spans), 2)
      assert.deepStrictEqual(rendersParsed(spans), [false, true])
      assert.deepStrictEqual(value.second, value.first)
    }).pipe(Effect.provide(inProcess)))
})

// On the live clock: a worker that stopped starts again after a second.
describe("Content.layerWorkers", () => {
  // The pages of the other tests, in every Mode: what the workers make of
  // each must be what the calling thread makes of it.
  const pages = [
    Pages.article,
    Pages.articleInNoscript,
    Pages.webComponents,
    Pages.withBase,
    Pages.openGraphOnly,
    Pages.short,
    Pages.headlineUnlikeTitle,
    Pages.productBesideItsReviews
  ]
  const modes: ReadonlyArray<ResolvedMode> = ["http", "headless"]
  const readAll = Effect.forEach(
    pages.flatMap((html) => modes.map((mode) => ({ html, mode }))),
    ({ html, mode }) => readBothWays(html, mode),
    { concurrency: 10 }
  )

  it.live("reads pages, ten side by side, as the calling thread reads them", () =>
    Effect.gen(function*() {
      const expected = yield* readAll.pipe(Effect.provide(inProcess))
      const read = yield* readAll.pipe(Effect.provide(Content.layerWorkers({ size: 3, smallPage: 0 })))
      assert.deepStrictEqual(read, expected)
      // A page whose main content leaves out what stands under its heading warns so from a worker too.
      assert.deepStrictEqual(read.at(-1)?.warnings, ["headingContentLeftOut"])
    }), 60_000)

  it.live(
    "fails a page nested deeper than Content parses with PageTooDeep, in its inspection and its render",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const source = { html: `${"<div>".repeat(maxPageDepth)}Bottom`, url: pageUrl }
        const expected = new Content.PageTooDeep({ maxDepth: maxPageDepth })
        const inspected = yield* Effect.flip(Effect.scoped(content.inspect(source, { mode: "http" })))
        assert.deepStrictEqual(inspected, expected)
        const rendered = yield* Effect.flip(content.render(source, { formats: ["text"], fullPage: true, mode: "http" }))
        assert.deepStrictEqual(rendered, expected)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, smallPage: 0 }))),
    60_000
  )

  it.live(
    "fails a page that makes more elements than Content parses with PageTooManyElements, in its inspection and its render",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const html = `<!doctype html><body><p>${Array.from({ length: 38 }, (_, n) => `<b class=${n}>`).join("")}</p>${
          "<p>x".repeat(130)
        }`
        const source = { html, url: pageUrl }
        const expected = new Content.PageTooManyElements({
          characters: html.length,
          maxElements: maxPageElements(html.length)
        })
        const inspected = yield* Effect.flip(Effect.scoped(content.inspect(source, { mode: "http" })))
        assert.deepStrictEqual(inspected, expected)
        const rendered = yield* Effect.flip(content.render(source, { formats: ["text"], fullPage: true, mode: "http" }))
        assert.deepStrictEqual(rendered, expected)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, smallPage: 0 }))),
    60_000
  )

  it.live(
    "renders a page in its worker from the parse its inspection kept there, an http page with <noscript> too",
    () =>
      Effect.gen(function*() {
        for (const { name, html, mode } of onceAndAgain) {
          const expected = yield* readBothWays(html, mode).pipe(Effect.provide(inProcess))
          const { spans, value } = yield* spansOf(readBothWays(html, mode))
          assert.deepStrictEqual(rendersParsed(spans), [false, true], name)
          assert.deepStrictEqual(value, expected, name)
        }
      }).pipe(Effect.provide(Content.layerWorkers({ size: 2, smallPage: 0 }))),
    60_000
  )

  it.live(
    "reads a page of fewer than 1,024 characters on the calling thread until a worker answers, and one of 1,024 in it",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const read = (html: string) =>
          content.render({ html, url: pageUrl }, { formats: allFormats, fullPage: false, mode: "headless" })
        const larger = padded(1024)
        assert.strictEqual(padded(1023).length, 1023)
        assert.strictEqual(larger.length, 1024)
        // Only the calling thread's parses reach this tracer. The worker is not
        // started until a page needs it, and a small page does not wait for it.
        const first = yield* spansOf(read(padded(1023)))
        assert.strictEqual(parses(first.spans), 1)
        // A page of the threshold's length starts it, waits for it, and is read in it.
        const large = yield* spansOf(read(larger))
        assert.strictEqual(parses(large.spans), 0)
        assert.deepStrictEqual(large.value, yield* read(larger).pipe(Effect.provide(inProcess)))
        // Once it has answered, small pages go to it too, with the same Formats.
        const after = yield* spansOf(read(padded(1023)))
        assert.strictEqual(parses(after.spans), 0)
        assert.deepStrictEqual(after.value, first.value)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, startFirst: false }))),
    60_000
  )

  it.live(
    "reads a small page on the calling thread while the workers it could go to are busy or starting",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const read = (html: string) =>
          content.render({ html, url: pageUrl }, { formats: allFormats, fullPage: false, mode: "headless" })
        const larger = largeArticle(0.5)
        // The first worker answers.
        yield* read(larger)
        // A large page keeps it busy, and the second worker has not started:
        // the small page waits for neither.
        // Started at once, so that its call is counted before the small page is read.
        const busy = yield* Effect.forkChild(read(larger), { startImmediately: true })
        const { spans, value: small } = yield* spansOf(read(Pages.headlineUnlikeTitle))
        assert.strictEqual(parses(spans), 1)
        assert.deepStrictEqual(small, yield* read(Pages.headlineUnlikeTitle).pipe(Effect.provide(inProcess)))
        yield* Fiber.join(busy)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 2 }))),
    60_000
  )

  it.live(
    "inspects and renders small pages on the calling thread, and renders them alone, one at a time, each in a turn of the event loop of its own",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        // Each turn of the event loop, numbered by a check that runs once in
        // each, from `setImmediate`, until the test ends however it ends.
        let turn = 0
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const state = { stopped: false }
            const count = () => {
              turn++
              if (!state.stopped) setImmediate(count)
            }
            setImmediate(count)
            return state
          }),
          (state) => Effect.sync(() => void (state.stopped = true))
        )
        // The turn each read on the calling thread starts in, by the spans
        // of its own inspection and render, which only it records here.
        const turns: Array<number> = []
        const tracer = Tracer.make({
          span(options) {
            if (options.name === "Content.inspectPage" || options.name === "Content.renderPage") turns.push(turn)
            return Tracer.nativeTracer.span(options)
          }
        })
        // The one worker is not started until a page needs it, and no small
        // page does while its worker is not answering, so every read stays
        // on the calling thread.
        // As a Fetch reads its page: an inspection, then the render of its
        // parse; and beside them, renders with no inspection before them, as a
        // wait for text and a Session's check of its Exit IP make.
        const alone = Effect.forEach(
          Array.from({ length: 10 }),
          () =>
            content.render({ html: Pages.headlineUnlikeTitle, url: pageUrl }, {
              formats: ["text"],
              fullPage: true,
              mode: "headless"
            }),
          { concurrency: "unbounded" }
        )
        const inspectedThenRendered = Effect.forEach(
          Array.from({ length: 10 }),
          () =>
            Effect.scoped(Effect.gen(function*() {
              const inspected = yield* content.inspect({ html: Pages.headlineUnlikeTitle, url: pageUrl }, {
                mode: "headless"
              })
              return yield* inspected.render({ formats: allFormats, fullPage: false }, noBrowser)
            })),
          { concurrency: "unbounded" }
        )
        // Under Effect's scheduler that runs its fibers as microtasks, which
        // no turn of the event loop separates, so that only the reads' own wait
        // for the loop's next turn can put them in turns of their own.
        yield* Effect.all([inspectedThenRendered, alone], { concurrency: "unbounded" }).pipe(
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync"))
        )
        assert.strictEqual(turns.length, 30)
        assert.strictEqual(new Set(turns).size, turns.length, `turns ${turns.join(", ")}`)
      }).pipe(Effect.scoped, Effect.provide(Content.layerWorkers({ size: 1, startFirst: false }))),
    60_000
  )

  it.live(
    "reads a small page on the calling thread while its one worker reads another page",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const read = (html: string) =>
          content.render({ html, url: pageUrl }, { formats: allFormats, fullPage: false, mode: "headless" })
        const larger = largeArticle(0.5)
        yield* read(larger)
        // The one worker runs and answers, but has a page in hand: the small
        // page does not queue behind it.
        const busy = yield* Effect.forkChild(read(larger), { startImmediately: true })
        const { spans } = yield* spansOf(read(Pages.headlineUnlikeTitle))
        assert.strictEqual(parses(spans), 1)
        yield* Fiber.join(busy)
        // Idle again, it takes the small page.
        const after = yield* spansOf(read(Pages.headlineUnlikeTitle))
        assert.strictEqual(parses(after.spans), 0)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1 }))),
    60_000
  )

  it.live(
    "measures a refresh of more digits than a number holds as the calling thread does",
    () =>
      Effect.gen(function*() {
        const html = `<head><meta http-equiv="refresh" content="${"9".repeat(400)}"></head><body>Wait.</body>`
        const expected = yield* readBothWays(html, "headless").pipe(Effect.provide(inProcess))
        assert.strictEqual(expected.signals.refreshAfter, Infinity)
        assert.deepStrictEqual(yield* readBothWays(html, "headless"), expected)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, smallPage: 0 }))),
    60_000
  )

  it.live("leaves the calling thread free while ten large pages are read side by side", () =>
    Effect.gen(function*() {
      const html = largeArticle(1)
      const readTen = Effect.gen(function*() {
        const content = yield* Content.Content
        return yield* Effect.forEach(
          Array.from({ length: 10 }),
          () =>
            content.render({ html, url: pageUrl }, {
              formats: ["markdown", "links"],
              fullPage: false,
              mode: "headless"
            }),
          { concurrency: "unbounded" }
        )
      })
      const before = yield* longestHold(readTen).pipe(Effect.provide(inProcess))
      const after = yield* longestHold(readTen).pipe(Effect.provide(Content.layerWorkers({ size: 4, smallPage: 0 })))
      assert.deepStrictEqual(after.value, before.value)
      assert.include(after.value[0]?.markdown ?? "", "Section 100")
      // On the calling thread, each page holds it for as long as it takes to
      // read, hundreds of milliseconds; in workers, only handing pages over
      // and taking their Formats back does.
      assert.isBelow(after.longest, before.longest / 2, `held ${after.longest} ms, and ${before.longest} ms before`)
    }), 120_000)

  it.live(
    "fails only the page that runs its worker out of memory, and goes on reading pages after it",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const render = (html: string) =>
          content.render({ html, url: pageUrl }, { formats: ["markdown"], fullPage: false, mode: "headless" })
        // 64 MB of heap reads an article, and runs out on a page of 4 MB.
        const [large, small] = yield* Effect.all([render(largeArticle(4)).pipe(Effect.flip), render(Pages.article)], {
          concurrency: "unbounded"
        })
        // Its worker held no other page's parse, so the page alone took it.
        assert.deepStrictEqual(large, new Content.PageTooLarge())
        assert.include(small.markdown ?? "", "How tides work")
        // Both workers read pages again, the one that started again included.
        const after = yield* Effect.all([render(Pages.article), render(Pages.article)], { concurrency: "unbounded" })
        assert.deepStrictEqual(after[1], after[0])
        assert.include(after[0].markdown ?? "", "How tides work")
      }).pipe(Effect.provide(Content.layerWorkers({ size: 2, heapMb: 64, smallPage: 0 }))),
    60_000
  )

  it.live(
    "renders an inspected page in the worker that holds its parse, while another worker is free",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const expected = yield* readBothWays(Pages.headlineUnlikeTitle, "headless").pipe(Effect.provide(inProcess))
        const { spans, value } = yield* spansOf(Effect.scoped(Effect.gen(function*() {
          // Inspected side by side, so that each goes to a worker of its own.
          const [, second] = yield* Effect.all([
            content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" }),
            content.inspect({ html: Pages.headlineUnlikeTitle, url: pageUrl }, { mode: "headless" })
          ], { concurrency: "unbounded" })
          // Both workers are free now, and the first is the one a new call goes to.
          return (yield* second.render({ formats: allFormats, fullPage: false }, noBrowser)).rendered
        })))
        assert.deepStrictEqual(rendersParsed(spans), [false])
        assert.deepStrictEqual(value, expected.rendered)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 2, smallPage: 0 }))),
    60_000
  )

  it.live(
    "reads a page waiting for a worker whose read was cut short, even when that read runs it out of memory",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const inspectThenRender = (html: string) =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* content.inspect({ html, url: pageUrl }, { mode: "headless" })
            return (yield* page.render({ formats: ["markdown"], fullPage: false }, noBrowser)).rendered
          }))
        // The worker started and answering, so that the large page's time
        // runs out while the worker reads it, not while it starts.
        yield* inspectThenRender("<p>Warm.</p>")
        // The read would then run that worker out of memory, under the small
        // page that waits for it.
        const { spans, value: [large, small] } = yield* spansOf(Effect.all([
          inspectThenRender(largeArticle(4)).pipe(Effect.timeoutOption(Duration.millis(20))),
          inspectThenRender("<p>Hello world.</p>")
        ], { concurrency: "unbounded" }))
        assert.isTrue(Option.isNone(large))
        assert.strictEqual(small.markdown, "Hello world.")
        assert.strictEqual(spans.filter((span) => span.name === "Content.endWorker").length, 1)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }))),
    60_000
  )

  it.live(
    "reads a page once more when its worker ran out of memory holding another page's parse, which it reads again",
    () =>
      Effect.gen(function*() {
        const warnings: Array<string> = []
        const collected = Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(String(entry.message))
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const content = yield* Content.Content
          // The worker holds this page's parse for its render.
          const held = yield* content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" })
          const large = yield* content.render({ html: largeArticle(4), url: pageUrl }, {
            formats: ["markdown"],
            fullPage: false,
            mode: "headless"
          }).pipe(Effect.flip)
          // Read once more, alone in the worker started again, which runs out too.
          assert.deepStrictEqual(large, new Content.PageTooLarge())
          const after = Date.now() + 5_000
          while (warnings.length < 2 && Date.now() < after) yield* Effect.sleep(Duration.millis(50))
          assert.strictEqual(warnings.length, 2)
          // The page whose parse went with the worker is parsed again for its render.
          const { rendered } = yield* held.render({ formats: ["markdown"], fullPage: false }, noBrowser)
          assert.include(rendered.markdown ?? "", "How tides work")
        })).pipe(
          Effect.provide(
            Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }).pipe(Layer.provide(Logger.layer([collected])))
          )
        )
      }),
    60_000
  )

  it.live(
    "reads a page that ran its worker out of memory beside another page's parse, and fits alone, on its second read",
    () =>
      Effect.gen(function*() {
        const ends: Array<string> = []
        const counted = Logger.make((entry) => {
          if (entry.logLevel === "Warn") ends.push(String(entry.message))
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const content = yield* Content.Content
          // 128 MB of heap holds the parse of this page, and reads either
          // page alone, but not the second beside the first's parse. A fresh
          // worker takes about 45 MB before it reads anything, and a held
          // parse far less than a render, so the pair's edge and a render's
          // alone are close: on Node 26.13.1, under load, the pair ran such a
          // worker out from pages of 1.5 MB, and a render alone from 2 MB.
          yield* content.inspect({ html: largeArticle(1.6), url: pageUrl }, { mode: "headless" })
          const rendered = yield* content.render({ html: largeArticle(1.6), url: pageUrl }, {
            formats: ["markdown"],
            fullPage: false,
            mode: "headless"
          })
          assert.include(rendered.markdown ?? "", "Section 1")
          // Its first read ended the worker, and the second, alone, read it.
          const after = Date.now() + 5_000
          while (ends.length < 1 && Date.now() < after) yield* Effect.sleep(Duration.millis(50))
          assert.strictEqual(ends.length, 1)
        })).pipe(
          Effect.provide(
            Content.layerWorkers({ size: 1, heapMb: 128, smallPage: 0 }).pipe(Layer.provide(Logger.layer([counted])))
          )
        )
      }),
    60_000
  )

  it.live(
    "keeps a parse held when its render is cut short before the worker takes it, so a page that then runs out is read again",
    () =>
      Effect.gen(function*() {
        const ends: Array<string> = []
        const counted = Logger.make((entry) => {
          if (entry.logLevel === "Warn") ends.push(String(entry.message))
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const content = yield* Content.Content
          const markdown = { formats: ["markdown"], fullPage: false, mode: "headless" } as const
          const held = yield* content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" })
          // A page that keeps the worker busy, and the held page's render
          // waiting behind it, cut short before the worker takes the parse.
          const busy = yield* Effect.forkChild(content.render({ html: largeArticle(0.5), url: pageUrl }, markdown))
          yield* Effect.sleep(Duration.millis(20))
          const waiting = yield* Effect.forkChild(held.render({ formats: ["markdown"], fullPage: false }, noBrowser))
          yield* Effect.sleep(Duration.millis(20))
          yield* Fiber.interrupt(waiting)
          yield* Fiber.join(busy)
          // The worker still holds that parse, so a page that runs it out of
          // memory may not have done so alone: it is read once more, and
          // runs out again, two ends.
          const large = yield* content.render({ html: largeArticle(4), url: pageUrl }, markdown).pipe(Effect.flip)
          assert.deepStrictEqual(large, new Content.PageTooLarge())
          const after = Date.now() + 5_000
          while (ends.length < 2 && Date.now() < after) yield* Effect.sleep(Duration.millis(50))
          assert.strictEqual(ends.length, 2)
        })).pipe(
          Effect.provide(
            Content.layerWorkers({ size: 1, heapMb: 128, smallPage: 0 }).pipe(Layer.provide(Logger.layer([counted])))
          )
        )
      }),
    60_000
  )

  it.live(
    "counts no parse held for an inspection whose page the worker kept none of, so a page that then runs out is read once",
    () =>
      Effect.gen(function*() {
        const ends: Array<string> = []
        const counted = Logger.make((entry) => {
          if (entry.logLevel === "Warn") ends.push(String(entry.message))
        })
        yield* Effect.scoped(Effect.gen(function*() {
          const content = yield* Content.Content
          // 100 distinct `<b>`s left open in a `<noscript>`, then 4,000 divs:
          // within the depth's bound with scripting on, where the `<noscript>`
          // holds them as text, and past it with scripting off, as its Formats
          // parse it, where the parser opens them again under the divs. The
          // worker keeps no parse of it.
          const page = `<!doctype html><body><noscript>${
            Array.from({ length: 100 }, (_, n) => `<b class=${n}>`).join("")
          }</noscript>${"<div>".repeat(maxPageDepth - 96)}x`
          yield* content.inspect({ html: page, url: pageUrl }, { mode: "http" })
          const large = yield* content.render({ html: largeArticle(4), url: pageUrl }, {
            formats: ["markdown"],
            fullPage: false,
            mode: "headless"
          }).pipe(Effect.flip)
          // The worker held nothing else, so the page ran it out alone: one end.
          assert.deepStrictEqual(large, new Content.PageTooLarge())
          const after = Date.now() + 3_000
          while (Date.now() < after) yield* Effect.sleep(Duration.millis(100))
          assert.strictEqual(ends.length, 1)
        })).pipe(
          Effect.provide(
            Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }).pipe(Layer.provide(Logger.layer([counted])))
          )
        )
      }),
    60_000
  )

  it.live(
    "reads a page that ran its worker out of memory once more before an inspection waiting for that worker",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        // The worker holds this page's parse, so the large page's first read
        // ran out beside another page's, and it is read once more.
        yield* content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" })
        // An inspection waits for the worker meanwhile. Were it to run before
        // that second read, the worker started again would hold its parse,
        // and the large page's end could not be put down to the page alone.
        const [large, waiting] = yield* Effect.all([
          content.render({ html: largeArticle(4), url: pageUrl }, {
            formats: ["markdown"],
            fullPage: false,
            mode: "headless"
          }).pipe(Effect.flip),
          Effect.andThen(
            Effect.sleep(Duration.millis(50)),
            content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" })
          )
        ], { concurrency: "unbounded" })
        assert.deepStrictEqual(large, new Content.PageTooLarge())
        const { rendered } = yield* waiting.render({ formats: ["markdown"], fullPage: false }, noBrowser)
        assert.include(rendered.markdown ?? "", "How tides work")
      }).pipe(Effect.scoped, Effect.provide(Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }))),
    60_000
  )

  it.live(
    "logs each exit of a worker that the pool did not cause, a read cut short while it starts again included",
    () =>
      Effect.gen(function*() {
        const warnings: Array<string> = []
        // Each warning's line as a logger writes it, its annotations included.
        const lines: Array<string> = []
        const collected = Logger.make((entry) => {
          if (entry.logLevel !== "Warn") return
          warnings.push(String(entry.message))
          lines.push(Logger.formatLogFmt.log(entry))
        })
        yield* Effect.gen(function*() {
          const content = yield* Content.Content
          const render = (html: string) =>
            content.render({ html, url: pageUrl }, { formats: ["markdown"], fullPage: false, mode: "headless" })
          // The page runs the worker out of memory, and the next read is cut
          // short while the worker starts again, before it reaches it.
          yield* Effect.flip(render(largeArticle(4)))
          yield* render(Pages.article).pipe(Effect.timeoutOption(Duration.millis(300)))
          // The started worker runs out of memory too, which is logged again.
          yield* Effect.flip(render(largeArticle(4)))
          const after = Date.now() + 5_000
          while (warnings.length < 2 && Date.now() < after) yield* Effect.sleep(Duration.millis(50))
        }).pipe(
          Effect.provide(
            Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }).pipe(Layer.provide(Logger.layer([collected])))
          )
        )
        assert.deepStrictEqual(warnings, [
          "A worker reading pages ended, and starts again",
          "A worker reading pages ended, and starts again"
        ])
        // Each names the process that ended, so that a failure's output says which got a signal.
        for (const line of lines) assert.match(line, /processId=\d+/u)
      }),
    60_000
  )

  it.live(
    "ends the worker of a read cut short, so that the page after it does not wait for that read",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const render = (html: string) =>
          content.render({ html, url: pageUrl }, { formats: ["markdown"], fullPage: false, mode: "headless" })
        const large = largeArticle(16)
        // How long the large page holds the one worker when read to its end.
        const whole = yield* timed(render(large))
        const cut = yield* render(large).pipe(Effect.timeoutOption(Duration.millis(200)))
        assert.isTrue(Option.isNone(cut))
        // The worker starts again a second later; without being ended, it would
        // first finish the large page.
        const after = yield* timed(render(Pages.article))
        assert.include(after.value.markdown ?? "", "How tides work")
        assert.isBelow(after.tookMs, whole.tookMs / 2, `after ${after.tookMs} ms, the whole page ${whole.tookMs} ms`)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, heapMb: 4096, smallPage: 0 }))),
    120_000
  )

  it.live("ends its worker processes when the process that started them is killed", () =>
    Effect.promise(async () => {
      const { parent, workers } = await startWorkersProcess()
      // As a crash or `kill -9` would: nothing of the parent's runs.
      parent.kill("SIGKILL")
      const until = Date.now() + 10_000
      while (workers.some(alive) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100))
      assert.deepStrictEqual(workers.filter(alive), [])
    }), 60_000)

  it.live(
    "leaves its workers running through a Ctrl+C or a stop sent to them, which is the Engine's to act on",
    () =>
      Effect.promise(async () => {
        const { parent, workers, output } = await startWorkersProcess()
        try {
          // As a terminal's Ctrl+C, or a service manager stopping every process,
          // reaches the workers in the parent's process group.
          for (const pid of workers) {
            signalWorker(parent, pid, "SIGINT")
            signalWorker(parent, pid, "SIGTERM")
          }
          await new Promise((resolve) => setTimeout(resolve, 1_500))
          assert.deepStrictEqual(workers.filter(alive), workers)
          assert.notInclude(output(), "starts again")
          // An exit the pool did not cause is logged where this test reads.
          const [first] = workers
          assert.isDefined(first)
          signalWorker(parent, first, "SIGKILL")
          const until = Date.now() + 10_000
          while (!output().includes("starts again") && Date.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          assert.include(output(), "starts again")
        } finally {
          parent.kill("SIGKILL")
        }
      }),
    60_000
  )

  it.live(
    "renders a page inspected in a worker that has since started again, by parsing it again",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        const expected = yield* Effect.provide(readBothWays(Pages.article, "headless"), inProcess)
        const { spans, value: rendered } = yield* spansOf(Effect.scoped(Effect.gen(function*() {
          const page = yield* content.inspect({ html: Pages.article, url: pageUrl }, { mode: "headless" })
          // The one worker runs out of memory, and the parse it held goes with it.
          yield* content.render({ html: largeArticle(4), url: pageUrl }, {
            formats: ["markdown"],
            fullPage: false,
            mode: "headless"
          }).pipe(Effect.flip)
          return (yield* page.render({ formats: allFormats, fullPage: false }, noBrowser)).rendered
        })))
        assert.deepStrictEqual(rendered, expected.rendered)
        // The large page's render failed, and records nothing; the inspected
        // page's parsed it again.
        assert.deepStrictEqual(rendersParsed(spans), [undefined, true])
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1, heapMb: 64, smallPage: 0 }))),
    60_000
  )
})

/**
 * An idle child of the test's that starts an idle child of its own, a
 * grandchild of the test's, and gives the grandchild's ID once it has written
 * it, as a parent of workers does. The child ends the grandchild, then
 * itself, on SIGTERM, which it is sent when the scope closes: the release is
 * in place from the spawn on, so that a child that never names the grandchild
 * is ended too. A child that ends, fails to start, or writes anything but an
 * ID first fails the case, with what happened.
 */
const withGrandchild = Effect.gen(function*() {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      spawn(process.execPath, [
        "-e",
        [
          // Its handler first, so that a SIGTERM that comes as it starts the grandchild still ends both.
          "let grandchild",
          "process.on(\"SIGTERM\", () => { grandchild?.kill(\"SIGKILL\"); process.exit(0) })",
          "grandchild = require(\"node:child_process\").spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\"], { stdio: \"ignore\" })",
          "console.log(grandchild.pid)",
          "setInterval(() => {}, 1000)"
        ].join("\n")
      ], { stdio: ["ignore", "pipe", "inherit"] })
    ),
    (spawned) => Effect.sync(() => spawned.kill("SIGTERM"))
  )
  const line = yield* Effect.callback<string>((resume) => {
    createInterface({ input: child.stdout }).once("line", (text) => resume(Effect.succeed(text)))
    child.once(
      "exit",
      (code, signal) => resume(Effect.die(`the child ended with ${code ?? signal} before naming its own`))
    )
    child.once("error", (cause) => resume(Effect.die(cause)))
  })
  if (!/^\d+$/u.test(line)) return yield* Effect.die(`the child wrote ${JSON.stringify(line)}, not its own child's ID`)
  return { child, grandchild: Number(line) }
})

describe("the workers test's own signals", () => {
  it.live("send nothing to a process that is not a child of the parent named, and fail the case instead", () =>
    Effect.gen(function*() {
      const parent = yield* idleProcess()
      const other = yield* idleProcess()
      assert.throws(() => signalWorker(parent, other.pid ?? 0, "SIGTERM"), /is no longer a child of process/u)
      assert.isFalse(yield* endsWithin(other, 1_000), "a process that is not the parent's child was signalled")
    }).pipe(Effect.scoped))

  it.live("send nothing once Node has collected the parent named, whose ID another process may have since", () =>
    Effect.gen(function*() {
      const parent = yield* idleProcess()
      const other = yield* idleProcess()
      parent.kill("SIGKILL")
      assert.isTrue(yield* endsWithin(parent, 10_000), "the parent did not end")
      assert.throws(() => signalWorker(parent, other.pid ?? 0, "SIGTERM"), /has ended/u)
      assert.isFalse(yield* endsWithin(other, 1_000), "a process was signalled for a parent that has ended")
    }).pipe(Effect.scoped))

  // On Linux, where a worker's start is read.
  it.live.skipIf(process.platform !== "linux")(
    "send nothing to a child of the parent named whose start is not the one the case found with its id",
    () =>
      Effect.gen(function*() {
        // The parent's child, in the place of the worker the case found.
        const { child, grandchild } = yield* withGrandchild
        workerStarts.set(grandchild, "0")
        assert.throws(() => signalWorker(child, grandchild, "SIGTERM"), /is not the one the case found/u)
        // Still running a second later, as `pgrep` lists it: it lists no process that has ended.
        yield* Effect.sleep("1 second")
        assert.include(
          childrenOf(child.pid ?? 0, "setInterval"),
          grandchild,
          "a worker the case did not find was signalled"
        )
      }).pipe(Effect.scoped)
  )
})
