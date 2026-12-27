// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import { Connection, type Protocol } from "@xrio-ai/driver"
import { Duration, Effect } from "effect"
import * as Monotonic from "./Monotonic.ts"

/** The parameters of the layout snapshot `drawnPageOf` reads: the one computed style it needs. */
const snapshotParameters = {
  computedStyles: ["visibility"]
} satisfies Protocol.DOMSnapshot.CaptureSnapshotParams

// The node types of an element and of text, as the DOM numbers them.
const elementNode = 1
const textNode = 3

/**
 * What the browser drew of the page in `document`, one of a layout
 * snapshot's documents, its first, the page's own, unless named, as
 * `Content.DrawnPage` gives it, its elements walked as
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
 * its own, and what the render takes from the elements an element holds,
 * their text and the attributes it gives (`Content.renderedAttributesOf`),
 * is hashed element by element in the order the snapshot walks them
 * (`Content.textsHashOf`). Undefined for no document, and for a snapshot
 * whose text, each text node's and attribute's value counted as often as it
 * is read, is longer than `mostTextRead`, however few bytes the snapshot's
 * table of strings, which gives a repeated string once, took.
 */
export const drawnPageOf = (
  snapshot: Protocol.DOMSnapshot.CaptureSnapshotResult,
  document: Protocol.DOMSnapshot.DocumentSnapshot | undefined = snapshot.documents[0]
): Content.DrawnPage | undefined => {
  if (document === undefined) return undefined
  const { layout, nodes } = document
  const { strings } = snapshot
  const parents = nodes.parentIndex ?? []
  const types = nodes.nodeType ?? []
  const names = nodes.nodeName ?? []
  const values = nodes.nodeValue ?? []
  const count = types.length
  const attributes = nodes.attributes ?? []
  // What reading the snapshot reads, bounded before it is read.
  let textRead = 0
  for (let node = 0; node < count; node++) {
    if (types[node] === textNode) textRead += strings[values[node] ?? -1]?.length ?? 0
    else if (Content.renderedAttributesOf((strings[names[node] ?? -1] ?? "").toLowerCase()).length > 0) {
      for (const value of attributes[node] ?? []) textRead += strings[value]?.length ?? 0
    }
  }
  if (textRead > mostTextRead) return undefined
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
  // The runs of text right inside each walked element, in order, and whether it drew each.
  const ownRuns = new Map<number, Array<{ text: string; drawn: boolean }>>()
  const holdsUndrawnRun = new Set<number>()
  for (let node = 0; node < count; node++) {
    if (types[node] !== textNode) continue
    const run = (strings[values[node] ?? -1] ?? "").trim()
    const element = holder[node] ?? -1
    // A `<noscript>`'s content, which the browser holds as text and Content's parse can hold as elements, is neither's.
    if (run === "" || element < 0 || nameOf(parents[node] ?? -1) === "NOSCRIPT") continue
    const runs = ownRuns.get(element) ?? []
    runs.push({ text: run, drawn: drawn[node] === true })
    ownRuns.set(element, runs)
    if (!drawn[node]) holdsUndrawnRun.add(element)
  }
  const walkedNames: Array<string> = []
  const undrawnAt: Array<{ at: number; node: number }> = []
  const undrawnText: Array<{ at: number; runs: Array<{ text: string; drawn: boolean }> }> = []
  // For each walked element drawn nothing of, the outermost such element around it or itself, and the runs of each
  // walked element inside such an outermost one, element by element in walk order, for the hash of its text.
  const undrawnRoot = new Map<number, number>()
  const textsIn = new Map<number, Array<Content.WalkedText>>()
  // The values of the attributes of an element the render gives, as Content reads them.
  const renderedAttributes = (node: number) => {
    const pairs = attributes[node] ?? []
    return Content.renderedAttributesOf(nameOf(node).toLowerCase()).flatMap((wanted) => {
      for (let at = 0; at + 1 < pairs.length; at += 2) {
        if (strings[pairs[at] ?? -1] === wanted) return [strings[pairs[at + 1] ?? -1] ?? ""]
      }
      return []
    })
  }
  for (let node = 0; node < count; node++) {
    if (!walked(node)) continue
    const at = walkedNames.length
    walkedNames.push(nameOf(node))
    const runs = ownRuns.get(node)
    if (!drawsSomething[node]) {
      const around = undrawnRoot.get(holder[node] ?? -1)
      const root = around ?? node
      undrawnRoot.set(node, root)
      if (around === undefined) {
        undrawnAt.push({ at, node })
        textsIn.set(node, [])
      }
      textsIn.get(root)?.push({ runs: runs?.map((run) => run.text) ?? [], attributes: renderedAttributes(node) })
    } else if (runs !== undefined && holdsUndrawnRun.has(node)) undrawnText.push({ at, runs })
  }
  return {
    elements: walkedNames.length,
    names: Content.namesHashOf(walkedNames),
    undrawn: undrawnAt.map(({ at, node }) => ({ at, text: Content.textsHashOf(textsIn.get(node) ?? []) })),
    undrawnText
  }
}

