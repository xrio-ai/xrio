// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import type { Protocol } from "@xrio-ai/driver"
import { Duration, Effect } from "effect"
import { askedBy, drawnPageOf } from "../src/DrawnPage.ts"
import * as Monotonic from "../src/Monotonic.ts"

/** A node of a snapshot as written by hand: its parent's index, its type and name, and how it is drawn. */
interface Written {
  readonly parent: number
  readonly type: 1 | 3 | 9
  readonly name: string
  readonly value?: string
  /** Its layout object's `visibility`; none when it has no layout object. */
  readonly layout?: "visible" | "hidden"
  readonly pseudo?: true
  readonly inShadow?: true
  readonly attributes?: Readonly<Record<string, string>>
}

/** A layout snapshot of one document holding `written`, in the shape the browser gives it. */
const snapshotOf = (written: ReadonlyArray<Written>): Protocol.DOMSnapshot.CaptureSnapshotResult => {
  const strings: Array<string> = []
  const string = (text: string) => {
    const at = strings.indexOf(text)
    if (at !== -1) return at
    strings.push(text)
    return strings.length - 1
  }
  const laidOut = written.flatMap((node, index) => node.layout === undefined ? [] : [{ index, layout: node.layout }])
  const rare = (has: (node: Written) => boolean, value: string) => {
    const index = written.flatMap((node, at) => has(node) ? [at] : [])
    return { index, value: index.map(() => string(value)) }
  }
  return {
    strings,
    documents: [{
      documentURL: string("https://a.test/"),
      title: string(""),
      baseURL: string("https://a.test/"),
      contentLanguage: -1,
      encodingName: -1,
      publicId: -1,
      systemId: -1,
      frameId: -1,
      nodes: {
        parentIndex: written.map((node) => node.parent),
        nodeType: written.map((node) => node.type),
        nodeName: written.map((node) => string(node.name)),
        nodeValue: written.map((node) => string(node.value ?? "")),
        attributes: written.map((node) =>
          Object.entries(node.attributes ?? {}).flatMap(([name, value]) => [string(name), string(value)])
        ),
        pseudoType: rare((node) => node.pseudo === true, "before"),
        shadowRootType: rare((node) => node.inShadow === true, "open")
      },
      layout: {
        nodeIndex: laidOut.map(({ index }) => index),
        styles: laidOut.map(({ layout }) => [string(layout)]),
        bounds: laidOut.map(() => [0, 0, 10, 10]),
        text: laidOut.map(() => -1),
        stackingContexts: { index: [] }
      },
      textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] }
    }]
  }
}

/** The hash of elements' text, each given as its runs, with no attribute the render gives. */
const textsOf = (...elements: ReadonlyArray<ReadonlyArray<string>>) =>
  Content.textsHashOf(elements.map((runs) => ({ runs, attributes: [] })))

/** What the browser drew nothing of: a link to `href` a class hides. */
const linkTo = (href: string) =>
  drawnPageOf(snapshotOf([
    { parent: -1, type: 9, name: "#document" },
    { parent: 0, type: 1, name: "HTML", layout: "visible" },
    { parent: 1, type: 1, name: "BODY", layout: "visible" },
    { parent: 2, type: 1, name: "A", attributes: { class: "held-notice", href } },
    { parent: 3, type: 3, name: "#text", value: "Buy tickets" }
  ]))?.undrawn

/** A page of `scripts` scripts, each holding one text of 2 MiB, which the snapshot gives once. */
const scriptsOf = (scripts: number) =>
  snapshotOf([
    { parent: -1, type: 9, name: "#document" },
    { parent: 0, type: 1, name: "HTML", layout: "visible" },
    { parent: 1, type: 1, name: "HEAD" },
    ...Array.from({ length: scripts }, (_, at): ReadonlyArray<Written> => [
      { parent: 2, type: 1, name: "SCRIPT" },
      { parent: 3 + 2 * at, type: 3, name: "#text", value: "x".repeat(2 * 1024 * 1024) }
    ]).flat()
  ])

