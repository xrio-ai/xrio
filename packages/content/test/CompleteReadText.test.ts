// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import {
  coverageRead,
  type DocumentBody,
  documentInputsRead,
  lookInputsRead,
  markInputsRead
} from "../src/CompleteReadText.ts"
import * as Content from "../src/Content.ts"
import { spansOf } from "./Spans.ts"

const prose = "The harbor tides rise twice a day along the old stone quay, and the boats wait for them."

// A served document with state and linked data in its scripts, and the Markdown of its read.
const html = "<!doctype html><html><head><title>Harbor tides</title>"
  + `<script type="application/json">{"text":"${prose}"}</script>`
  + `<script type="application/ld+json">{"description":"${prose} Boats leave at dawn."}</script>`
  + `</head><body><h1>Harbor tides</h1><p>${prose}</p><div id="app"></div>`
  + "<ul><li>Morning tide</li><li>Evening tide</li></ul></body></html>"
const markdown = `# Harbor tides\n\n${prose}\n\n- Morning tide\n- Evening tide`

// Two reads of its DOM, the second with the text its script added.
const html1000 = html.replace(`<div id="app"></div>`, `<div id="app"><p>${prose}</p></div>`)
const markdown1000 = `${markdown}\n\n${prose}`
const html2000 = html1000.replace("</ul>", "<li>Night tide</li></ul>")
const markdown2000 = `${markdown1000}\n- Night tide\n\n## The page's other text\n\nTide tables are printed daily.`

/** Whether `inputs` are `expected`, each number the same to the last bit. */
const sameNumbers = (inputs: Readonly<Record<string, number>>, expected: Readonly<Record<string, number>>) => {
  assert.sameMembers(Object.keys(inputs), Object.keys(expected))
  for (const [name, value] of Object.entries(expected)) assert.isTrue(Object.is(inputs[name], value), name)
}

/** Where each read of the inputs `read` makes ran, as its span records it. */
const ranIn = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.map(
    spansOf(read),
    ({ spans }) =>
      spans.filter((span) => span.name.startsWith("Content.read")).map((span) => span.attributes.get("content.ranIn"))
  )

describe("the complete reads' inputs read from a page's text", () => {
  it.effect("are a worker's, number for number, what the calling process reads, its bytes left with the caller", () =>
    Effect.gen(function*() {
      for (
        const body of [
          { _tag: "Served", bytes: new TextEncoder().encode(html) },
          { _tag: "Decoded", text: html }
        ] satisfies ReadonlyArray<DocumentBody>
      ) {
        const document = documentInputsRead(body, markdown)
        const asked1000 = { html: html1000, markdown: markdown1000, document: { markdown, length: document.length } }
        const asked2000 = { ...asked1000, html: html2000, markdown: markdown2000, previous: markdown1000 }
        const looked = { html: html1000, markdown: markdown1000 }
        const [inAWorker, at1000, at2000, look] = yield* Effect.gen(function*() {
          const content = yield* Content.Content
          return [
            yield* content.readDocumentInputs(body, markdown),
            yield* content.readMarkInputs("1000", asked1000),
            yield* content.readMarkInputs("2000", asked2000),
            yield* content.readLookInputs(looked)
          ] as const
        }).pipe(Effect.provide(Content.layerWorkers({ size: 1, smallPage: 0 })))
        sameNumbers(inAWorker.inputs, document.inputs)
        assert.deepStrictEqual([inAWorker.length, inAWorker.runs, inAWorker.characters], [
          document.length,
          document.runs,
          document.characters
        ])
        assert.deepStrictEqual(look, lookInputsRead(looked))
        for (
          const [given, expected] of [[at1000, markInputsRead("1000", asked1000)], [
            at2000,
            markInputsRead("2000", asked2000)
          ]] as const
        ) {
          sameNumbers(given.inputs, expected.inputs)
          assert.strictEqual(given.runs, expected.runs)
        }
        // The worker was sent a copy of the bytes: the caller's are still whole.
        if (body._tag === "Served") assert.strictEqual(new TextDecoder().decode(body.bytes), html)
      }
    }))

  it.live(
    "are read in a worker while it is busy when a small DOM's read sets them against a large document's Markdown",
    () =>
      Effect.gen(function*() {
        const content = yield* Content.Content
        // A document of about 4 MB, whose inputs hold a thread for a while.
        const large = html.replace("</body>", `<p>${prose.repeat(48_000)}</p></body>`)
        const largeMarkdown = `${markdown}\n\n${prose.repeat(48_000)}`
        const largeBody = { _tag: "Decoded", text: large } satisfies DocumentBody
        const smallBody = { _tag: "Decoded", text: "<p>Tides</p>" } satisfies DocumentBody
        // The worker answers once, then is kept busy by a large document.
        yield* content.readDocumentInputs(largeBody, largeMarkdown)
        const busy = yield* Effect.forkChild(content.readDocumentInputs(largeBody, largeMarkdown), {
          startImmediately: true
        })
        // A DOM read of a few characters, after a page whose script emptied it,
        // set against the document's megabytes of Markdown, and a small body
        // beside a large read: each waits for the worker, off this thread.
        const smallDom = {
          html: "<p>Loading</p>",
          markdown: "Loading",
          document: { markdown: largeMarkdown, length: 4 }
        }
        assert.deepStrictEqual(yield* ranIn(content.readMarkInputs("1000", smallDom)), ["worker"])
        assert.deepStrictEqual(
          yield* ranIn(
            content.readMarkInputs("2000", { ...smallDom, document: { markdown, length: 4 }, previous: largeMarkdown })
          ),
          ["worker"]
        )
        assert.deepStrictEqual(yield* ranIn(content.readDocumentInputs(smallBody, largeMarkdown)), ["worker"])
        // What is small in every text still does not wait for it.
        const busyAgain = yield* Effect.forkChild(content.readDocumentInputs(largeBody, largeMarkdown), {
          startImmediately: true
        })
        assert.deepStrictEqual(
          yield* ranIn(content.readMarkInputs("1000", { ...smallDom, document: { markdown: "Tides", length: 4 } })),
          ["thread"]
        )
        yield* Fiber.join(busy)
        yield* Fiber.join(busyAgain)
      }).pipe(Effect.provide(Content.layerWorkers({ size: 1 }))),
    60_000
  )
})