// How long the browser may take to give what it drew, at most: the snapshot
// of a page of 240,000 elements took 1.6 seconds in Chromium 159, and of
// made-up pages of 150,000 0.1 to 0.4 seconds. A page is asked of up to the
// elements Content's search that reads the answer keeps places for, 250,000,
// and a snapshot larger than `maxDrawnBytes` is set aside.
const drawnWithinMs = 5_000

/**
 * The most of a snapshot read for what the browser drew, in bytes. Reading
 * it, the message's JSON and `drawnPageOf`, runs on the Engine's thread and
 * nothing stops it once it starts, so its size bounds its time: a snapshot
 * of 16 MiB, most of it a script's text, took up to 0.5 seconds. The corpus
 * pages' snapshots were 0.7 MB at the median and 2.4 MB at p90.
 */
export const maxDrawnBytes = Connection.MessageBytes.make(16 * 1024 * 1024)

/**
 * The most text, in characters, `drawnPageOf` reads of a snapshot: a
 * snapshot's table of strings gives a string once however many nodes hold
 * it, so its bytes do not bound what reading it reads. A snapshot of 16 MiB,
 * most of it a script's text, read once, took up to 0.5 seconds.
 */
const mostTextRead = 16 * 1024 * 1024

/**
 * How long reading a snapshot of `maxDrawnBytes` is given, in milliseconds,
 * twice the most it took: the snapshot must come this long before the ask
 * must end, so that reading it ends by then too.
 */
const readingMs = 1_000

/**
 * The least time, in milliseconds, there must be for the snapshot to come
 * before the browser is asked, beside `readingMs`: a snapshot of a corpus
 * page took 288 ms at most, and an ask with less time than this is not made.
 */
const leastAskMs = 500

/** The document a page shows now, as `Page.CurrentDocument` gives it: the loader of it, and how often it changed. */
type DocumentNow = () => Effect.Effect<
  { readonly loaderId: Protocol.Network.LoaderId | undefined; readonly revision: number },
  unknown
>

/**
 * Asks for a snapshot with `ask` and reads it with `read`, ending by
 * `endsBy`: the snapshot must come `readingMs` before it, and is not asked
 * for unless `leastAskMs` more is left, so that reading it, which nothing
 * stops, ends by `endsBy` too; undefined where the time does not allow, the
 * snapshot does not come by then or within `drawnWithinMs`, or the browser
 * cannot give it.
 */
export const askedBy = Effect.fn("DrawnPage.askedBy")(function*<A>(
  endsBy: Monotonic.Moment,
  ask: Effect.Effect<A | undefined, unknown>,
  read: (asked: A) => Effect.Effect<Content.DrawnPage | undefined, unknown>
) {
  return yield* Effect.gen(function*() {
    const msLeft = endsBy - readingMs - (yield* Monotonic.now)
    if (msLeft < leastAskMs) return undefined
    const asked = yield* ask.pipe(Effect.timeoutOption(Duration.millis(Math.min(msLeft, drawnWithinMs))))
    return asked._tag === "Some" && asked.value !== undefined ? yield* read(asked.value) : undefined
  }).pipe(Effect.orElseSucceed(() => undefined))
})

/**
 * Asks the browser what it drew of the page `page` shows, as `drawnPageOf`
 * reads it, when it still shows the document `read` names, the one whose
 * HTML was read, before and after the snapshot; undefined when it has gone
 * on to another, when the snapshot is longer than `maxBytes`, when it does
 * not come and is not read by `endsBy` (`askedBy`), or when the browser
 * cannot give it.
 */
