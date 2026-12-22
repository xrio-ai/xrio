// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import type { Protocol } from "@xrio-ai/driver"
import { drawnPageOf } from "../src/DrawnPage.ts"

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
      // The head, not the title inside it; the notice; the paragraph; the shadow root's style; the SVG's title.
      undrawn: [1, 5, 8, 11, 13],
      // The element hidden around the one shown, whose own text is not drawn.
      undrawnText: [6]
    })
  })

  it("gives nothing for a snapshot with no document", () => {
    assert.isUndefined(drawnPageOf({ strings: [], documents: [] }))
  })
})