describe("drawnPageOf", () => {
  it("gives the elements the browser drew nothing of, and those it drew none of the text of, as Content walks them", () => {
    const snapshot = snapshotOf([
      /* 0 */ { parent: -1, type: 9, name: "#document" },
      /* 1 */ { parent: 0, type: 1, name: "HTML", layout: "visible" },
      /* 2 */ { parent: 1, type: 1, name: "HEAD" },
      /* 3 */ { parent: 2, type: 1, name: "TITLE" },
      /* 4 */ { parent: 3, type: 3, name: "#text", value: "Tides" },
      /* 5 */ { parent: 1, type: 1, name: "BODY", layout: "visible" },
      /* 6 */ { parent: 5, type: 1, name: "H1", layout: "visible" },
      /* 7 */ { parent: 6, type: 3, name: "#text", value: "Tides", layout: "visible" },
      // A pseudo-element, drawn, which is no element of the page's.
      /* 8 */ { parent: 6, type: 1, name: "::before", layout: "visible", pseudo: true },
      // Hidden by `display: none`: no layout object, for it or its text.
      /* 9 */ { parent: 5, type: 1, name: "DIV" },
      /* 10 */ { parent: 9, type: 3, name: "#text", value: "Sold out" },
      // Hidden by `visibility: hidden`, around an element shown.
      /* 11 */ { parent: 5, type: 1, name: "DIV", layout: "hidden" },
      /* 12 */ { parent: 11, type: 3, name: "#text", value: "Last seats", layout: "hidden" },
      /* 13 */ { parent: 11, type: 1, name: "B", layout: "visible" },
      /* 14 */ { parent: 13, type: 3, name: "#text", value: "Box office", layout: "visible" },
      // Hidden by `visibility: hidden`, with nothing inside it shown.
      /* 15 */ { parent: 5, type: 1, name: "P", layout: "hidden" },
      /* 16 */ { parent: 15, type: 3, name: "#text", value: "Members only", layout: "hidden" },
      // A host whose shadow root's slot shows a light child, beside the shadow root's own style.
      /* 17 */ { parent: 5, type: 1, name: "MY-CARD", layout: "visible" },
      /* 18 */ { parent: 17, type: 1, name: "SLOT", inShadow: true },
      /* 19 */ { parent: 18, type: 1, name: "SPAN", layout: "visible" },
      /* 20 */ { parent: 19, type: 3, name: "#text", value: "Pier", layout: "visible" },
      /* 21 */ { parent: 17, type: 1, name: "STYLE", inShadow: true },
      // An SVG's title, named in its own case, is no shadow root's and is walked.
      /* 22 */ { parent: 5, type: 1, name: "svg", layout: "visible" },
      /* 23 */ { parent: 22, type: 1, name: "title" }
    ])
    const names = [
      "HTML",
      "HEAD",
      "TITLE",
      "BODY",
      "H1",
      "DIV",
      "DIV",
      "B",
      "P",
      "MY-CARD",
      "SPAN",
      "STYLE",
      "svg",
      "title"
    ]
    assert.deepStrictEqual(drawnPageOf(snapshot), {
      elements: names.length,
      names: Content.namesHashOf(names),
      // The head, not the title inside it; the notice; the paragraph; the shadow root's style; the SVG's title. Each
      // with the hash of the text inside it, element by element.
      undrawn: [
        { at: 1, text: textsOf([], ["Tides"]) },
        { at: 5, text: textsOf(["Sold out"]) },
        { at: 8, text: textsOf(["Members only"]) },
        { at: 11, text: textsOf([]) },
        { at: 13, text: textsOf([]) }
      ],
      // The element hidden around the one shown, with its own text, which is not drawn, as its only run.
      undrawnText: [{ at: 6, runs: [{ text: "Last seats", drawn: false }] }]
    })
  })

  it("gives each run of text right inside an element that the browser did not draw, beside those it drew, as a slot's, and no `<noscript>`'s", () => {
    const snapshot = snapshotOf([
      /* 0 */ { parent: -1, type: 9, name: "#document" },
      /* 1 */ { parent: 0, type: 1, name: "HTML", layout: "visible" },
      /* 2 */ { parent: 1, type: 1, name: "BODY", layout: "visible" },
      // A host whose shadow root shows a run of text, beside a slot a class hides, which shows its fallback text.
      /* 3 */ { parent: 2, type: 1, name: "TICKET-BOX", layout: "visible" },
      /* 4 */ { parent: 3, type: 3, name: "#text", value: " Tickets at the door ", layout: "visible" },
      /* 5 */ { parent: 3, type: 1, name: "SLOT", inShadow: true },
      /* 6 */ { parent: 5, type: 3, name: "#text", value: "Presale access only" },
      // A pseudo-element's text, drawn, which is no text of the page's.
      /* 7 */ { parent: 3, type: 1, name: "::after", layout: "visible", pseudo: true },
      /* 8 */ { parent: 7, type: 3, name: "#text", value: "New", layout: "visible" },
      // A paragraph hidden with nothing inside it shown but a pseudo-element's text.
      /* 9 */ { parent: 2, type: 1, name: "P", layout: "hidden" },
      /* 10 */ { parent: 9, type: 3, name: "#text", value: "Members only", layout: "hidden" },
      /* 11 */ { parent: 9, type: 1, name: "::before", layout: "visible", pseudo: true },
      /* 12 */ { parent: 11, type: 3, name: "#text", value: "Note", layout: "visible" },
      // A `<noscript>`, whose content the browser holds as text, which Content's parse can hold as elements.
      /* 13 */ { parent: 2, type: 1, name: "NOSCRIPT" },
      /* 14 */ { parent: 13, type: 3, name: "#text", value: "<p>Turn on scripts</p>" }
    ])
    const names = ["HTML", "BODY", "TICKET-BOX", "P", "NOSCRIPT"]
    assert.deepStrictEqual(drawnPageOf(snapshot), {
      elements: names.length,
      names: Content.namesHashOf(names),
      undrawn: [{ at: 3, text: textsOf(["Members only"]) }, { at: 4, text: textsOf([]) }],
      undrawnText: [{
        at: 2,
        runs: [{ text: "Tickets at the door", drawn: true }, { text: "Presale access only", drawn: false }]
      }]
    })
  })

  it("hashes a hidden link's target with its text, so that two links of the same words to different pages hash apart", () => {
    assert.deepStrictEqual(linkTo("/presale"), [
      { at: 2, text: Content.textsHashOf([{ runs: ["Buy tickets"], attributes: ["/presale"] }]) }
    ])
    assert.notDeepEqual(linkTo("/presale"), linkTo("/public-sale"))
  })

  it("reads nothing of a snapshot whose text, counted as often as nodes hold it, passes the bound", () => {
    assert.isDefined(drawnPageOf(scriptsOf(7)))
    assert.isUndefined(drawnPageOf(scriptsOf(9)))
  })

  it("gives nothing for a snapshot with no document", () => {
    assert.isUndefined(drawnPageOf({ strings: [], documents: [] }))
  })
})

