// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Format } from "@xrio/contract"
import { Effect, Schema } from "effect"
import * as Content from "../src/Content.ts"
import { readPdf } from "../src/Pdf.ts"
import { type Block, layOut, pdfOf, type Run } from "./Pdfs.ts"

const pdfUrl = "https://example.com/reports/rivers.pdf"

/** A PDF's Formats as a Fetch makes them: the HTML of its text, rendered whole. */
const renderPdf = (pdf: Uint8Array, formats: ReadonlyArray<Format> = ["markdown", "text", "metadata"]) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    const html = yield* content.readPdf(pdf)
    return yield* content.render({ html, url: pdfUrl }, { formats, fullPage: true, mode: "http" })
  }).pipe(Effect.provide(Content.layer))

/** Why reading a PDF failed, with the Content service. */
const refusal = (pdf: Uint8Array) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* Effect.flip(content.readPdf(pdf))
  }).pipe(Effect.provide(Content.layer))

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

describe("Content.readPdf", () => {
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

  it.effect("reads a page that is only an image as no text, keeping the title the PDF names", () =>
    Effect.gen(function*() {
      const pdf = pdfOf({ title: "Scanned letter", pages: [{ image: true }] })
      assert.deepStrictEqual(yield* renderPdf(pdf), { markdown: "", text: "", metadata: { title: "Scanned letter" } })
      const signals = yield* Effect.gen(function*() {
        const content = yield* Content.Content
        const html = yield* content.readPdf(pdf)
        return (yield* Effect.scoped(content.inspect({ html, url: pdfUrl }, { mode: "headless" }))).signals
      }).pipe(Effect.provide(Content.layer))
      assert.strictEqual(signals.words, 0)
    }))

  it.effect("refuses a PDF that runs its reader out of memory as too large", () =>
    Effect.gen(function*() {
      // A heap too small for pdf.js itself, so that any PDF runs out of it.
      const error = yield* Effect.flip(readPdf(pdfOf({ pages: layOut(rivers) }), 4))
      assert.deepInclude(error, { _tag: "UnreadablePdf", reason: "tooLarge" })
    }))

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

describe("Content.readPdf, for any document laid out as a word processor lays one out", () => {
  it.effect.prop(
    "reads back each block, in order, with its kind",
    [GeneratedDocument],
    ([generated]) =>
      Effect.gen(function*() {
        // Lettered items come two at a time, as a list's do: one alone reads as a paragraph that opens with an initial.
        const blocks: Array<Block> = generated.flatMap((block): Array<Block> => {
          const text = block.words.join(" ")
          if ("heading" in block) return [{ heading: block.heading, text }]
          if (block.kind === "paragraph") return [{ paragraph: text }]
          if (block.kind === "bullet") return [{ bullet: text }]
          return block.kind === "numbered" ? [{ numbered: text }] : [{ lettered: text }, { lettered: text }]
        })
        const html = yield* Effect.gen(function*() {
          const content = yield* Content.Content
          return yield* content.readPdf(pdfOf({ pages: layOut(blocks) }))
        }).pipe(Effect.provide(Content.layer))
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
      }),
    // Each run starts a worker that loads pdf.js, about a fifth of a second.
    { timeout: 60_000, arbitrary: { runs: 15 } }
  )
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

describe("Content.readPdf, for any layout", () => {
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
