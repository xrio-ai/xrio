// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Connection } from "@xrio-ai/driver"
import { Effect, Layer } from "effect"
import * as Fetcher from "../src/Fetcher.ts"
import { engineLayer, executablePath, fetcherOver, html, request } from "./Fetchers.ts"
import { makeTextSite } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The Fetcher's tests with a browser of what the region around a page's own
// heading leaves out: what the browser does not draw, as it says when asked.

const listOf = (texts: ReadonlyArray<string>) => `<ul>${texts.map((text) => `<li>${text}</li>`).join("")}</ul>`

/**
 * An event's page whose header, with its date and place in short items,
 * stands beside a short notice and seat map, which Readability takes alone,
 * so that the region around its heading is given. The header also holds a
 * notice its stylesheet hides by a class, and a line hidden by `visibility`
 * around one shown; `head` and `beside` add to its head and its header.
 */
const eventPage = ({ head = "", beside = "" }: { readonly head?: string; readonly beside?: string } = {}) =>
  `<!DOCTYPE html><html><head><title>Harbor Lights Quartet | Fernvale Tickets</title>
<style>.held-notice { display: none } .faded { visibility: hidden } .faded b { visibility: visible }</style>${head}</head><body>
<div id="app">
<div class="event-top"><header><h1>Harbor Lights Quartet</h1>
${
    listOf([
      "with The Tidewater Trio",
      "Sat, Mar 14, 8:00 PM",
      "Fernvale Concert Hall",
      "12 Pier Street, Fernvale",
      "Doors open at 7:00 PM",
      "All ages welcome",
      "Tickets from $35 to $90",
      "Seated, no standing",
      "Runs about two hours",
      "Bar opens at 6:30 PM",
      "No re-entry",
      "Step-free access"
    ])
  }
${listOf(["Harbor suite in full", "Encore with the trio", "Signed records at the bar"])}
<ul><li class="held-notice">Sold out</li><li class="faded">Last seats tonight <b>Box office opens at noon</b></li></ul>
${beside}</header></div>
<nav class="menu"><a href="/">Home</a> <a href="/concerts">Concerts</a> <a href="/help">Help</a></nav>
<div class="event-wrapper"><div class="event">
<div class="status"><span>This event has started, so ticket sales online have ended for it.</span> <button>Find similar events</button></div>
<section class="seats"><h2>Seat Map</h2><p>The seat map for this event is not shown online, and every seat in the hall, from the floor to the balcony, is sold at the box office from noon on the day.</p></section>
</div></div>
</div></body></html>`

/**
 * What a page's parse and the browser's walk of it must agree on: shadow
 * roots, open and closed, declared and attached by a script, with a slot
 * filled, one left to its fallback and a child no slot takes; a host whose
 * shadow root shows a run of text beside a slot its class hides; a notice
 * hidden by a class around a host of its own; a template; a pseudo-element;
 * an SVG with a title; a `<noscript>`; and a frame.
 */
const builtParts = `
<card-note><template shadowrootmode="open"><style>p { margin: 0 }</style><p><slot name="lead">Fallback lead</slot></p><slot></slot></template><span>Pier tickets at the door</span><i slot="none">Never shown</i></card-note>
<ticket-box><template shadowrootmode="open"><style>.presale { display: none }</style>Tickets at the door <slot class="presale">Presale access only</slot></template></ticket-box>
<div class="held-notice"><gift-note><template shadowrootmode="open"><b>Gift cards sold out</b><slot></slot></template><span>Ask at the bar</span></gift-note></div>
<closed-note></closed-note>
<script>document.querySelector("closed-note").attachShadow({ mode: "closed" }).innerHTML = "<b>Coat check by the stairs</b><slot></slot>"</script>
<template><p>Kept apart</p></template>
<svg width="10" height="10"><title>Map pin</title><circle cx="5" cy="5" r="4"></circle></svg>
<noscript><p>Turn on scripts</p></noscript>
<iframe srcdoc="<p>Framed</p>" width="10" height="10"></iframe>`

/** A page that shows nothing but a frame of `src` that fills it. */
const framePage = (src: string) =>
  `<!DOCTYPE html><html><head><title>Harbor Lights Quartet | Fernvale Tickets</title></head>
<body style="margin: 0"><iframe src="${src}" style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0"></iframe></body></html>`