describe("a second look's read of a page's text", () => {
  it("counts its read's runs as a document's read's are counted", () => {
    const body = { _tag: "Decoded", text: html } satisfies DocumentBody
    // With a link, read as its text, and line breaks written as `\r\n`.
    const linked = `${markdown2000}\r\n\r\nSee the [tide tables for the old stone quay](https://example.com/tides).`
    for (const each of [markdown, markdown2000, linked]) {
      assert.strictEqual(lookInputsRead({ html, markdown: each }).runs, documentInputsRead(body, each).runs)
    }
    assert.isAbove(
      lookInputsRead({ html, markdown: linked }).runs,
      lookInputsRead({ html, markdown: markdown2000 }).runs
    )
    assert.strictEqual(lookInputsRead({ html: "<p>Tides</p>", markdown: "Tides rise" }).runs, 0)
  })

  it("counts characters in code points, a line break written as \\r\\n as one, alike in the document and the read", () => {
    // A harbor emoji, two UTF-16 code units and one code point, and a line break written as `\r\n`.
    const markup = "<p>Tides \u{1F6A2}</p>\r\n<p>Quay</p>"
    const counted = "<p>Tides x</p>\n<p>Quay</p>".length
    assert.strictEqual(lookInputsRead({ html: markup, markdown: "" }).characters, counted)
    for (
      const body of [
        { _tag: "Served", bytes: new TextEncoder().encode(markup) },
        { _tag: "Decoded", text: markup }
      ] satisfies ReadonlyArray<DocumentBody>
    ) assert.strictEqual(documentInputsRead(body, "").characters, counted)
  })
})

describe("how much of a browser's read an early read holds", () => {
  const browser = "The tide tables for the old stone quay are posted each morning by the harbor master."
  const early = "The tide tables for the old stone quay are posted each morning."

  it("is the share of the browser's read's 5-word runs that the early read has too", () => {
    // The browser's read has 16 words, so 12 runs; the early read has the first 8 of them.
    assert.deepStrictEqual(coverageRead({ browser, early }), { coverage: 8 / 12 })
    assert.deepStrictEqual(coverageRead({ browser, early: browser }), { coverage: 1 })
    assert.deepStrictEqual(coverageRead({ browser, early: "Nothing of it here at all, none." }), { coverage: 0 })
    // Runs the early read has beyond the browser's count for nothing.
    assert.deepStrictEqual(coverageRead({ browser: early, early: browser }), { coverage: 1 })
  })

  it("reads each read's words as a document's read's runs are counted, a link as its text", () => {
    const linked = "The tide tables for the [old stone quay](https://example.com/quay) are posted each morning."
    assert.deepStrictEqual(coverageRead({ browser: linked, early }), { coverage: 1 })
    assert.strictEqual(
      lookInputsRead({ html: "", markdown: browser }).runs,
      12
    )
  })

  it("is none when the browser's read has no runs", () => {
    assert.deepStrictEqual(coverageRead({ browser: "Tides rise", early }), {})
    assert.deepStrictEqual(coverageRead({ browser: "", early: "" }), {})
  })

  it.effect("is a worker's what the calling process reads", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      assert.deepStrictEqual(yield* content.readCoverage({ browser, early }), coverageRead({ browser, early }))
    }).pipe(Effect.provide(Content.layerWorkers({ size: 1, smallPage: 0 }))))
})