describe("askedBy", () => {
  // What the browser says it drew, here of a page with nothing in it.
  const nothing: Content.DrawnPage = { elements: 0, names: Content.namesHashOf([]), undrawn: [], undrawnText: [] }
  const read = () => Effect.succeed(nothing)

  it.live("asks for no snapshot when too little time is left for it to come and be read", () =>
    Effect.gen(function*() {
      let asked = 0
      const ask = Effect.sync(() => ++asked)
      // The snapshot must come a second before the end, to be read by then, and half a second more is needed to ask.
      assert.isUndefined(yield* askedBy(Monotonic.after(yield* Monotonic.now, 1_400), ask, read))
      assert.strictEqual(asked, 0)
      assert.deepStrictEqual(yield* askedBy(Monotonic.after(yield* Monotonic.now, 1_600), ask, read), nothing)
      assert.strictEqual(asked, 1)
    }))

  it.live("stops waiting for a snapshot when it can no longer be read by the end, and reads none after", () =>
    Effect.gen(function*() {
      let reads = 0
      const startedAt = yield* Monotonic.now
      const endsBy = Monotonic.after(startedAt, 2_000)
      // The snapshot would come 1.8 seconds in, when reading it, which nothing stops, could run past the end.
      const late = Effect.as(Effect.sleep(Duration.millis(1_800)), 1)
      const given = yield* askedBy(endsBy, late, () => Effect.sync(() => ++reads).pipe(Effect.as(nothing)))
      assert.isUndefined(given)
      assert.strictEqual(reads, 0)
      // Given up a second before the end, the time reading a snapshot is given.
      assert.isBelow((yield* Monotonic.now) - startedAt, 1_500)
    }))
})