const eventSite = makeTextSite({
  "/trace": { status: 200, body: "ip=93.184.216.34\nloc=de\n" },
  "/event": html(200, eventPage()),
  "/event-built": html(
    200,
    eventPage({ head: `<style>header h1::before { content: "Live: " }</style>`, beside: builtParts })
  ),
  // A page a frame of the event's page, of the page's own site, fills.
  "/event-framed": html(200, framePage("/event")),
  // Its snapshot is long, by a script's text no browser shows, past a bound of 64 KiB.
  "/event-long": html(200, eventPage({ head: `<script type="text/plain">${"No seats left. ".repeat(8_000)}</script>` }))
})

/** The Markdown of the page at `path` of the event site, as `fetcher` reads it in `headless` Mode. */
const markdownOf = (origin: string, path: string) =>
  Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const { data } = yield* fetcher.fetch(yield* request({ url: `${origin}${path}`, mode: "headless" }))
    return data.markdown ?? ""
  })

describe.skipIf(executablePath === undefined)("Fetcher with a browser, and the region around a page's heading", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("as the browser drew the page", (it) => {
    it.effect(
      "leaves out of the region what the browser does not draw, and keeps what it draws",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* eventSite
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          for (const path of ["/event", "/event-built"]) {
            const markdown = yield* markdownOf(origin, path).pipe(Effect.provide(engine))
            // The region, with what the browser shows of it.
            for (const expected of ["12 Pier Street, Fernvale", "Seat Map", "Box office opens at noon"]) {
              assert.include(markdown, expected, path)
            }
            // Not what its stylesheet hides, by `display: none` or `visibility: hidden`.
            for (const unexpected of ["Sold out", "Last seats tonight"]) assert.notInclude(markdown, unexpected, path)
          }
          // Of the shadow roots' hosts, the run of text shown beside the slot hidden, and nothing of the one hidden.
          const built = yield* markdownOf(origin, "/event-built").pipe(Effect.provide(engine))
          assert.include(built, "Tickets at the door")
          for (const unexpected of ["Presale access only", "Gift cards sold out", "Ask at the bar"]) {
            assert.notInclude(built, unexpected)
          }
        }),
      60_000 * timeScale
    )

    it.effect(
      "leaves out what the browser does not draw of a frame that fills the page, of the page's site or another",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* eventSite
          // A page of another site, which the browser shows from a renderer process of its own, filled by the event's.
          const elsewhere = yield* makeTextSite({
            "/": html(200, framePage(`${origin.replace("127.0.0.1", "localhost")}/event`))
          })
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          for (const page of [`${origin}/event-framed`, `${elsewhere.origin}/`]) {
            const fetcher = yield* Fetcher.Fetcher.pipe(Effect.provide(engine))
            const { data } = yield* fetcher.fetch(yield* request({ url: page, mode: "headless" }))
            const markdown = data.markdown ?? ""
            for (const expected of ["12 Pier Street, Fernvale", "Seat Map", "Box office opens at noon"]) {
              assert.include(markdown, expected, page)
            }
            for (const unexpected of ["Sold out", "Last seats tonight"]) assert.notInclude(markdown, unexpected, page)
          }
        }),
      60_000 * timeScale
    )

    it.effect(
      "gives the pick alone where the browser cannot say what it drew, as when its snapshot is too long",
      () =>
        Effect.gen(function*() {
          const { origin } = yield* eventSite
          const engine = yield* Layer.build(engineLayer({ echoEndpoint: `${origin}/trace` }))
          const unbounded = yield* markdownOf(origin, "/event-long").pipe(Effect.provide(engine))
          assert.include(unbounded, "12 Pier Street, Fernvale")
          const bounded = yield* fetcherOver(engine, {
            maxSnapshotAnswerBytes: Connection.MessageBytes.make(64 * 1024)
          })
          const markdown = yield* markdownOf(origin, "/event-long").pipe(
            Effect.provideService(Fetcher.Fetcher, bounded)
          )
          assert.include(markdown, "Seat Map")
          for (const unexpected of ["12 Pier Street, Fernvale", "Sold out"]) assert.notInclude(markdown, unexpected)
        }),
      60_000 * timeScale
    )
  })
})