export const drawnOn = Effect.fn("DrawnPage.drawnOn")(function*(
  page: Pick<Connection.Channel, "send">,
  current: DocumentNow,
  read: { readonly loaderId: Protocol.Network.LoaderId | undefined; readonly revision: number },
  maxBytes: Connection.MessageBytes,
  endsBy: Monotonic.Moment
) {
  const same = Effect.map(current(), (now) => now.loaderId === read.loaderId && now.revision === read.revision)
  return yield* askedBy(
    endsBy,
    Effect.gen(function*() {
      if (!(yield* same)) return undefined
      return yield* page.send("DOMSnapshot.captureSnapshot", snapshotParameters, { maxBytes })
    }),
    (snapshot) =>
      Effect.gen(function*() {
        const drawn = drawnPageOf(snapshot)
        return (yield* same) ? drawn : undefined
      })
  )
})

/**
 * Asks the browser what it drew of the document of the page's frame that
 * fills it (`Page.readFillingFrame`), as `drawnPageOf` reads it, `frame`
 * naming that frame and the loader of the document whose HTML was read:
 * through the page's own snapshot, which holds the documents of the frames
 * in its renderer process, for a frame there, as one of the page's own site
 * usually is; through the frame's own target, which `frameTarget` gives by
 * the frame's id, for one in a process of its own, as one of another site
 * is. Only while the page still shows the document `read` names, and the
 * frame the document `frame` names, before and after the snapshot; undefined
 * as `drawnOn` gives it otherwise, and for a frame neither holds.
 */
export const drawnOnFrame = Effect.fn("DrawnPage.drawnOnFrame")(function*(
  page: Pick<Connection.Channel, "send">,
  current: DocumentNow,
  read: { readonly loaderId: Protocol.Network.LoaderId | undefined; readonly revision: number },
  frame: { readonly frameId: Protocol.Page.FrameId; readonly loaderId: Protocol.Network.LoaderId },
  frameTarget: (frameId: string) => Effect.Effect<Connection.Channel | undefined>,
  maxBytes: Connection.MessageBytes,
  endsBy: Monotonic.Moment
) {
  const pageSame = Effect.map(current(), (now) => now.loaderId === read.loaderId && now.revision === read.revision)
  // The channel that holds the frame's document now, and whether it is the page's, when that document is the one read.
  const holding = Effect.gen(function*() {
    const inPage = frameIn((yield* page.send("Page.getFrameTree")).frameTree, frame.frameId)
    if (inPage !== undefined) {
      return inPage.loaderId === frame.loaderId
        ? { channel: page, ownTarget: false }
        : undefined
    }
    const target = yield* frameTarget(frame.frameId)
    if (target === undefined) return undefined
    const loaderId = (yield* target.send("Page.getFrameTree")).frameTree.frame.loaderId
    return loaderId === frame.loaderId ? { channel: target, ownTarget: true } : undefined
  })
  return yield* askedBy(
    endsBy,
    Effect.gen(function*() {
      if (!(yield* pageSame)) return undefined
      const held = yield* holding
      if (held === undefined) return undefined
      const snapshot = yield* held.channel.send("DOMSnapshot.captureSnapshot", snapshotParameters, { maxBytes })
      return { held, snapshot }
    }),
    ({ held, snapshot }) =>
      Effect.gen(function*() {
        const document = held.ownTarget
          ? snapshot.documents[0]
          : snapshot.documents.find((each) => snapshot.strings[each.frameId] === frame.frameId)
        const drawn = document === undefined ? undefined : drawnPageOf(snapshot, document)
        return (yield* pageSame) && (yield* holding)?.channel === held.channel ? drawn : undefined
      })
  )
})

/** The frame `frameId` in `tree`, a frame tree, or none. */
const frameIn = (
  tree: Protocol.Page.FrameTree,
  frameId: Protocol.Page.FrameId
): Protocol.Page.Frame | undefined => {
  const pending = [tree]
  for (let each = pending.pop(); each !== undefined; each = pending.pop()) {
    if (each.frame.id === frameId) return each.frame
    pending.push(...each.childFrames ?? [])
  }
  return undefined
}
