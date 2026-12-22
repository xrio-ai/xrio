// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import type { Connection, Page, Protocol } from "@xrio-ai/driver"
import { Duration, Effect } from "effect"

/** The parameters of the layout snapshot `drawnPageOf` reads: the one computed style it needs. */
const snapshotParameters = {
  computedStyles: ["visibility"]
} satisfies Protocol.DOMSnapshot.CaptureSnapshotParams

// The node types of an element and of text, as the DOM numbers them.
const elementNode = 1
const textNode = 3

/**
 * What the browser drew of the page in a layout snapshot's first document,
 * the page's own, as `Content.DrawnPage` gives it, its elements walked as
 * the snapshot walks them: the page as the browser shows it, each shadow
 * root's content in its host, each slot filled with what it is given, and no
 * template's content. A pseudo-element, and the text it shows, are not the
 * page's own, nor is a `<noscript>`'s text, which Content's parse can hold as
 * elements; and the slots, `<base>`s and `<title>`s of a shadow root are not
 * walked, as Content puts shadow roots in place without them, so a run of
 * text a slot holds is its host's. A node is drawn when it has a layout
 * object whose `visibility` is `visible`, so that what `display: none` hides
 * on it or an element around it, which makes none, and what `visibility:
 * hidden` hides, are not. Each run of text is read trimmed, as Content reads
 * its own, and an element's text is hashed however it is split into runs
 * (`Content.textsHashOf`). Undefined for a snapshot with no document.
 */
export const drawnPageOf = (snapshot: Protocol.DOMSnapshot.CaptureSnapshotResult): Content.DrawnPage | undefined => {
  const document = snapshot.documents[0]
  if (document === undefined) return undefined
  const { layout, nodes } = document
  const { strings } = snapshot
  const parents = nodes.parentIndex ?? []
  const types = nodes.nodeType ?? []
  const names = nodes.nodeName ?? []
  const values = nodes.nodeValue ?? []
  const count = types.length
  const pseudo = new Set(nodes.pseudoType?.index ?? [])
  const inShadow = new Set(nodes.shadowRootType?.index ?? [])
  const drawn = Array.from({ length: count }, (): boolean => false)
  for (let entry = 0; entry < layout.nodeIndex.length; entry++) {
    const node = layout.nodeIndex[entry] ?? -1
    const visibility = strings[layout.styles[entry]?.[0] ?? -1]
    if (node >= 0 && node < count && visibility === "visible") drawn[node] = true
  }
  const nameOf = (node: number) => strings[names[node] ?? -1] ?? ""
  // Elements Content walks: neither a pseudo-element nor a shadow root's slot, `<base>` or `<title>`, which
  // the browser names in capitals as an HTML element's.
  const walked = (node: number) =>
    types[node] === elementNode && !pseudo.has(node) &&
    !(inShadow.has(node) && ["SLOT", "BASE", "TITLE"].includes(nameOf(node)))
  // Each node's nearest walked element around it, -1 for none: parents come before their children. Nothing inside a
  // pseudo-element has one, as none of it is the page's.
  const holder = Array.from({ length: count }, (): number => -1)
  for (let node = 0; node < count; node++) {
    const parent = parents[node] ?? -1
    holder[node] = parent < 0 || pseudo.has(parent) ? -1 : walked(parent) ? parent : holder[parent] ?? -1
  }
  // Whether anything of each node, or inside it, is drawn, children first, as they come after their parents.
  const drawsSomething = drawn.map((own, node) => own && !pseudo.has(node))
  for (let node = count - 1; node > 0; node--) {
    const parent = parents[node] ?? -1
    if (parent >= 0 && drawsSomething[node] && !pseudo.has(node)) drawsSomething[parent] = true
  }
  // The runs of text right inside each walked element that it did not draw, and the hash of all of its own runs.
  const undrawnRuns = new Map<number, Array<string>>()
  const textHash = Array.from({ length: count }, (): number => 0)
  for (let node = 0; node < count; node++) {
    if (types[node] !== textNode) continue
    const run = (strings[values[node] ?? -1] ?? "").trim()
    const element = holder[node] ?? -1
    // A `<noscript>`'s content, which the browser holds as text and Content's parse can hold as elements, is neither's.
    if (run === "" || element < 0 || nameOf(parents[node] ?? -1) === "NOSCRIPT") continue
    textHash[element] = ((textHash[element] ?? 0) + Content.textsHashOf([run])) >>> 0
    if (!drawn[node]) undrawnRuns.set(element, [...undrawnRuns.get(element) ?? [], run])
  }
  // The hash of the runs of text inside each walked element, its own and those of the elements it holds.
  for (let node = count - 1; node > 0; node--) {
    const around = holder[node] ?? -1
    if (around >= 0 && walked(node)) textHash[around] = ((textHash[around] ?? 0) + (textHash[node] ?? 0)) >>> 0
  }
  const walkedNames: Array<string> = []
  const undrawn: Array<{ at: number; text: number }> = []
  const undrawnText: Array<{ at: number; texts: Array<string> }> = []
  for (let node = 0; node < count; node++) {
    if (!walked(node)) continue
    const at = walkedNames.length
    walkedNames.push(nameOf(node))
    const around = holder[node] ?? -1
    const aroundUndrawn = around >= 0 && !drawsSomething[around]
    const runs = undrawnRuns.get(node)
    if (!drawsSomething[node]) {
      if (!aroundUndrawn) undrawn.push({ at, text: textHash[node] ?? 0 })
    } else if (runs !== undefined) undrawnText.push({ at, texts: runs })
  }
  return {
    elements: walkedNames.length,
    names: Content.namesHashOf(walkedNames),
    undrawn,
    undrawnText
  }
}

// How long the browser may take to give what it drew: a page of 240,000
// elements, near the most a page the region rule reads may hold, took 1.6
// seconds in Chromium 159.
const drawnWithinMs = 5_000

/**
 * Asks the browser what it drew of the page `page` shows, as `drawnPageOf`
 * reads it, when it still shows the document `read` names, the one whose
 * HTML was read, before and after the snapshot; undefined when it has gone
 * on to another, when the snapshot is longer than `maxBytes` or takes longer
 * than `drawnWithinMs`, or when the browser cannot give it.
 */
export const drawnOn = Effect.fn("DrawnPage.drawnOn")(function*(
  page: Page.Page,
  current: Page.CurrentDocument,
  read: { readonly loaderId: Protocol.Network.LoaderId | undefined; readonly revision: number },
  maxBytes: Connection.MessageBytes
) {
  const same = Effect.map(current(), (now) => now.loaderId === read.loaderId && now.revision === read.revision)
  const taken = Effect.gen(function*() {
    if (!(yield* same)) return undefined
    const snapshot = yield* page.send("DOMSnapshot.captureSnapshot", snapshotParameters, { maxBytes })
    const drawn = drawnPageOf(snapshot)
    return (yield* same) ? drawn : undefined
  })
  return yield* taken.pipe(
    Effect.timeoutOption(Duration.millis(drawnWithinMs)),
    Effect.map((given) => given._tag === "Some" ? given.value : undefined),
    Effect.orElseSucceed(() => undefined)
  )
})
