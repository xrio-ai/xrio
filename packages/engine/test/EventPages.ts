// SPDX-License-Identifier: AGPL-3.0-only

const listOf = (texts: ReadonlyArray<string>) => `<ul>${texts.map((text) => `<li>${text}</li>`).join("")}</ul>`

/**
 * An event's page whose header, with its date and place in short items,
 * stands beside a short notice and seat map, which Readability takes alone,
 * so that the region around its heading is given. The header also holds a
 * notice its stylesheet hides by a class, and a line hidden by `visibility`
 * around one shown; `head` and `beside` add to its head and its header.
 */
export const eventPage = ({ head = "", beside = "" }: { readonly head?: string; readonly beside?: string } = {}) =>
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
