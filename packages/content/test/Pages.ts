// SPDX-License-Identifier: AGPL-3.0-only
// Pages for the tests, written for them: an article inside the furniture of a
// typical site, and pages that exercise one rule each.

const paragraph = (sentence: string) =>
  `<p>${sentence} The water rises and falls twice a day along most coasts, and the timing shifts by about fifty minutes from one day to the next, which sailors have tracked for centuries.</p>`

/** An article with navigation, a sidebar, a footer, a cookie banner and scripts around it. */
export const article = `<!DOCTYPE html>
<html lang="en">
<head>
<title>How tides work | Coastal Notes</title>
<meta name="description" content="Why the sea rises and falls.">
<link rel="canonical" href="/tides">
<style>.banner { position: fixed }</style>
<script>window.tracker = "script text"</script>
</head>
<body>
<nav><a href="/">Home</a> <a href="/archive">Archive</a> <a href="javascript:void(0)">Menu</a></nav>
<div class="banner">We use cookies to improve your visit.</div>
<main>
<article>
<h1>How tides work</h1>
${paragraph("The Moon pulls on the oceans.")}
${paragraph("The Sun pulls too, about half as strongly.")}
<p>Read more about <a href="/moon#orbit">the Moon's orbit</a> and <a href="https://example.org/sun">the Sun</a>.</p>
<ul><li>Spring tides come at new and full moon.</li><li>Neap tides come at the quarters.</li></ul>
<table><tr><th>Place</th><th>Range</th></tr><tr><td>Bay of Fundy</td><td>16 m</td></tr></table>
<pre><code>height = mean + amplitude * cos(phase)
  indented line</code></pre>
<img src="/images/tide.png" alt="A tide chart">
<img src="data:image/png;base64,iVBORw0KGgo=" alt="Inline pixel">
<!-- an editor's note -->
${paragraph("Local geography shapes every tide.")}
</article>
</main>
<aside><h2>Related</h2><a href="/waves">Waves</a></aside>
<footer>Copyright Coastal Notes. <a href="/about">About</a></footer>
<noscript>Please turn on JavaScript.</noscript>
<script>document.write("more script text")</script>
</body>
</html>`

/** A page built from web components, as Chrome serializes it with its shadow roots. */
export const webComponents = `<!DOCTYPE html><html><head><title>Cards</title></head><body>
<x-card><template shadowrootmode="open"><h2><slot name="title"></slot></h2><div><slot></slot></div><footer><slot name="footer">Fallback footer</slot></footer></template><span slot="title">Open title</span><p>Open body</p><p slot="nowhere">Assigned to no slot</p></x-card>
<x-secret><template shadowrootmode="closed"><p>Closed text</p></template></x-secret>
<x-outer><template shadowrootmode="open"><section><x-inner><template shadowrootmode="open"><em><slot></slot></em></template>Nested text</x-inner></section></template></x-outer>
</body></html>`

/** A page whose relative URLs resolve against a `<base href>` on another host. */
export const withBase = `<!DOCTYPE html><html><head><base href="https://cdn.example/docs/"></head><body>
<a href="guide">Guide</a> <a href="/root">Root</a> <a href="#top">Top</a> <a href="mailto:team@example.com">Mail</a>
<a href="guide#part-2">Guide, part 2</a> <a href="https://other.example/x">Other</a>
</body></html>`

/** A page whose only title is its OpenGraph title, with its language in a header. */
export const openGraphOnly = `<!DOCTYPE html><html><head>
<meta property="og:title" content="  Shared   title ">
<meta property="og:description" content="Shared description">
<meta http-equiv="Content-Language" content="de">
</head><body><p>Hallo</p></body></html>`

/** A page with too little text for Readability to call anything its main content. */
export const short =
  `<!DOCTYPE html><html><head><title>Status</title></head><body><p>All systems normal.</p></body></html>`

/** An article whose headline is not its page title. */
export const headlineUnlikeTitle = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<article><h1>Notes from the shore</h1>
${paragraph("The tide came in slowly over the flats.")}
${paragraph("By evening the water had reached the dunes.")}
</article></body></html>`

/**
 * A page whose article, under `title`, holds `body` between two paragraphs
 * long enough for Readability to take it as the main content.
 */
export const articleWith = (title: string, body: string, head = "") =>
  `<!DOCTYPE html><html><head><title>${title}</title>${head}</head><body>
<nav><a href="/">Home</a></nav>
<article>
${paragraph("The tide came in slowly over the flats.")}
${body}
${paragraph("By evening the water had reached the dunes.")}
</article></body></html>`

/**
 * A page that a script builds, with its article in `<noscript>` for browsers
 * that run no script, as server-rendered applications often send it.
 */
export const articleInNoscript = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<nav><a href="/">Home</a></nav>
<div id="app"></div>
<noscript><article>
<h1>Notes from the shore</h1>
${paragraph("The tide came in slowly over the flats.")}
${paragraph("By evening the water had reached the dunes.")}
<p>Next: <a href="/shore/night">the shore at night</a>.</p>
</article></noscript>
<script src="/app.js"></script>
</body></html>`

/**
 * A forum thread laid out as a table, as older forum software builds one: a
 * row for each post, its author in one cell and its text in the next.
 */
export const threadInTable = `<!DOCTYPE html><html><head><title>Tide tables | Coastal Forum</title></head><body>
<nav><a href="/">Home</a> <a href="/forum">Forum</a></nav>
<h1>Tide tables</h1>
<table class="thread"><tbody>
<tr><td class="author"><p>marina</p><p>Posts: 12</p></td><td class="post">${
  paragraph("Where can I find this month's tide tables?")
}</td></tr>
<tr><td class="author"><p>harbormaster</p><p>Posts: 340</p></td><td class="post">${
  paragraph("The port office prints them every month.")
}</td></tr>
</tbody></table>
<footer>Copyright Coastal Forum.</footer>
</body></html>`

const listingItem = (rank: number, title: string) =>
  `<tr><td>${rank}.</td><td><a href="/item/${rank}">${title}</a> (example.org)</td></tr>
<tr><td></td><td>${rank * 10} points by sailor, 2 hours ago, with comments from readers along the coast</td></tr>`

/**
 * A listing laid out inside a table that lays out the whole page, as some
 * news sites build their front page: the listing's own table sits in a cell
 * of the page's.
 */
export const listingInLayoutTable = `<!DOCTYPE html><html><head><title>Coastal News</title></head><body>
<table id="layout">
<tr><td><a href="/">Coastal News</a> | <a href="/new">new</a></td></tr>
<tr><td><table class="items">
${listingItem(1, "Tide tables for the coming month")}
${listingItem(2, "A new lighthouse opens on the point")}
${listingItem(3, "Harbor dredging starts in spring")}
</table></td></tr>
<tr><td>Guidelines | FAQ</td></tr>
</table></body></html>`

const products = [
  "Canvas tote bag",
  "Enamel camp mug",
  "Wool watch cap",
  "Brass deck lantern",
  "Linen beach towel",
  "Cedar tide clock",
  "Rope door stop",
  "Copper rain gauge",
  "Sailcloth duffel",
  "Driftwood photo frame",
  "Cotton rope hammock",
  "Pewter compass"
]

const productTile = (name: string, index: number) =>
  `<li><a href="/product/${index}"><img src="/images/${index}.jpg" alt=""><span>${name}</span></a>
<span>$${18 + index}.00</span> <span>Ships tomorrow</span></li>`

/**
 * A store's front page: a menu, a promotion, two grids of products and a
 * footer. Its only paragraphs are the promotion's, which Readability takes
 * for the main content, a sliver of what the page shows.
 */
export const storeFront = `<!DOCTYPE html><html><head><title>Harbor Goods</title></head><body>
<header><nav><a href="/">Home</a> <a href="/new">New arrivals</a> <a href="/sale">Sale</a></nav></header>
<div class="promo"><p>Gift cards, in any amount, are sent the same day, by email, with a note of your own.</p>
<p>Free shipping on every order over $25, this week only, from any of our stores.</p></div>
<section><h2>Picked for you</h2><ul>
${products.map(productTile).join("\n")}
</ul></section>
<section><h2>Back in stock</h2><ul>
${products.toReversed().map((name, index) => productTile(name, index + 20)).join("\n")}
</ul></section>
<footer><a href="/help">Help</a> <a href="/stores">Find a store</a> Harbor Goods</footer>
</body></html>`

const privacyNotice = [
  "We and our partners use cookies, and similar technologies, to measure how you use the site and to improve it.",
  "Analytical cookies tell us which pages are read, how long a visit lasts, and where readers leave the site.",
  "Marketing cookies, set by our partners, show you offers on other sites, based on what you looked at here.",
  "You can accept them all, refuse those that are not needed, or choose them one by one, and change it later."
]

/**
 * The same front page with its cookie settings open over it, in an element
 * marked as a dialog, whose paragraphs Readability takes for the main content.
 */
export const storeFrontUnderDialog = storeFront.replace(
  "</body>",
  `<div role="dialog" aria-label="Cookie settings"><h2>Your privacy</h2>
${privacyNotice.map((sentence) => `<p>${sentence}</p>`).join("\n")}
<button>Accept all</button> <button>Refuse</button></div></body>`
)

/**
 * The same front page under a dialog whose text sits right in it, with no
 * paragraph of its own, beside its buttons, its roles written as `role`
 * allows, in another case and with spaces around them.
 */
export const storeFrontUnderBareDialog = storeFront.replace(
  "</body>",
  `<div role=" Dialog " aria-label="Cookie settings">${privacyNotice.join(" ")}
<button>Accept all</button> <button>Refuse</button></div></body>`
)

const guide = Array.from({ length: 120 }, (_, index) => `<a href="/guide/${index}">Coastal guide number ${index}</a>`)

/**
 * A short article on a page whose long menu of links is hidden until opened,
 * by its `hidden` attribute when `hidden` is true.
 */
export const shortArticleBesideMenu = (hidden: boolean) =>
  articleWith("Field notes", "").replace("<nav>", `<nav${hidden ? " hidden" : ""}>${guide.join(" ")}</nav>\n<nav>`)

/**
 * A short article on a page whose long menu of links is in a `<dialog>`,
 * open or closed, as a browser keeps a dialog until a script shows it.
 */
export const shortArticleBesideMenuDialog = (open: boolean) =>
  articleWith("Field notes", "").replace(
    "<nav>",
    `<dialog${open ? " open" : ""}><nav>${guide.join(" ")}</nav></dialog>\n<nav>`
  )

/**
 * The front page under the dialog whose text sits right in it, which an
 * inline style hides with `!important`, as a page hides its cookie dialog
 * once it is answered.
 */
export const storeFrontUnderBareDialogHiddenImportantly = storeFrontUnderBareDialog.replace(
  `<div role=" Dialog "`,
  `<div style="display: none !important" role=" Dialog "`
)

/**
 * A short article on a page whose long menu of links is folded in a
 * `<details>`, open or closed, under a summary.
 */
export const shortArticleBesideFoldedMenu = (open: boolean) =>
  articleWith("Field notes", "").replace(
    "<nav>",
    `<details${open ? " open" : ""}><summary>All guides</summary><nav>${guide.join(" ")}</nav></details>\n<nav>`
  )

/**
 * A short article on a page whose long menu of links an inline style hides,
 * `style` being that style.
 */
export const shortArticleBesideStyledMenu = (style: string) =>
  articleWith("Field notes", "").replace("<nav>", `<nav style="${style}">${guide.join(" ")}</nav>\n<nav>`)

/**
 * The store's front page holding a closed `<dialog>` of shipping help, its
 * paragraphs longer than the promotion's, which a browser does not show.
 */
export const storeFrontWithClosedHelp = storeFront.replace(
  "</body>",
  `<dialog><h2>Shipping and returns</h2>
${privacyNotice.map((sentence) => `<p>${sentence.replace("cookies", "parcels")}</p>`).join("\n")}
${privacyNotice.map((sentence) => `<p>${sentence.replace("cookies", "returns")}</p>`).join("\n")}
</dialog></body>`
)

/**
 * The article under a settings dialog shown over the page that repeats the
 * article's first paragraphs, as a dialog can quote a page's own text.
 */
export const articleUnderRepeatingDialog = article.replace(
  "</body>",
  `<div role="dialog" aria-label="Settings"><h2>About this page</h2>
${paragraph("The Moon pulls on the oceans.")}
${paragraph("The Sun pulls too, about half as strongly.")}
<button>Close</button></div></body>`
)

/**
 * The store's front page whose product grids an inline style shows, its
 * first `display` overridden by a later one.
 */
export const storeFrontShownByLaterStyle = storeFront.replaceAll(
  "<section>",
  `<section style="display: none; display: grid">`
)

/**
 * The front page under the dialog whose text sits right in it, which an
 * inline style shows, its first `display` overridden by a later one.
 */
export const storeFrontUnderBareDialogShownByLaterStyle = storeFrontUnderBareDialog.replace(
  `<div role=" Dialog "`,
  `<div style="display:none;display:flex" role=" Dialog "`
)

const profileMenu = [
  "Home",
  "Search",
  "Activity",
  "Saved",
  "Lists",
  "Messages",
  "Events",
  "Groups",
  "Settings",
  "Help",
  "Profile",
  "More"
]

const profilePosts = [
  "Set up the small refractor on the ridge tonight, and the rings stayed sharp until the clouds came in at two.",
  "The club's spring star party moves to the lake field this year, with parking by the old boathouse gate.",
  "Three hours on one faint galaxy, and the stacked frames finally show its dust lanes. Worth every cold minute.",
  "New eyepiece case finished: walnut sides, foam cut by hand, and room left over for the red flashlight.",
  "Reminder that the library lends two telescopes to card holders, each with a printed guide to the season.",
  "Caught the space station crossing the full disc of the moon, a dark dot gone in less than a second."
]

/**
 * A profile page: a menu longer than the dialog below, then the profile and its posts, each post's reply
 * button labeled by an icon's text the page marks `aria-hidden="true"`.
 * With `signUp`, a modal sign-up dialog, `aria-modal="true"`, is shown over
 * it, and the page marks everything behind the dialog `aria-hidden="true"`,
 * as a page hides its background from screen readers while a modal is open,
 * though a reader still sees it behind the dialog. Without, the same profile
 * stays `aria-hidden="true"`, as text a page keeps from being read.
 */
export const profileBehindSignUp = (signUp: boolean) =>
  `<!DOCTYPE html><html><head><title>Mara Quill</title></head><body>
<nav>${profileMenu.map((item) => `<a href="/${item.toLowerCase()}">${item}</a>`).join(" ")}</nav>
<div aria-hidden="true"><main><h1>Mara Quill</h1><p>Amateur astronomer, eyepiece maker, club secretary.</p>
${
    profilePosts.map((post) =>
      `<article><p>${post}</p><button><span aria-hidden="true">Reply icon</span> Reply</button></article>`
    ).join("\n")
  }
</main></div>
${
    signUp
      ? `<div role="dialog" aria-modal="true"><h2>Say more on Starboard</h2>
<p>Join to share what you see, follow the people you know and more.</p><button>Sign up</button></div>`
      : ""
  }
</body></html>`

/**
 * The profile with its sign-up dialog inside a closed `<details>`, which
 * folds it out of view, so no dialog is shown over the profile.
 */
export const profileBehindFoldedSignUp = profileBehindSignUp(true)
  .replace(`<div role="dialog"`, `<details><summary>Help</summary><div role="dialog"`)
  .replace("<button>Sign up</button></div>", "<button>Sign up</button></div></details>")

/**
 * An article a reader sees whole, with a modal sign-up dialog,
 * `aria-modal="true"`, shown beside it, while the article marks out of view
 * an icon's label and a gallery's slide, each `aria-hidden="true"`, as it
 * would with no dialog.
 */
export const articleBesideSignUp = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<article><h1>Field notes from the lake</h1>
<p><span aria-hidden="true">Share icon</span> Share these notes</p>
<p>The ice went out of the north bay a week early this spring, and the loons came back two days after it.</p>
<p>Along the east shore the beavers have raised their dam again, flooding the old trail by the cedar stand.</p>
<figure><figcaption>Slide one: the north bay in April</figcaption></figure>
<figure aria-hidden="true"><figcaption>Slide two: the boathouse at dusk</figcaption></figure>
<p>On the last morning a heron stood in the shallows for an hour, taking one small fish after another.</p>
<p>Water samples from the inlet show the same clear readings as last year, well within the usual range.</p>
</article>
<div role="dialog" aria-modal="true"><h2>Join the lake club</h2><p>Sign up for the newsletter.</p></div>
</body></html>`

/**
 * An article that holds a modal sign-up `<dialog>`, open, with
 * `aria-modal="true"`, among its paragraphs, as a page may place one where a
 * script shows it.
 */
export const articleHoldingNativeModal = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<article><h1>Field notes from the lake</h1>
<p>The ice went out of the north bay a week early this spring, and the loons came back two days after it.</p>
<p>Along the east shore the beavers have raised their dam again, flooding the old trail by the cedar stand.</p>
<dialog open aria-modal="true"><p>Join the lake club for the newsletter.</p></dialog>
<p>On the last morning a heron stood in the shallows for an hour, taking one small fish after another.</p>
<p>Water samples from the inlet show the same clear readings as last year, well within the usual range.</p>
</article>
</body></html>`

/**
 * The profile behind its sign-up dialog, beside a longer copy of the posts
 * for small screens that the page also marks `aria-hidden="true"` and hides
 * with an inline style, as a layout for another screen width is kept.
 */
export const profileBehindSignUpBesideHiddenLayout = profileBehindSignUp(true).replace(
  "</body>",
  `<div aria-hidden="true" style="display: none">${
    [...profilePosts, ...profilePosts].map((post) => `<p>${post}</p>`).join("")
  }</div></body>`
)

const longPrompt = [
  "We use cookies and similar technologies to keep you signed in, to remember your settings, and to measure use.",
  "Our partners use them to show you offers on other sites, based on the pages you read and the people you follow.",
  "You can accept them all, refuse those that are not needed, or choose them one by one in the settings below.",
  "Whatever you choose, you can change it at any time from the privacy page linked at the foot of every page."
]

/**
 * The profile behind a modal consent prompt, `aria-modal="true"`, longer
 * than the profile itself, instead of the sign-up dialog.
 */
export const profileBehindLongPrompt = profileBehindSignUp(false).replace(
  "</body>",
  `<div role="dialog" aria-modal="true"><h2>Your privacy</h2>
${
    [...longPrompt, ...longPrompt].map((sentence) => `<p>${sentence}</p>`).join("\n")
  }<button>Accept all</button></div></body>`
)

/**
 * The profile behind a modal consent notice, `aria-modal="true"`, several
 * times as long as the profile, which is the whole of the page's content.
 */
export const profileBehindLongNotice = profileBehindSignUp(false).replace(
  "</body>",
  `<div role="dialog" aria-modal="true"><h2>Your privacy</h2>
${Array.from({ length: 8 }, () => longPrompt).flat().map((sentence) => `<p>${sentence}</p>`).join("\n")}
<button>Accept all</button></div></body>`
)

/**
 * An article a reader sees whole, beside a modal sign-up dialog, that keeps
 * an inactive gallery slide marked `aria-hidden="true"` whose caption is
 * longer than the article's own text.
 */
export const articleWithLongSlideBesideSignUp = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<article><h1>Field notes from the lake</h1>
<p>The ice went out of the north bay a week early this spring, and the loons came back two days after it.</p>
<figure><figcaption>Slide one: the north bay in April</figcaption></figure>
<figure aria-hidden="true"><figcaption>${
  longPrompt.join(" ").replaceAll("cookies", "photos")
} Slide two: the boathouse at dusk.</figcaption></figure>
</article>
<div role="dialog" aria-modal="true"><h2>Join the lake club</h2><p>Sign up for the newsletter.</p></div>
</body></html>`

/** The article that holds a modal dialog among its paragraphs, the dialog having the `alertdialog` role. */
export const articleHoldingAlertDialog = articleHoldingNativeModal
  .replace(`<dialog open aria-modal="true">`, `<div role="alertdialog" aria-modal="true">`)
  .replace("</dialog>", "</div>")

const shopShelves = [
  [
    "Kitchen",
    "Cast iron skillet, ten inch",
    "Walnut cutting board",
    "Enamel kettle in sage",
    "Linen tea towels, set of three",
    "Stoneware mixing bowls",
    "Copper measuring cups",
    "Olive wood spoons, pair"
  ],
  [
    "Garden",
    "Galvanized watering can",
    "Cedar raised bed kit",
    "Pruning shears with holster",
    "Seed starting trays, set of six",
    "Canvas kneeling pad",
    "Ash handled hand trowel",
    "Jute twine on a spool"
  ],
  [
    "Workshop",
    "Japanese pull saw",
    "Brass marking gauge",
    "Block plane, low angle",
    "Bench hook in maple",
    "Set of four bench chisels",
    "Card scraper in a case",
    "Waxed canvas tool roll"
  ]
]

/**
 * A shop's front page whose three shelves of products are each marked
 * `aria-hidden="true"` on their own behind a modal sign-up dialog, as a page
 * hides each part of its background apart. Each shelf shows less text than
 * the menu, promotion and footer a reader sees beside them, and all three
 * more.
 */
export const shopBehindSignUpInParts = `<!DOCTYPE html><html><head><title>Long Bench</title></head><body>
<nav><a href="/">Home</a> <a href="/new">New arrivals</a> <a href="/sale">Sale</a> <a href="/help">Help</a></nav>
<div class="promo"><p>Gift cards, in any amount, are sent the same day, by email, with a note of your own.</p>
<p>Free shipping on every order over $25, this week only, from any of our stores.</p></div>
${
  shopShelves.map(([shelf, ...items]) =>
    `<section aria-hidden="true"><h2>${shelf}</h2><ul>${
      items.map((item) => `<li>${item}</li>`).join("")
    }</ul></section>`
  ).join("\n")
}
<footer><a href="/stores">Find a store</a> <a href="/returns">Returns and exchanges</a> Long Bench, makers' tools and goods</footer>
<div role="dialog" aria-modal="true"><h2>Join Long Bench</h2><p>Sign up for early sales.</p><button>Sign up</button></div>
</body></html>`

/**
 * The profile behind its sign-up dialog, with a blurb shown under the menu
 * and a `<noscript>` that asks the reader to turn on JavaScript, longer than
 * the profile once the menu and the blurb are added to it. A browser that
 * ran the page's scripts shows none of the `<noscript>`.
 */
export const profileBehindSignUpWithNoscript = profileBehindSignUp(true).replace(
  `<div aria-hidden="true"><main>`,
  `<div class="blurb"><p>Starboard is where amateur astronomers share what they see: nights out with a telescope, ` +
    `photographs stacked from hundreds of frames, notes on eyepieces and mounts, and the dates of star parties near ` +
    `them. Clubs post their meetings here, libraries list the telescopes they lend, and members trade the parts ` +
    `they no longer need. Follow the people you know to see their nights out, and the clubs near you for their ` +
    `meetings. Every profile shows its owner's posts, newest first, with the replies under each one. Sign up ` +
    `free to post, reply and follow.</p></div>
<noscript><p>${"Turn on JavaScript to use Starboard. ".repeat(5)}</p></noscript>
<div aria-hidden="true"><main>`
)

/** The profile with its background and its sign-up dialog side by side inside the page's `<main>`. */
export const profileBehindSignUpInMain = profileBehindSignUp(true)
  .replace(`<div aria-hidden="true"><main>`, `<main><div aria-hidden="true"><section>`)
  .replace("</main></div>", "</section></div>")
  .replace("</body>", "</main></body>")

/**
 * A page that shows only its menu and a modal `alertdialog`, `aria-modal="true"`, that says the reader's session
 * has ended, with nothing behind it.
 */
export const menuUnderSignInWall = `<!DOCTYPE html><html><head><title>Starboard</title></head><body>
<nav>${profileMenu.map((item) => `<a href="/${item.toLowerCase()}">${item}</a>`).join(" ")}</nav>
<div role="alertdialog" aria-modal="true"><h2>Your session has ended</h2>
<p>Sign in again to keep reading. Your drafts and your saved posts are kept for you until you come back.</p>
<button>Sign in</button></div>
</body></html>`

/** The sign-in wall with a prompt shorter than the page's menu: a heading, a sentence and a button. */
export const menuUnderShortSignInWall = menuUnderSignInWall.replace(
  /<h2>Your session has ended<\/h2>\n<p>[^<]*<\/p>/,
  "<h2>Session expired</h2><p>Sign in again to keep reading.</p>"
)

/** The profile, shown, under the long consent prompt: nothing behind the prompt is marked `aria-hidden="true"`. */
export const profileUnderLongPrompt = profileBehindLongPrompt.replace(`<div aria-hidden="true"><main>`, "<div><main>")

const lakeNotes = [
  "The ice went out of the north bay a week early this spring, and the loons came back two days after it.",
  "Along the east shore the beavers have raised their dam again, flooding the old trail by the cedar stand.",
  "On the last morning a heron stood in the shallows for an hour, taking one small fish after another.",
  "Water samples from the inlet show the same clear readings as last year, well within the usual range."
]

/**
 * A long article, whose last section is a note folded in a closed
 * `<details>`: a paragraph that names a setting in `<tt>` after a space, and
 * a `<div>` whose text holds an image between two spaces.
 */
export const articleWithFoldedNote = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<nav><a href="/">Home</a> <a href="/notes">Notes</a> <a href="/maps">Maps</a></nav>
<article><h1>Field notes from the lake</h1>
${Array.from({ length: 4 }, () => lakeNotes).flat().map((sentence) => `<p>${sentence}</p>`).join("\n")}
<details><summary>About the readings</summary><p>Each reading is logged with the station setting <tt>inlet-depth</tt>, in meters below the surface.</p><div>Select the <img src="/gear.svg" alt="Settings"> icon to open settings.</div></details>
</article>
</body></html>`

/**
 * A long article a reader sees whole, under a modal consent notice,
 * `aria-modal="true"`, longer still, with nothing marked
 * `aria-hidden="true"` behind it.
 */
export const longArticleUnderLongNotice = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<nav><a href="/">Home</a> <a href="/notes">Notes</a> <a href="/maps">Maps</a></nav>
<article><h1>Field notes from the lake</h1>
${Array.from({ length: 7 }, () => lakeNotes).flat().map((sentence) => `<p>${sentence}</p>`).join("\n")}
</article>
<div role="dialog" aria-modal="true"><h2>Your privacy</h2>
${Array.from({ length: 8 }, () => longPrompt).flat().map((sentence) => `<p>${sentence}</p>`).join("\n")}
<button>Accept all</button></div>
</body></html>`

// A sign-up dialog shorter than the profile's menu, as the shortest prompts are.
const shortSignUp = `<div role="dialog" aria-modal="true"><h2>Join Starboard</h2><button>Sign up</button></div>`

/** The profile with its background inside the page's `<main>`, and a short sign-up dialog after `</main>`. */
export const profileInMainBehindSignUpAfterIt = profileBehindSignUp(false)
  .replace(`<div aria-hidden="true"><main>`, `<main><div aria-hidden="true"><section>`)
  .replace("</main></div>", `</section></div></main>${shortSignUp}`)

/**
 * The profile behind a short sign-up dialog, with a promotion shown above it
 * and a footer of many topic links, longer than the profile, shown below it,
 * so that the menu and the promotion are a quarter of what the page shows
 * outside the profile.
 */
export const profileBehindSignUpWithLongFooter = profileBehindSignUp(false)
  .replace(
    `<div aria-hidden="true"><main>`,
    `<div class="promo"><p>Members get early access to the spring star party tickets, this week only, before they go on sale.</p>
<p>Bring a red flashlight and a folding chair; the field opens at dusk and the telescopes are set up by nine.</p>
<p>Parking is by the old boathouse gate, and the shuttle runs from the library every half hour until midnight.</p></div>
<div aria-hidden="true"><main>`
  )
  .replace(
    "</main></div>",
    `</main></div><footer>${
      Array.from({ length: 40 }, (_, index) => `<a href="/topics/${index}">Topic number ${index + 1}</a>`).join(" ")
    }</footer>${shortSignUp}`
  )

/**
 * The store's front page with its product grids and footer marked
 * `aria-hidden="true"` behind a modal sign-up dialog, `aria-modal="true"`,
 * as the profile above is. Readability still takes the promotion, a sliver
 * of what a reader sees.
 */
export const storeFrontBehindSignUp = storeFront
  .replace("<section>", `<div aria-hidden="true"><section>`)
  .replace(
    "</body>",
    `</div><div role="dialog" aria-modal="true"><h2>Join Harbor Goods</h2>
<p>Sign up for early sales.</p><button>Sign up</button></div></body>`
  )

/**
 * A short article holding a small dialog whose text is a third of the
 * article's, its parts in headings and a `<span>` straight inside it.
 */
export const articleHoldingDialog = articleWith(
  "Field notes",
  `<div role="dialog"><h3>Privacy</h3><span>${privacyNotice.slice(0, 2).join(" ")}</span><h4>Settings</h4></div>`
)

const homes = [
  ["12 Alder Lane, Fernvale", "$412,000", 3, 2],
  ["48 Quarry Road, Fernvale", "$750,000", 5, 4],
  ["7 Heron Court, Millbrook", "$289,900", 2, 1],
  ["301 Orchard Street, Millbrook", "$535,000", 4, 3],
  ["19 Ledge Way, Stonebridge", "$618,500", 4, 2],
  ["88 Willow Bend, Stonebridge", "$349,000", 3, 2],
  ["5 Granary Row, Fernvale", "$999,000", 6, 5],
  ["260 Mill Pond Drive, Millbrook", "$472,250", 3, 3]
] as const

const homeCard = ([address, price, beds, baths]: (typeof homes)[number], index: number) =>
  `<li><a href="/home/${index}"><img src="/photos/${index}.jpg" alt="">
<span>${price}</span> <span>${beds} bds</span> <span>${baths} ba</span> <span>${address}</span>
<span>Active, listed by Valley Realty</span></a></li>`

const legalNotices = [
  "Harrow Homes is committed to making its site usable by everyone, including people with disabilities, and we welcome requests for help.",
  "Harrow Homes, Inc. holds real estate brokerage licenses in several states, and its agents are licensed where they practice.",
  "All mortgage products, rates and terms are provided by Harrow Home Loans, LLC, and are subject to approval, credit review and change.",
  "Listings come from multiple listing services, are deemed reliable but not guaranteed, and may be withdrawn, sold or changed at any time.",
  "By searching, you agree to the terms of use and the privacy policy, which say how we collect, use and share what you tell us.",
  "Harrow Homes and the house logo are trademarks of Harrow Homes, Inc., registered or pending, and other marks belong to their owners.",
  "Equal housing opportunity: we abide by the fair housing laws, and every listing is offered without regard to race, religion or origin.",
  "If you use a screen reader, or have trouble reading this site, please call our support line, any day of the week, for help."
]

/**
 * A home page of listings: a menu, a search box and three grids of homes,
 * each a card of short labels inside a link, and, at the end, a footer of
 * legal notices inside `open` and `close`. Its only paragraphs are the
 * footer's, which Readability takes for the main content, though they are
 * more than 1,000 characters and a quarter of what the page shows.
 */
export const homesAboveLegalFooter = (open: string, close: string) =>
  `<!DOCTYPE html><html><head><title>Harrow Homes</title></head><body>
<header><nav><a href="/">Home</a> <a href="/buy">Buy</a> <a href="/rent">Rent</a> <a href="/sell">Sell</a></nav></header>
<div class="layout"><form role="search"><input name="q" placeholder="Address, city or zip"></form>
<section><h2>Trending homes in Fernvale</h2><ul>${homes.map(homeCard).join("\n")}</ul></section>
<section><h2>New listings near you</h2><ul>${
    homes.toReversed().map((home, index) => homeCard(home, index + 10)).join("\n")
  }</ul></section>
<section><h2>Open houses this weekend</h2><ul>${
    homes.map((home, index) => homeCard(home, index + 20)).join("\n")
  }</ul></section></div>
${open}${legalNotices.map((notice) => `<p>${notice}</p>`).join("\n")}${close}
</body></html>`

/**
 * A store's front page whose `<main>` holds two product grids under a
 * heading, and a cookie notice outside it, with no dialog's role, that an
 * inline style fixes over the page: the notice's paragraphs, which
 * Readability takes for the main content, are less than 1,000 characters but
 * more than a quarter of what the page shows. With `hiddenGrids`, the page
 * marks the grids `aria-hidden="true"`, which leaves them out of what it
 * shows, so the notice is more than half of it.
 */
export const tilesUnderNotice = (hiddenGrids: boolean) => {
  const grid = (names: ReadonlyArray<string>, from: number) =>
    `<ul${hiddenGrids ? ` aria-hidden="true"` : ""}>${
      names.map((name, index) => productTile(name, index + from)).join("\n")
    }</ul>`
  return `<!DOCTYPE html><html><head><title>Harbor Goods</title></head><body>
<div class="app">
<header><nav><a href="/">Home</a> <a href="/new">New arrivals</a></nav></header>
<main><h2>Picked for you</h2>${grid(products, 0)}
${grid(products.toReversed(), 20)}</main></div>
<div class="consent" style="display: block; position: fixed; bottom: 0; z-index: 1000">
${privacyNotice.map((sentence) => `<p>${sentence}</p>`).join("\n")}<button>Accept all</button></div>
</body></html>`
}

const archive = `<nav>${
  Array.from({ length: 40 }, (_, index) => `<a href="/archive/${index}">Archive entry number ${index + 1}</a>`).join(
    " "
  )
}</nav>`

/**
 * A guide inside `open` and `close`, beside an archive of links with more
 * text than the guide, as a documentation site's navigation tree is.
 */
export const guideBesideLongerArchive = (open: string, close: string) =>
  `<!DOCTYPE html><html><head><title>Tide guide</title></head><body>
${archive}
${open}<h1>Reading a tide table</h1>
${paragraph("Each row of a tide table gives one high or low water.")}
${paragraph("The heights are measured from chart datum.")}
${paragraph("Times are local, and summer time is not always applied.")}${close}
</body></html>`

/**
 * A short article whose own footer, with the `contentinfo` role, is an
 * author's note longer than the article, beside an archive of links.
 */
export const articleWithLongOwnFooter = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
${archive}
<article><h1>Low water</h1>
${paragraph("The tide went out further than anyone remembered.")}
<footer role="contentinfo">
${paragraph("The author has walked this coast for thirty years, and writes about it every week.")}
${paragraph("Letters to the author are answered in the column, though not all of them.")}
</footer></article>
</body></html>`

/**
 * A post's paragraphs in a wrapper whose class names the footer it keeps in
 * view, beside a short menu, and an archive of links in `<noscript>`, longer
 * than the post, that a browser running the page's scripts does not show.
 */
export const postBesideHiddenArchive = `<!DOCTYPE html><html><head><title>Field notes</title></head><body>
<nav><a href="/">Home</a> <a href="/about">About</a></nav>
<div class="post-body has-sticky-footer">
${paragraph("The tide came in slowly over the flats.")}
${paragraph("By evening the water had reached the dunes.")}
${paragraph("At night it turned again, and the flats came back.")}
</div>
<noscript>${archive}${archive}</noscript>
</body></html>`

/**
 * A guide written as text straight inside an element with the `main` role,
 * with no paragraph of its own, beside a sidebar of archive links.
 */
export const bareGuideInMainRole = `<!DOCTYPE html><html><head><title>Tide guide</title></head><body>
<div role="main">Each row of a tide table gives one high or low water, and the heights are measured from chart datum, which is the lowest tide expected in a normal year, so a negative height means the water falls below it. Times are local, and summer time is not always applied, so check the table's note before you plan a crossing of the flats at low water.</div>
<aside class="sidebar">${archive}</aside>
</body></html>`

/**
 * A guide whose only heading, an `<h1>`, is in the page's masthead, inside a
 * wrapper whose class names the footer it keeps in view, with the guide's
 * paragraphs, beside an archive of links with more text than the guide.
 */
export const guideUnderMastheadInStickyFooterWrapper =
  `<!DOCTYPE html><html><head><title>Tide guide</title></head><body>
${archive}
<div class="main-content has-sticky-footer"><header><h1>Reading a tide table</h1></header>
${paragraph("Each row of a tide table gives one high or low water.")}
${paragraph("The heights are measured from chart datum.")}
${paragraph("Times are local, and summer time is not always applied.")}</div>
</body></html>`

/**
 * A guide whose only heading, an `<h1>`, is in the page's masthead, outside
 * the wrapper whose class names the footer it keeps in view and which holds
 * the guide's paragraphs alone, beside an archive of links with more text
 * than the guide.
 */
export const guideBelowMastheadInStickyFooterWrapper =
  `<!DOCTYPE html><html><head><title>Tide guide</title></head><body>
${archive}
<header><h1>Reading a tide table</h1></header>
<div class="main-content has-sticky-footer">
${paragraph("Each row of a tide table gives one high or low water.")}
${paragraph("The heights are measured from chart datum.")}
${paragraph("Times are local, and summer time is not always applied.")}</div>
</body></html>`

/**
 * An article beside a link to the archive, and a `<main>` inside a
 * `<noscript>`, for browsers that run no script, which one that ran the page's
 * scripts does not show.
 */
export const articleBesideMainInNoscript = articleWith("Field notes", "").replace(
  "</body>",
  `<a href="/archive">The archive</a>
<noscript><main><p>Continue to the basic site if JavaScript is turned off.</p></main></noscript></body>`
)

const cookieDetails = [
  "Strictly necessary cookies keep you signed in, remember what is in your bag, and keep the checkout safe, so they cannot be turned off.",
  "Preference cookies remember your language, your currency and the size you last chose, so that the site opens as you left it.",
  "Some partners process your data on the basis of legitimate interest, which you can object to in the settings, at any time."
]

/**
 * A store's front page whose `<main>` holds a grid of twelve products, each
 * a link around a photo and its name, and a cookie notice beside it, with no
 * dialog's role, that an inline style fixes over the page: the notice's text
 * is written straight in its `<div>`, with no paragraph of its own, which
 * Readability puts in a new paragraph in place of the `<div>`, and takes for
 * the main content.
 */
export const productsUnderBareNotice = `<!DOCTYPE html><html><head><title>Harbor Goods</title></head><body>
<header><nav><a href="/">Home</a> <a href="/new">New arrivals</a></nav></header>
<main><h2>Picked for you</h2><div class="grid">${
  products.map((name, index) =>
    `<a class="card" href="/product/${index}"><img src="/images/${index}.jpg" alt="">${name}</a>`
  )
    .join("\n")
}</div></main>
<div class="consent" style="position: fixed; bottom: 0; z-index: 1000">
${[...privacyNotice, ...cookieDetails].join(" ")} <button>Accept all</button></div>
</body></html>`

/** A control of a carousel, a button whose only label is its icon's title. */
const carouselControl = (label: string) =>
  `<div><button><span><svg aria-label="${label}" role="img"><title>${label}</title></svg></span></button></div>`

/** The names of the deals a store's front page shows, each only as its image's `alt` text. */
export const storeDeals = [
  "Linen duvet cover and sham set in oat",
  "Glass air fryer with a six quart basket",
  "Slat wall panels in natural oak, eight pack",
  "Tumbler and rocks glass set of twenty-four"
] as const

/**
 * A store's front page, as `content` below its header: inside the page's
 * wrapper, a block whose id names a header, which Readability's first pass
 * drops as unlikely to be content, around the `<header>`, which holds a
 * `<nav>` whose one menu button opens a menu, and a sale link.
 */
const underStoreHeader = (content: string) =>
  `<!DOCTYPE html><html><head><title>Fernhouse - Furniture and Decor</title></head><body>` +
  `<div class="theme"><div class="theme inner"><div id="header-experience"><header id="store-nav"><div><nav>` +
  `<div><div><ul aria-label="Departments"><li><div><button aria-expanded="false">` +
  `<span>Open Holiday Menu Dropdown</span></button></div></li></ul></div></div></nav><div><div><div><div>` +
  `<a href="/gift-cards"><span><span>LAST-MINUTE GIFTING: FERNHOUSE GIFT CARDS</span></span></a>` +
  `</div></div></div></div></div></header></div><div><div><div>${content}</div></div></div></div></div></body></html>`

/**
 * A store's front page that has drawn little more than its top: below its
 * header (`underStoreHeader`), a carousel whose shown slide is an image link
 * with its controls, and four deal tiles whose names are only in their
 * images' `alt` text (`storeDeals`). No block below the header holds a
 * paragraph, so Readability's last try, which no longer drops the block
 * named for the header, keeps the header's sale link and the images, and
 * every character the pick shows is the header's.
 */
export const storeFrontUnderItsHeader = underStoreHeader(
  `<section aria-label="Image Carousel" aria-roledescription="carousel">${carouselControl("Previous Slide")}${
    carouselControl("Next Slide")
  }<div><ul><li role="group" aria-roledescription="slide" aria-hidden="false"><div><a href="/deals">` +
    `<img src="/hero.jpg" alt="Holiday deal week, up to 70% off"></a>${carouselControl("Pause")}</div></li>` +
    `<li role="group" aria-roledescription="slide" aria-hidden="true"><a href="/trees">Shop the tree market</a></li>` +
    `</ul></div></section><div>${
      storeDeals.map((name, index) => `<div><a href="/p/${index}"><img src="/p/${index}.jpg" alt="${name}"></a></div>`)
        .join("")
    }</div>`
)

/**
 * The same store's page with a short note below its header
 * (`underStoreHeader`): Readability's pick keeps the header's sale link
 * beside the note, which shows more text than the link.
 */
export const shortNoteUnderStoreHeader = underStoreHeader(
  `<div><h2>Holiday hours</h2><p>Our showrooms open at nine and close at six through the holidays.</p></div>`
)

/**
 * A guide inside `open` and `close`, a layout that also holds the site's
 * menu, as a page can wrap its whole layout in a `<nav>` or a `<header>`;
 * its main heading inside `main` and `mainEnd`.
 */
export const guideInsideLayout = (open: string, close: string, main: string, mainEnd: string) =>
  `<!DOCTYPE html><html><head><title>Linen care</title></head><body>
${open}<div><a href="/">Home</a> <a href="/shop">Shop</a> <a href="/care">Care</a></div>
${main}<h1>Caring for linen</h1><p>Wash linen cool and dry it flat, and it softens with every wash.</p>
<p>Iron it damp, on the reverse, or hang it to let the creases fall out on their own.</p>${mainEnd}${close}
</body></html>`

/**
 * The profile with no dialog (`profileBehindSignUp`), whose menu also holds
 * a button, whose label Readability leaves out of every pick.
 */
export const profileWithMenuButton = profileBehindSignUp(false).replace(
  "</nav>",
  " <button>Open departments</button></nav>"
)

/**
 * The profile with no dialog (`profileBehindSignUp`), its name shown in an
 * `<h2>` under the menu, which Readability takes out of its pick for
 * repeating the title, and Markdown and text put back above it.
 */
export const profileUnderItsName = profileBehindSignUp(false).replace("</nav>", "</nav>\n<h2>Mara Quill</h2>")

/**
 * A store's returns policy in `open` and `close`, a footer that shows most
 * of the page's text, beside a short link to the store's holiday hours.
 */
export const returnsPolicyInFooter = (open: string, close: string) =>
  `<!DOCTYPE html><html><head><title>Returns</title></head><body>
<div><a href="/hours">Holiday hours</a></div>
${open}<p>Returns are free within 30 days of delivery. Pack the item in its box, print the label from your order ` +
  `page, and drop it at any post office. Refunds reach your card within five working days of our receiving it.</p>` +
  `${close}
</body></html>`

/**
 * A short notice in the page's `<header>` that asks its visitor to click
 * the button below it to continue, with a countdown beside the button,
 * which Readability leaves out of its pick of the notice.
 */
export const continueNoticeInHeader = `<!DOCTYPE html><html><head><title>Harbor Goods</title></head><body>
<header><h4>Please click the button below to continue.</h4></header>
<div class="countdown"><span>11</span>:<span>49</span>:<span>39</span></div>
<form action="/continue" method="post"><button>Continue</button></form>
</body></html>`

// A shop's frame around every page: its skip link, its search box with a long list of departments, its account
// links, its menu of categories, and a footer of many links.
const shopHeader = `<header id="masthead">
<a href="#content">Skip to main content</a>
<a href="/" id="logo">Harbor Goods</a> <a href="/location">Delivering to Springfield 12345. Update location</a>
<form id="search" action="/search"><select name="department">${
  Array.from({ length: 40 }, (_, index) => `<option value="d${index}">Department number ${index}</option>`).join("")
}</select><input name="q"><button>Go</button></form>
<a href="/account">Hello, sign in. Account and lists</a> <a href="/orders">Returns and orders</a> <a href="/cart">Cart</a>
<div id="categories"><ul>${
  Array.from({ length: 25 }, (_, index) => `<li><a href="/category/${index}">Category ${index}</a></li>`).join("")
}</ul></div>
</header>`
const shopFooter = `<div id="footer" role="contentinfo"><a href="#masthead">Back to top</a><ul>${
  Array.from({ length: 40 }, (_, index) => `<li><a href="/help/${index}">Help topic number ${index}</a></li>`).join("")
}</ul><p>Harbor Goods, since 1996.</p></div>`

/**
 * A shop's page whose content is `content`, among the shop's full menus,
 * search box and footer.
 */
const shopPage = (title: string, content: string) =>
  `<!DOCTYPE html><html><head><title>${title}</title></head><body>${shopHeader}<div id="content">${content}` +
  `<div class="legal"><a href="/conditions">Conditions of use</a> <a href="/privacy">Privacy</a></div></div>` +
  `${shopFooter}</body></html>`

/**
 * A shop's page that shows only `notice`, a line that may ask its visitor to
 * click a button to go on, the button, labeled `button`, and a countdown above
 * them, among the shop's full menus, search box and footer.
 */
export const continueNotice = (notice: string, button: string) =>
  shopPage(
    "Harbor Goods",
    `<div class="countdown"><span>11</span>:<span>49</span>:<span>39</span></div>` +
      `<div class="notice"><h4>${notice}</h4><form action="/continue" method="post">` +
      `<button>${button}</button></form></div>`
  )

/**
 * A store's help page, short, whose answer in a `<details>`, closed unless
 * `open`, asks its visitor to click the button below to continue, with a
 * button to contact the store under it. `answer` is the markup of the
 * answer, a paragraph by default, and `title` the page's title.
 */
export const helpPageWithDetails = (
  open: boolean,
  answer = "<p>Click the button below to continue.</p>",
  title = "Store help"
) =>
  `<!DOCTYPE html><html><head><title>${title}</title></head><body><main><h1>Order help</h1>` +
  `<details${open ? " open" : ""}><summary>Paying by card</summary>${answer}` +
  `</details><button>Contact us</button></main></body></html>`

/** A shop's short product page, whose description ends in a link to read on. */
export const shortProductPage = shopPage(
  "Linen tote - Harbor Goods",
  `<div class="product"><h1>Linen tote</h1><p>A tote of washed linen, with two handles and a pocket inside.</p>` +
    `<p><a href="/product/7/story">Continue reading</a></p></div>`
)

/**
 * A step of a shop's checkout, whose content, an order's summary, runs past
 * a few hundred characters, and asks its visitor to click a button to go on.
 */
export const checkoutStep = shopPage(
  "Checkout - Harbor Goods",
  `<div class="checkout"><h1>Review your order</h1><p>Linen tote, washed linen, one, sent to 12 Harbor Road, ` +
    `Springfield 12345, by standard post, arriving between Monday and Wednesday next week. The order is paid by ` +
    `the card ending in 4242, and its receipt goes to the address on your account once it ships.</p><p>Gift ` +
    `wrapping is free this month, and a note of up to 200 characters can go with it, written by hand at our ` +
    `workshop.</p><p>Click the button below to continue.</p><button>Continue</button></div>`
)

/**
 * A shop's article, long, with a basket drawer in its header that says
 * "Continue shopping" to a visitor whose basket is empty.
 */
export const articleWithBasketDrawer = shopPage(
  "Caring for linen - Harbor Goods",
  `<div class="drawer"><p>Your basket is empty.</p><a href="/">Continue shopping</a></div><article>` +
    `<h1>Caring for linen</h1>${
      "<p>Linen softens with every wash. Wash it cool, dry it on the line, and iron it while it is still damp.</p>"
        .repeat(12)
    }</article>`
)

/** The titles of the items each listing below lists, the long one first. */
export const listedTitles = [
  "A month of tide readings from the north jetty",
  "Which gauge for a small harbor?",
  "Moorings lost in the November storm",
  "Kelp counts are up this year",
  "Ferry timetable changes in spring",
  "Selling a used sounding line"
]

/**
 * The shape of a listing, as sites build theirs: the element that holds the
 * items and the element of each item, with its class.
 */
export interface ListingShape {
  readonly name: string
  readonly open: string
  readonly close: string
  readonly item: string
  readonly itemClass: string
  /** What goes between two items, as the rule a feed draws between its posts. */
  readonly between: string
}

export const listingShapes: ReadonlyArray<ListingShape> = [
  // A feed of posts, each an article, with a rule between them.
  { name: "feed", open: `<div class="feed">`, close: "</div>", item: "article", itemClass: "post", between: "<hr>" },
  // A forum board's threads, as rows of a table.
  {
    name: "board",
    open: `<table class="topics"><tbody>`,
    close: "</tbody></table>",
    item: "tr",
    itemClass: "topic",
    between: ""
  },
  // A site's search results, as an ordered list.
  { name: "search", open: `<ol class="results">`, close: "</ol>", item: "li", itemClass: "result", between: "" },
  // A store's grid of products.
  { name: "grid", open: `<ul class="grid">`, close: "</ul>", item: "li", itemClass: "card", between: "" }
]

/**
 * The text a listed item shows below its title: four paragraphs for the
 * first, or three when it is `shortened`, and one for the others.
 */
const listedText = (title: string, index: number, shortened: boolean, authorHeadings = false, even = false) => {
  if (even) {
    return paragraph(`A note on ${title.toLowerCase()}, read at the harbor office.`) +
      paragraph("Every reading here was taken by hand, at the same hour, from the same gauge.")
  }
  if (index > 0) return paragraph(`A short note on ${title.toLowerCase()}.`)
  const paragraphs = [
    paragraph("I logged the north jetty's gauge every hour for a month, by hand, in all weather."),
    paragraph("The readings differ from the published tables by up to ten centimeters, mostly at neap tides."),
    paragraph("Wind from the west, held for two days or more, raised every reading I took."),
    paragraph("I would welcome other readings, from any harbor along this coast, to compare with mine.")
  ].slice(0, shortened ? 3 : 4)
  return authorHeadings
    ? `<h1>Original</h1>${paragraphs.slice(0, 2).join("")}<h1>News</h1>${paragraphs.slice(2).join("")}`
    : paragraphs.join("")
}

/** The desks `catalogUnderNotes` lists, each named only by its picture link's `aria-label`. */
export const catalogDesks = [
  "Alder Writing Desk",
  "Birch Standing Desk",
  "Cedar Corner Desk",
  "Maple Drafting Desk",
  "Walnut Roll Desk",
  "Elm Folding Desk"
]

/** A note of the fourteen under `catalogUnderNotes`'s heading, at `index`. */
export const catalogNote = (index: number) =>
  `Showroom ${index + 1} on Pier Street holds every desk, with a two-year warranty and free assembly.`

/**
 * A store's catalog of desks, as `catalogDesks` names them: a header with
 * the page's heading and fourteen notes (`catalogNote`) in short list items
 * Readability scores none of, beside a grid of six cards it takes for the
 * main content, each its picture's link, named by its `aria-label`, the
 * only place its name appears, `sentences` sentences on its wood and, where
 * `priced`, its price. With four and prices, the grid shows under half of
 * what the region around the heading shows, with each name or without; with
 * five and none, a little under a thousand characters without the names,
 * and more with them.
 */
export const catalogUnderNotes = (sentences: number, priced: boolean) =>
  `<!DOCTYPE html><html><head><title>Desks | Harbor Furniture</title></head><body>
<div id="shop">
<div class="catalog-top"><header><h1>Desks</h1>${
    listOf(Array.from({ length: 14 }, (_, index) => catalogNote(index)))
  }</header></div>
<div class="catalog-wrapper"><div class="catalog"><ul class="grid">
${
    catalogDesks.map((desk, index) => {
      const wood = desk.split(" ")[0]?.toLowerCase() ?? ""
      return `<li class="card"><a href="/items/${index}" aria-label="${desk}"><img src="/images/${index}.jpg" alt=""></a>` +
        `<p>${Array.from({ length: sentences }, () => `Solid ${wood} wood, oiled by hand.`).join(" ")}</p>` +
        (priced ? `<span class="price">$${200 + index * 10}</span>` : "") + "</li>"
    }).join("\n")
  }
</ul></div></div>
</div></body></html>`

/** The lamps `lampsAboveGuide` lists, each card's title a link with the name. */
export const guideLamps = [
  "Harbor Desk Lamp",
  "Quay Floor Lamp",
  "Lantern Pendant",
  "Mooring Wall Light",
  "Beacon Table Lamp",
  "Tidewater Reading Lamp",
  "Driftwood Lamp",
  "Keel Arc Lamp",
  "Anchor Clip Lamp",
  "Breakwater Torchiere",
  "Gull Task Lamp",
  "Pier Swing Arm Lamp",
  "Buoy Globe Lamp",
  "Compass Bedside Lamp",
  "Rigging Tripod Lamp",
  "Signal Night Light"
]

/** A paragraph of the buying guide `lampsAboveGuide` keeps in its `<main>`, at `index`. */
export const lampGuideParagraph = (index: number) =>
  `Choosing a lamp, part ${index + 1}: measure the table, the reach you need and the light the room gets by day, ` +
  `then pick a shade that throws the light down, a bulb warm enough for the evening, and a base heavy enough to ` +
  `stand steady, so that the lamp suits the room for years.`

/** A comparison of two of `guideLamps`, as the nine `lampsAboveGuide` can keep inside its `<main>`, at `index`. */
export const lampComparison = (index: number) => `${guideLamps[index] ?? ""} or ${guideLamps[index + 1] ?? ""}`

/** A paragraph of the long description `lampsAboveGuide` can give its first card, at `index`. */
export const lampCardParagraph = (index: number) =>
  `Note ${index + 1}, harbor desk lamp: linen shade, brass stem, felt base, oak knob, dimmer, cord, clamp, bulb, ` +
  `and a case.`

/** How `lampsAboveGuide` is drawn beside its cards, each a shape a rule around the page's heading must read right. */
export interface LampsPageOptions {
  /** The first card holds eight paragraphs of description (`lampCardParagraph`), and the guide two, as Readability then picks the card. */
  readonly longFirstCard?: boolean
  /** The `<main>` holds this many comparisons (`lampComparison`) in a panel below its guide, each a card with its link and two lines. */
  readonly comparisonsInMain?: number
  /** The `<main>` holds an open dialog of filter help, four blocks, after its guide. */
  readonly dialogInMain?: boolean
  /** The page's heading also carries the class `wide-only`, which a stylesheet hides. */
  readonly headingHidden?: boolean
  /** A second `<main>`, of the class `narrow` a stylesheet hides, stands after the cards. */
  readonly narrowMainAfter?: boolean
  /** The page's title, in place of `Lamps | Harbor Furniture`. */
  readonly title?: string
  /** A heading the `<main>` holds above its guide. */
  readonly mainHeading?: string
  /** The page's heading stands in an element with the `contentinfo` role. */
  readonly headingInContentInfo?: boolean
  /** The page has no `<title>`, and an icon in its header is a drawing titled `Lamps`. */
  readonly iconTitleOnly?: boolean
  /** The page's heading, in place of `Lamps`. */
  readonly heading?: string
  /** The page's heading, of the class `branded`, writes its name as its own text beside the store's name in a `<span>`. */
  readonly headingWithStore?: boolean
  /** The page's heading stands in the department menu, a `<nav>`. */
  readonly headingInNav?: boolean
  /** A heading above the cards, as `Recommended products`. */
  readonly cardsHeading?: string
  /** An open dialog of filter help, holding an element with the `main` role, stands after the cards. */
  readonly dialogMainAfter?: boolean
  /** The cards stand in two panels of eight, side by side before the guide, the panel of cards and one more after it. */
  readonly splitCards?: boolean
  /** A bar of filter links, a `<nav>` of `Desk lamps` and `Floor lamps`, stands between `cardsHeading` and the cards. */
  readonly cardFilters?: boolean
  /** The card list stands in two more wrappers, a carousel's and its viewport's. */
  readonly carousel?: boolean
  /** The panel of cards carries the class `results`, which a stylesheet hides. */
  readonly resultsHidden?: boolean
  /** A heading over the second panel of `splitCards`, as `Recommended products`. */
  readonly secondPanelHeading?: string
  /** The first eight cards, the guide and the last eight stand side by side in the panel, with no wrapper of their own. */
  readonly cardsAroundGuide?: boolean
  /** A menu of this many links, of the class `desktop-menu` a stylesheet hides, stands in the page's header. */
  readonly hiddenMenuLinks?: number
}

/**
 * The card of `lamp`, the `index`th of `guideLamps`: a heading with its
 * name's link, `description` below it, a rating, six short features and a
 * price, none of them a paragraph Readability scores.
 */
const lampCardOf = (lamp: string, index: number, description = "") =>
  `<li class="lamp-card"><h3><a href="/lamps/${index + 1}">${lamp}</a></h3>${description}` +
  `<div class="rating">Rated 4.${index % 10} by ${100 + index * 7} buyers</div>` +
  `<ul class="features"><li>Linen shade</li><li>Brass stem</li><li>Two-meter cord</li><li>Warm bulb</li>` +
  `<li>Dimmer switch</li><li>Felt base</li></ul><span class="price">$${40 + index * 5}</span></li>`

/** A list of the cards `lampsAboveGuide` draws, in a stack of its own. */
const lampListOf = (cards: ReadonlyArray<string>) => `<div class="stack"><ul class="lamps">${cards.join("")}</ul></div>`

/**
 * A store's page of lamps, whose `<main>` holds only its buying guide, four
 * paragraphs Readability takes for the main content (`lampGuideParagraph`),
 * while the cards of the lamps (`guideLamps`), each a heading with its
 * name's link, a rating, six short features and a price, none of them a
 * paragraph Readability scores, stand above it in the same panel, outside
 * the `<main>`, showing more than the guide. By `heading`: with `outside`,
 * the page's heading, which names it by its title, stands above the panel,
 * outside the `<main>`, as a reader sees it over the cards; with `inMain`,
 * inside the `<main>`, above the guide; with `other`, outside it but naming
 * something else than the page; with `cardsAfter`, outside it as with
 * `outside`, the cards in a column after the `<main>`, as a rail beside it.
 * `options` draws it otherwise (`LampsPageOptions`).
 */
export const lampsAboveGuide = (
  heading: "outside" | "inMain" | "other" | "cardsAfter",
  options: LampsPageOptions = {}
) => {
  const named = heading === "other" ? "Free delivery on orders over $50" : options.heading ?? "Lamps"
  const headingElement = options.headingWithStore === true
    ? `<h1 class="branded">${named} <span class="store">Harbor Furniture</span></h1>`
    : `<h1${options.headingHidden === true ? ` class="wide-only"` : ""}>${named}</h1>`
  const pageHeading = options.headingInContentInfo === true
    ? `<div role="contentinfo">${headingElement}</div>`
    : options.headingInNav === true
    ? `<nav class="departments">${headingElement}<a href="/lamps">Lamps</a> <a href="/chairs">Chairs</a></nav>`
    : headingElement
  const cards = guideLamps.map((lamp, index) =>
    lampCardOf(
      lamp,
      index,
      index === 0 && options.longFirstCard === true
        ? Array.from({ length: 8 }, (_, at) => `<p>${lampCardParagraph(at)}</p>`).join("")
        : ""
    )
  )
  const guideParagraphs = Array.from(
    { length: options.longFirstCard === true ? 2 : 4 },
    (_, index) => `<p>${lampGuideParagraph(index)}</p>`
  ).join("")
  const comparisons = options.comparisonsInMain !== undefined
    ? `<div class="compare-panel"><div class="compare-stack"><ul class="comparisons">${
      Array.from({ length: options.comparisonsInMain }, (_, index) =>
        `<li class="comparison"><h3><a href="/compare/${index + 1}">${lampComparison(index)}</a></h3>` +
        `<div class="verdict">Side by side on light, reach, shade, bulb and price, both measured</div>` +
        `<div class="saving">Save $${5 + index} on the pair this week</div></li>`).join("")
    }</ul></div></div>`
    : ""
  const dialog = options.dialogInMain === true
    ? `<dialog open class="filter-help"><div>Filter by room</div><div>Filter by shade</div>` +
      `<div>Filter by bulb</div><div>Filter by price</div></dialog>`
    : ""
  const [first, second] = options.splitCards === true ? [cards.slice(0, 8), cards.slice(8)] : [cards, []]
  const filters = options.cardFilters === true
    ? `<nav class="filters"><a href="/lamps/desk">Desk lamps</a> <a href="/lamps/floor">Floor lamps</a></nav>`
    : ""
  const results = `<div class="results">${
    options.cardsHeading === undefined ? "" : `<h2>${options.cardsHeading}</h2>`
  }${filters}${
    options.carousel === true
      ? `<div class="carousel"><div class="viewport">${lampListOf(first)}</div></div>`
      : lampListOf(first)
  }</div>${
    second.length === 0
      ? ""
      : `<div class="results second">${
        options.secondPanelHeading === undefined ? "" : `<h2>${options.secondPanelHeading}</h2>`
      }${lampListOf(second)}</div>`
  }`
  const dialogMain = options.dialogMainAfter === true
    ? `<dialog open><div role="main"><p>Filter by room, shade, bulb and price.</p></div></dialog>`
    : ""
  const narrowMain = options.narrowMainAfter === true
    ? `<main class="narrow"><p>${lampGuideParagraph(0)}</p></main>`
    : ""
  const title = options.iconTitleOnly === true ? "" : `<title>${options.title ?? "Lamps | Harbor Furniture"}</title>`
  const hidden = [
    ...(options.headingHidden === true || options.narrowMainAfter === true ? [".wide-only", ".narrow"] : []),
    ...(options.resultsHidden === true ? [".results"] : []),
    ...(options.hiddenMenuLinks === undefined ? [] : [".desktop-menu"])
  ]
  const style = hidden.length === 0 ? "" : `<style>${hidden.join(", ")} { display: none }</style>`
  const menu = options.hiddenMenuLinks === undefined
    ? ""
    : `<nav class="desktop-menu">${
      Array.from(
        { length: options.hiddenMenuLinks },
        (_, index) => `<a href="/lamps/style-${index}">Style ${index}</a>`
      )
        .join("")
    }</nav>`
  const icon = options.iconTitleOnly === true
    ? `<svg viewBox="0 0 10 10"><title>Lamps</title><circle cx="5" cy="5" r="4"/></svg>`
    : ""
  return `<!DOCTYPE html><html><head>${title}${style}</head><body>
<header>${icon}<nav><a href="/">Home</a> <a href="/lamps">Lamps</a> <a href="/chairs">Chairs</a></nav>${menu}</header>
<div class="page">${heading === "inMain" ? "" : pageHeading}
<div class="panel">${
    options.cardsAroundGuide === true ? cards.slice(0, 8).join("") : heading === "cardsAfter" ? "" : results
  }
<div class="guide"><main>${heading === "inMain" ? pageHeading : ""}${
    options.mainHeading === undefined ? "" : `<h1>${options.mainHeading}</h1>`
  }<h2>How to choose a lamp</h2>` +
    `<div class="guide-body">${guideParagraphs}</div>${comparisons}${dialog}</main></div>${
      options.cardsAroundGuide === true ? cards.slice(8).join("") : heading === "cardsAfter" ? results : ""
    }${narrowMain}${dialogMain}</div>
</div>
<footer>Copyright Harbor Furniture.</footer>
</body></html>`
}

/** How `lampsAfterGuide` draws its cards after the `<main>`, each a shape the rule after a main region must read right. */
export interface LampsAfterGuideOptions {
  /** What stands beside the cards in their panel: a count of results above them, page links below them, or neither. */
  readonly beside?: "count" | "pageLinks" | "none"
  /** The panel carries the class `site-footer`, a footer named by its class, and holds the first six cards only. */
  readonly inNamedFooter?: boolean
  /** A heading above the cards, as `Recommended products`. */
  readonly cardsHeading?: string
  /** The panel carries the class `results`, which a stylesheet hides. */
  readonly resultsHidden?: boolean
  /** The panel stands in an open dialog. */
  readonly inDialog?: boolean
  /** The `<main>` holds the first fifteen cards after its guide, and only the last, alone in a panel, stands after it. */
  readonly lastCardAfter?: boolean
  /** A panel of four more lamps of the cards' design, under `Recommended products`, follows the cards' panel. */
  readonly recommendedAfter?: boolean
  /** The page's `<footer>` says `12 products on clearance`. */
  readonly countInFooter?: boolean
  /** Page links stand before the `<main>`, beside it. */
  readonly pageLinksBeforeMain?: boolean
  /** A bar of sort links, a `<nav>`, stands between `cardsHeading` and the count; with `sortHeading`, under `Sort by`. */
  readonly sortLinks?: boolean
  readonly sortHeading?: boolean
  /** The last four cards follow the first twelve in their list after an entry that holds `Also in stock`. */
  readonly groupHeading?: boolean
  /** A side panel, `Recommended reading` over a guide's link, stands between the `<main>` and the cards. */
  readonly asideBefore?: boolean
  /** Beside the cards, a `<footer>` in a wrapper of its own says `12 products on clearance`. */
  readonly countInWrappedFooter?: boolean
  /** Beside the cards, a panel whose class names a footer says `12 products on clearance` and the copyright. */
  readonly countInFooterPanel?: boolean
  /**
   * Between `cardsHeading` and the count, `Sort by` heads a sort form with a
   * select of the order, or a toolbar of two sort buttons.
   */
  readonly sortControls?: "form" | "buttons"
  /** `cardsHeading` stands beside a `See all` button, in a wrapper of their own. */
  readonly headingBesideButton?: boolean
  /**
   * Beside the cards, a navigation menu of other departments says
   * `12 products in chairs`, or a cart's navigation `12 products in your cart`.
   */
  readonly countInNavigation?: "departments" | "cart"
  /**
   * The cards' count stands among their own sort links: inside the sort
   * `<nav>` (`sortNav`), or beside it in one toolbar as `Showing 16 results`
   * (`toolbar`).
   */
  readonly countAmongSortLinks?: "sortNav" | "toolbar"
  /** After the `<main>`, a site banner (`role="banner"`) holds a cart button that says `12 products in your cart`. */
  readonly cartBannerAfterMain?: boolean
  /** Beside the cards, a section of one short review with its own page links (`?review_page=2`). */
  readonly reviewPagesBeside?: boolean
  /** A second main region, `role="main"`, which a stylesheet hides, follows the cards' panel. */
  readonly hiddenMainAfter?: boolean
  /** The cards' list stands in a `<section>` of its own, the count above it outside it. */
  readonly listInSection?: boolean
  /** The `<main>` holds, after its guide, six guides' cards under their own count, `6 items`. */
  readonly guideCardsInMain?: boolean
  /** Four lamps of the cards' design follow them in their own list, after an entry that holds `Recommended products`. */
  readonly recommendedInList?: boolean
  /** The count above the cards says `Showing 1-16 of 48`. */
  readonly rangeCount?: boolean
  /** The `<main>`'s guide is one paragraph long. */
  readonly shortGuide?: boolean
  /** With `inNamedFooter`, the panel holds all 16 cards (`allCards`), or each card in an `<article>` (`articles`). */
  readonly namedFooterCards?: "allCards" | "articles"
  /** With `inNamedFooter`, the panel ends with the copyright line. */
  readonly namedFooterCopyright?: boolean
  /** The side panel of `asideBefore` is a `<div class="sidebar">`, not an `<aside>`. */
  readonly asideAsDiv?: boolean
}

/** The four lamps `lampsAfterGuide` recommends after its cards (`LampsAfterGuideOptions.recommendedAfter`). */
export const recommendedLamps = ["Ferry Desk Lamp", "Jetty Floor Lamp", "Slipway Pendant", "Capstan Wall Light"]

/**
 * A store's page of lamps whose `<main>` holds the page's heading, which
 * names it by its title, and its buying guide, four paragraphs Readability
 * takes for the main content (`lampGuideParagraph`), while the cards of the
 * lamps (`guideLamps`, `lampCardOf`), as `lampsAboveGuide` draws them, stand after
 * the `<main>`, in a panel of their own, with a count of results above them
 * unless `options` says otherwise (`LampsAfterGuideOptions`).
 */
export const lampsAfterGuide = (options: LampsAfterGuideOptions = {}) => {
  const cards = guideLamps.map((lamp, index) => lampCardOf(lamp, index))
  const footerCards = options.namedFooterCards === "allCards" ? cards : cards.slice(0, 6)
  const [inMain, after] = options.lastCardAfter === true
    ? [cards.slice(0, 15), cards.slice(15)]
    : [[], options.inNamedFooter === true ? footerCards : cards]
  const beside = options.beside ?? "count"
  const count = beside !== "count"
    ? ""
    : options.rangeCount === true
    ? `<p class="count">Showing 1-${after.length} of 48</p>`
    : `<p class="count">${after.length} results</p>`
  const pageLinks = beside === "pageLinks"
    ? `<nav class="pagination"><a href="?page=1">1</a> <a href="?page=2">2</a> <a href="?page=3">3</a></nav>`
    : ""
  const classes = ["results", ...(options.inNamedFooter === true ? ["site-footer"] : [])].join(" ")
  const sort = options.sortLinks === true
    ? `<nav class="sort">${
      options.sortHeading === true ? "<h3>Sort by</h3>" : ""
    }<a href="?sort=price">Price</a> <a href="?sort=rating">Rating</a></nav>`
    : options.sortControls === "form"
    ? `<form class="sort"><h3>Sort by</h3><select name="sort"><option>Price</option><option>Rating</option></select></form>`
    : options.sortControls === "buttons"
    ? `<div class="toolbar"><h3>Sort by</h3><button type="button">Price</button> <button type="button">Rating</button></div>`
    : options.countAmongSortLinks === "sortNav"
    ? `<nav aria-label="Sort results"><span>${after.length} results</span> <a href="?sort=price">Price</a> ` +
      `<a href="?sort=rating">Rating</a></nav>`
    : options.countAmongSortLinks === "toolbar"
    ? `<div class="toolbar"><span>Showing <strong>${after.length}</strong> results</span>` +
      `<nav class="sort"><a href="?sort=price">Price</a> <a href="?sort=rating">Rating</a></nav></div>`
    : ""
  const navigationCount = options.countInNavigation === "departments"
    ? `<nav aria-label="Other departments"><a href="/chairs">12 products in chairs</a></nav>`
    : options.countInNavigation === "cart"
    ? `<nav class="cart" aria-label="Cart"><a href="/cart">12 products in your cart</a></nav>`
    : ""
  const cardsHeading = options.cardsHeading === undefined
    ? ""
    : options.headingBesideButton === true
    ? `<div class="row-head"><h2>${options.cardsHeading}</h2><button type="button">See all</button></div>`
    : `<h2>${options.cardsHeading}</h2>`
  const recommendedCards = recommendedLamps.map((lamp, index) => lampCardOf(lamp, 16 + index))
  const grouped = options.groupHeading === true
    ? [...after.slice(0, 12), `<li class="divider"><h3>Also in stock</h3></li>`, ...after.slice(12)]
    : options.recommendedInList === true
    ? [...after, `<li class="divider"><h3>Recommended products</h3></li>`, ...recommendedCards]
    : after
  const listed = options.namedFooterCards === "articles"
    ? grouped.map((card) =>
      card.replace(/^<li class="lamp-card">(.*)<\/li>$/s, `<li class="lamp-card"><article>$1</article></li>`)
    )
    : grouped
  const besidePanel = options.countInWrappedFooter === true
    ? `<div class="layout"><footer><p>12 products on clearance</p></footer></div>`
    : options.countInFooterPanel === true
    ? `<div class="site-footer"><p>12 products on clearance</p><p>Copyright Harbor Furniture.</p></div>`
    : options.cartBannerAfterMain === true
    ? `<header role="banner"><button type="button">12 products in your cart</button></header>`
    : ""
  const sidePanel = `<h2>Recommended reading</h2><a href="/guides/lighting">Lighting a reading corner</a>`
  const aside = options.asideBefore !== true
    ? ""
    : options.asideAsDiv === true
    ? `<div class="sidebar">${sidePanel}</div>`
    : `<aside>${sidePanel}</aside>`
  const reviews = options.reviewPagesBeside === true
    ? `<section class="reviews"><h2>Reviews</h2><p>Bright, steady light.</p><nav class="pagination">` +
      `<a href="?review_page=1">1</a> <a href="?review_page=2">2</a> <a href="?review_page=3">3</a></nav></section>`
    : ""
  const list = `<ul class="lamps">${listed.join("")}</ul>`
  const panel = `<div class="${classes}">${cardsHeading}${sort}${navigationCount}${count}${
    options.listInSection === true ? `<section>${list}</section>` : list
  }${pageLinks}${reviews}${
    options.inNamedFooter === true && options.namedFooterCopyright === true ? "<p>Copyright Harbor Furniture.</p>" : ""
  }</div>`
  const recommended = options.recommendedAfter === true
    ? `<div class="results more"><h2>Recommended products</h2><ul class="lamps">${recommendedCards.join("")}</ul></div>`
    : ""
  const hiddenMain = options.hiddenMainAfter === true
    ? `<div role="main" class="alternate"><h2>Lamps</h2><p>${lampGuideParagraph(0)}</p></div>`
    : ""
  const style = [
    ...(options.resultsHidden === true ? [".results { display: none }"] : []),
    ...(options.hiddenMainAfter === true ? [".alternate { display: none }"] : [])
  ]
  const styleElement = style.length === 0 ? "" : `<style>${style.join(" ")}</style>`
  const guideCards = options.guideCardsInMain === true
    ? `<p class="count">6 items</p><ul class="guides">${
      Array.from({ length: 6 }, (_, index) =>
        `<li class="guide-card"><h3><a href="/guides/${index + 1}">Choosing a lamp, part ${
          index + 1
        }</a></h3><span>A short read on shades, stems and bulbs.</span></li>`).join("")
    }</ul>`
    : ""
  const linksBefore = options.pageLinksBeforeMain === true
    ? `<nav class="pagination"><a href="?page=1">1</a> <a href="?page=2">2</a> <a href="?page=3">3</a></nav>`
    : ""
  const guideParagraphs = Array.from(
    { length: options.shortGuide === true ? 1 : 4 },
    (_, index) => `<p>${lampGuideParagraph(index)}</p>`
  ).join("")
  return `<!DOCTYPE html><html><head><title>Lamps | Harbor Furniture</title>${styleElement}</head><body>
<header><nav><a href="/">Home</a> <a href="/lamps">Lamps</a> <a href="/chairs">Chairs</a></nav></header>
<div class="page">${linksBefore}<main><h1>Lamps</h1><h2>How to choose a lamp</h2><div class="guide-body">${guideParagraphs}</div>${
    inMain.length === 0 ? "" : `<ul class="lamps">${inMain.join("")}</ul>`
  }${guideCards}</main>
${aside}${
    options.inDialog === true ? `<dialog open>${panel}</dialog>` : panel
  }${recommended}${hiddenMain}${besidePanel}</div>
<footer>${options.countInFooter === true ? "<p>12 products on clearance</p>" : ""}Copyright Harbor Furniture.</footer>
</body></html>`
}

/** The chairs of `chairsInTwoGrids`, in stock and made to order: the first of each, `Willow Chair`, in both. */
export const chairGrids = {
  inStock: ["Willow Chair", "Aspen Stool", "Juniper Bench", "Hazel Rocker", "Poplar Armchair", "Larch Lounger"],
  madeToOrder: ["Willow Chair", "Rowan Stool", "Spruce Bench", "Linden Rocker", "Sycamore Armchair", "Hawthorn Lounger"]
}

/** How each card of a grid of chairs shows its chair (`chairGrid`). */
export type ChairCard = "labelOnly" | "cardImage" | "emphasizedWood" | "overlay"

/**
 * A grid of `chairs`, its cards numbered from `from`, each its picture's
 * link, named by the chair's name, the only place the name appears, a
 * sentence on its frame and its price; by `card`: with `cardImage`, the link
 * named `Card image:` and the name, beside the name in a heading; with
 * `emphasizedWood`, the frame's wood, the name's first word, emphasized in
 * the sentence; with `overlay`, an empty link to the chair after its
 * picture's, drawn over the card and named by the name.
 */
const chairGrid = (chairs: ReadonlyArray<string>, from: number, card: ChairCard = "labelOnly") =>
  `<ul class="grid">${
    chairs.map((chair, at) => {
      const index = from + at
      const wood = chair.split(" ")[0]?.toLowerCase() ?? ""
      const shownWood = card === "emphasizedWood" ? `<strong>${wood}</strong>` : wood
      return `<li class="card"><a href="/items/${index}" aria-label="${
        card === "cardImage" ? "Card image: " : ""
      }${chair}">` +
        `<img src="/images/${index}.jpg" alt=""></a>` +
        (card === "cardImage" ? `<h3>${chair}</h3>` : "") +
        (card === "overlay" ? `<a class="overlay" href="/items/${index}" aria-label="${chair}"></a>` : "") +
        `<p>A solid ${shownWood} frame, oiled by hand, delivered in ${at + 2} weeks to any harbor town.</p>` +
        `<span class="price">$${120 + index * 10}</span></li>`
    }).join("")
  }</ul>`

/** A store's page of the chairs in stock (`chairGrids`), each card as `card` says (`chairGrid`). */
export const chairsPage = (card: ChairCard) =>
  `<!DOCTYPE html><html><head><title>Chairs | Harbor Furniture</title></head><body>
<header><nav><a href="/">Home</a> <a href="/chairs">Chairs</a></nav></header>
<main><h1>Chairs</h1>${chairGrid(chairGrids.inStock, 0, card)}</main>
<footer>Copyright Harbor Furniture.</footer>
</body></html>`

/**
 * A store's page of chairs in two grids under headings of their own, those
 * in stock and those made to order (`chairGrids`), each card its picture's
 * link, named by its `aria-label`, the only place its name appears, a
 * sentence on its frame and its price; Readability keeps both grids.
 */
export const chairsInTwoGrids = `<!DOCTYPE html><html><head><title>Chairs | Harbor Furniture</title></head><body>
<header><nav><a href="/">Home</a> <a href="/chairs">Chairs</a></nav></header>
<main><h1>Chairs</h1>
<section><h2>In stock</h2>${chairGrid(chairGrids.inStock, 0)}</section>
<section><h2>Made to order</h2>${chairGrid(chairGrids.madeToOrder, 6)}</section>
</main>
<footer>Copyright Harbor Furniture.</footer>
</body></html>`

/** How a card whose title link is a picture named by its `aria-label` shows its title (`labelFormOf`). */
export type LabelForm =
  | "label"
  | "labelOnly"
  | "labelOnlyDescribed"
  | "labelShortAlt"
  | "labelSlashed"
  | "labelBesideAlt"
  | "labelAddress"
  | "labelShouted"
  | "labelEmphasized"
  | "labelBare"
  | "labelBroken"
  | "labelAction"
  | "labelHalfAlt"
  | "labelVariant"

/** Whether a listing's `titleIn` is a form of a picture link named by its `aria-label`. */
export const isLabelForm = (titleIn: ListingOptions["titleIn"]): titleIn is LabelForm =>
  titleIn?.startsWith("label") === true

/**
 * The `aria-label` of the picture link of the card titled `title`, at
 * `index`, the picture's alternative text, and what the card shows after
 * the link, by `form`: with `label`, the title in a `<div>` styled as one;
 * with `labelOnly`, nothing, the label the only place the title appears;
 * with `labelOnlyDescribed`, so beside alternative text, `Thumbnail`; with
 * `labelShortAlt`, so beside alternative text that is the title's last word;
 * with `labelSlashed`, the label the title, ` / ` and an edition; with
 * `labelBesideAlt`, the alternative text the title and the label `Go to`
 * and the title; with `labelAddress`, the label `Go to` and the item's
 * address; with `labelShouted`, the title in capitals in an `<h3>`; with
 * `labelEmphasized`, in an `<h3>` with its first word emphasized and a badge,
 * `New`, after it; with `labelBare`, written straight after the link before
 * a line break; with `labelBroken`, in an `<h3>` broken in two lines; with
 * `labelAction`, in an `<h3>`, the label `View` and the title; with
 * `labelHalfAlt`, nothing, beside alternative text that is the title's last
 * half of its words, rounded down, as `Desk` of `Oak Desk`; with
 * `labelVariant`, nothing, the label the title and a size, `XL`, beside
 * alternative text that is the title alone.
 */
export const labelFormOf = (form: LabelForm, title: string, index: number) => {
  const words = title.split(" ")
  const [first = "", ...rest] = words
  const half = Math.ceil(words.length / 2)
  const forms: Record<LabelForm, { readonly label: string; readonly alt: string; readonly after: string }> = {
    label: { label: title, alt: "", after: `<div class="title">${title}</div>` },
    labelOnly: { label: title, alt: "", after: "" },
    labelOnlyDescribed: { label: title, alt: "Thumbnail", after: "" },
    labelShortAlt: { label: title, alt: words.at(-1) ?? "", after: "" },
    labelSlashed: { label: `${title} / Harbor edition`, alt: "", after: "" },
    labelBesideAlt: { label: `Go to ${title}`, alt: title, after: "" },
    labelAddress: { label: `Go to /items/${index}`, alt: "", after: "" },
    labelShouted: { label: title, alt: "", after: `<h3>${title.toUpperCase()}</h3>` },
    labelEmphasized: {
      label: title,
      alt: "",
      after: `<h3><em>${first}</em> ${rest.join(" ")}<span class="badge">New</span></h3>`
    },
    labelBare: { label: title, alt: "", after: `${title}<br>` },
    labelBroken: {
      label: title,
      alt: "",
      after: `<h3>${words.slice(0, half).join(" ")}<br>${words.slice(half).join(" ")}</h3>`
    },
    labelAction: { label: `View ${title}`, alt: "", after: `<h3>${title}</h3>` },
    labelHalfAlt: { label: title, alt: words.slice(words.length - Math.floor(words.length / 2)).join(" "), after: "" },
    labelVariant: { label: `${title} XL`, alt: title, after: "" }
  }
  return forms[form]
}

/** How a listing's items are drawn, beside the listing's shape. */
export interface ListingOptions {
  /**
   * Each item one link around its whole card, with its title in a heading or
   * a styled `<div>`, or written in the link itself, before the card's blocks.
   */
  readonly cardLink?: "heading" | "div" | "text"
  /**
   * What a card that is one link shows before its title: a badge naming its
   * section, its byline, or a byline longer than its title.
   */
  readonly beforeTitle?: "badge" | "byline" | "longByline" | undefined
  /** Each item's text but the first's a preview in a `<div class="summary">`, longer than its title, not a paragraph. */
  readonly summaries?: boolean
  /** The advertisement among the items as a card that is one link on its own, with no element around it. */
  readonly bareAdvert?: boolean
  /** The items as the body's own children, with no element around them. */
  readonly bare?: boolean
  /** The items in two adjacent groups of three, as a feed that loads its later posts into an element of their own. */
  readonly split?: boolean
  /**
   * Two more items of the same template in a box of their own beside the
   * listing: an `<aside>`, a `<section>`, or a `<div>` marked as one by its
   * role, `complementary`.
   */
  readonly recommended?: "aside" | "section" | "complementary"
  /** A box of recommended posts between the second item and the third, a `<div>` whose role is `complementary`. */
  readonly recommendedBetween?: boolean
  /**
   * The first item's text a paragraph shorter, too short to be taken for the
   * page's main content, beside a directory of the site's departments that
   * shows more than the listing.
   */
  readonly shortPickBesideDirectory?: boolean
  /** The first item's text in two parts under `<h1>`s of its author's own, as a post's body can hold, which name no page. */
  readonly authorHeadings?: boolean
  /** The page's title, `r/tidepools` by default. */
  readonly title?: string
  /** The page's own heading in its header: an `<h1>`, by default, an `<h2>`, or none. */
  readonly pageHeading?: "h1" | "h2" | "none"
  /**
   * Each item's title link in an `<h3>`, by default, or in a `<div>` styled
   * as a title; or, with a form that starts `label`, its link a picture
   * that shows no text, named by its `aria-label`, as `labelFormOf` says;
   * or, with `cover`, its title plain text in an `<h3>` and its link one that
   * holds nothing, drawn over the whole card and named by its `aria-label`,
   * a link of the class `cover`, or of none with `plainCover`, or, with
   * `spannedCover`, a link of the class `cover` that holds only an empty
   * `<span>` it is styled by; or, with `paragraphCover`, as `cover` with the
   * title in a `<p>` of its own styled as a title; or, with `badgedCover`, as
   * `cover` with a badge, `New`, in the `<h3>` after the title.
   */
  readonly titleIn?:
    | "heading"
    | "div"
    | LabelForm
    | "cover"
    | "plainCover"
    | "spannedCover"
    | "paragraphCover"
    | "badgedCover"
  /**
   * The first item's title link after a link that shows only an icon, named
   * by its `aria-label`, as the button a post's own author sees to edit it.
   */
  readonly editIcon?: boolean
  /** The first item's title after a hidden link that holds nothing and is named by its `aria-label`. */
  readonly hiddenLink?: boolean
  /** Each item's title after a link that holds nothing and is named by its `aria-label`, an icon to save the item. */
  readonly saveIcon?: boolean
  /** With `saveIcon`, the icon named `Save`, and a badge after the item's byline, `Save 20%`. */
  readonly saveBadge?: boolean
  /**
   * With a `titleIn` that starts `label`, each item's picture link after a
   * gallery's picture link, named by its `aria-label`: with `shared`,
   * `Enlarge photo`, to the picture's file; with `captioned`, so, to the
   * item's photos, beside a caption that shows the label; with `numbered`,
   * `Enlarge photo` and the item's number, to the picture's file, beside a
   * caption that shows the label where `numberedCaptioned`; with `named`,
   * `Enlarge photo of` and the item's title, to a part of the page itself;
   * with `pagePath`, `Enlarge photo` and the item's number, to a part of the
   * page by the page's own path at the tests' address, `/blog/tides`.
   */
  readonly enlargeLink?: "shared" | "captioned" | "numbered" | "numberedCaptioned" | "named" | "pagePath"
  /** The page's links resolved against its site's root, by a `<base href="/">`. */
  readonly rootBase?: boolean
  /** Each item's picture link to the item's view by a hash route, `#/items/` and its number. */
  readonly routed?: boolean
  /** Every item's text the same length, two paragraphs, so that Readability keeps the whole listing. */
  readonly evenItems?: boolean
  /** Each item's byline followed by a link that shows its brand's name, `Harbor Goods`. */
  readonly brandLink?: boolean
  /**
   * The first item holds a link that holds nothing, named `Details` by its
   * `aria-label`, and the second a heading of its own, `Details`, plain text.
   */
  readonly strayLabel?: boolean
  /**
   * The first item holds a toolbar of two links that hold nothing, named
   * `Details` and `Save item` by their `aria-label`, a paragraph that
   * writes `Details` as inline code, one that writes it in bold, and a code
   * block of it alone.
   */
  readonly labelInCode?: boolean
  /**
   * The last item's title link a picture that shows no text, named by its
   * `aria-label`, in an `<h3>`, with its title plain text beside it, as
   * `ofKindBefore`'s tiles give theirs.
   */
  readonly lastLabeled?: boolean
  /**
   * The first item's title link a picture that shows no text, named by its
   * `aria-label`, with its title plain text in a `<div>` beside it, as
   * `titleIn: "label"` gives every item's.
   */
  readonly firstLabeled?: boolean
  /**
   * Twelve elements of the items' tag and class before the listing, in its
   * section: a menu of the site's sections, each a link that shows its name,
   * or tiles of its categories, each a picture link named by its
   * `aria-label` above a caption, the link in an `<h3>` with `headedTiles`.
   * Not for a listing of table rows.
   */
  readonly ofKindBefore?: "menu" | "tiles" | "headedTiles"
}

/**
 * What an item shows: its title as a link, a byline, its picture, its text
 * in blocks of its own, nested as a feed's post body is, and on the last, a
 * closed `<details>` of shipping notes written straight after its summary.
 * The first item's picture is loaded lazily from its `data-original`, and
 * its text ends in a tracking pixel in `<noscript>`, and a figure loaded
 * lazily from its own `data-src`; the second item's picture is loaded lazily
 * from its `data-src`, the third's is a thumbnail in a figure that links to
 * the picture at full size, and the fourth's has its real picture in
 * `<noscript>`. With `cardLink`, one link wraps the title,
 * byline and text, as a clickable card does, with `beforeTitle` before the
 * title.
 */
const listedCard = (title: string, index: number, options: ListingOptions) => {
  const { beforeTitle, cardLink } = options
  const picture = index === 0
    ? `<img class="lazy" src="/images/blank.gif" data-original="/images/harbor.jpg" alt="The harbor at noon">`
    : index === 1
    ? `<img src="/images/blank.gif" data-src="/images/tides.jpg" class="lazy" alt="Tides at dawn">`
    : index === 2
    ? `<a href="/images/full/moorings.jpg"><figure><img src="/images/moorings.jpg" alt="Moorings after the storm"></figure></a>`
    : index === 3
    ? `<img src="/images/blank.gif" class="lazy" alt=""><noscript><img src="/images/kelp.jpg" alt="Kelp at low tide"></noscript>`
    : ""
  const details = index === listedTitles.length - 1
    ? "<details><summary>Shipping</summary>Folded shipping notes for the sounding line.</details>"
    : ""
  const pixel = index === 0
    ? `<noscript><img src="/images/pixel.gif" width="1" height="1" alt=""></noscript>` +
      `<figure data-src="/images/sounding.jpg"><figcaption>A sounding line</figcaption></figure>`
    : ""
  const byline = `<span>by harbor_${index}, ${index + 2} hours ago</span>`
  // As deep as a feed's post body sits, past the ancestors Readability credits a paragraph's score to.
  const text = options.summaries === true && index > 0
    ? `<div class="summary">${listedText(title, index, false).replace(/<\/?p>/g, "")}</div>`
    : `<div class="post-body"><div class="content"><div class="md"><div class="text-body">${
      listedText(
        title,
        index,
        options.shortPickBesideDirectory === true,
        options.authorHeadings === true,
        options.evenItems === true
      )
    }</div></div></div></div>${pixel}`
  if (cardLink === undefined) {
    const link = `<a href="/items/${index}">${title}</a>`
    const gallery = {
      shared: { to: `/images/full/${index}.jpg`, label: "Enlarge photo", caption: "" },
      captioned: { to: `/items/${index}/photos`, label: "Enlarge photo", caption: "<span>Enlarge photo</span>" },
      numbered: { to: `/images/full/${index}.jpg`, label: `Enlarge photo ${index + 1}`, caption: "" },
      numberedCaptioned: {
        to: `/images/full/${index}.jpg`,
        label: `Enlarge photo ${index + 1}`,
        caption: `<span>Enlarge photo ${index + 1}</span>`
      },
      named: { to: `#photo-${index}`, label: `Enlarge photo of ${title}`, caption: "" },
      pagePath: { to: `/blog/tides#photo-${index}`, label: `Enlarge photo ${index + 1}`, caption: "" }
    }
    const enlargeWith = options.enlargeLink === undefined ? undefined : gallery[options.enlargeLink]
    const enlarge = enlargeWith === undefined
      ? ""
      : `<a href="${enlargeWith.to}" aria-label="${enlargeWith.label}">` +
        `<img src="/images/small-${index}.jpg" alt=""></a>${enlargeWith.caption}`
    const labelForm = isLabelForm(options.titleIn)
      ? options.titleIn
      : options.firstLabeled === true && index === 0
      ? "label"
      : undefined
    const form = labelForm === undefined ? undefined : labelFormOf(labelForm, title, index)
    const titled = form !== undefined
      ? `${enlarge}<a href="${options.routed === true ? "#" : ""}/items/${index}" aria-label="${form.label}">` +
        `<img src="/images/thumb-${index}.jpg" alt="${form.alt}"></a>${form.after}`
      : options.lastLabeled === true && index === listedTitles.length - 1
      ? `<h3><a href="/items/${index}" aria-label="${title}"><img src="/images/thumb-${index}.jpg" alt=""></a></h3>` +
        `<span>${title}</span>`
      : options.titleIn === "cover" || options.titleIn === "plainCover" || options.titleIn === "spannedCover" ||
          options.titleIn === "paragraphCover" || options.titleIn === "badgedCover"
      ? `<a${options.titleIn === "plainCover" ? "" : ` class="cover"`} href="/items/${index}" aria-label="${title}">${
        options.titleIn === "spannedCover" ? `<span class="cover-shade"></span>` : ""
      }</a>${
        options.titleIn === "paragraphCover"
          ? `<p class="title">${title}</p>`
          : options.titleIn === "badgedCover"
          ? `<h3>${title}<span class="badge">New</span></h3>`
          : `<h3>${title}</h3>`
      }`
      : options.titleIn === "div"
      ? `<div class="title">${link}</div>`
      : `<h3>${link}</h3>`
    const edit = options.editIcon === true && index === 0
      ? `<a href="/items/0/edit" aria-label="Edit post"><svg width="16" height="16"></svg></a>`
      : ""
    const hidden = options.hiddenLink === true && index === 0
      ? `<div hidden><a href="/account" aria-label="Account"></a></div>`
      : ""
    const save = options.saveIcon === true
      ? `<a href="/items/${index}/save" aria-label="${options.saveBadge === true ? "Save" : "Save item"}"></a>`
      : ""
    const stray = options.strayLabel !== true
      ? ""
      : index === 0
      ? `<a href="/items/0/details" aria-label="Details"></a>`
      : index === 1
      ? "<h4>Details</h4>"
      : ""
    const toolbar = options.labelInCode === true && index === 0
      ? `<div class="toolbar"><a href="/items/0/details" aria-label="Details"></a>` +
        `<a href="/items/0/save" aria-label="Save item"></a></div>` +
        "<p>Open the <code>Details</code> panel to view availability.</p><p>See <b>Details</b> for sizes.</p>" +
        "<div><pre><code>Details</code></pre></div>"
      : ""
    const brand = options.brandLink === true ? `<a href="/brands/harbor">Harbor Goods</a>` : ""
    const badge = options.saveBadge === true ? `<span class="badge">Save 20%</span>` : ""
    return `${edit}${hidden}${save}${titled}${stray}${toolbar}${byline}${badge}${brand}${picture}${text}${details}`
  }
  const heading = cardLink === "heading"
    ? `<h3>${title}</h3>`
    : cardLink === "div"
    ? `<div class="title">${title}</div>`
    : title
  const longByline = "<span>By Eleanor Morgan, coastal affairs correspondent for the harbor</span>"
  const before = beforeTitle === "badge"
    ? "<span>Local News</span>"
    : beforeTitle === "byline"
    ? byline
    : beforeTitle === "longByline"
    ? longByline
    : ""
  const after = beforeTitle === "byline" || beforeTitle === "longByline" ? "" : byline
  return `<a href="/items/${index}">${before}${heading}${after}${text}</a>${picture}${details}`
}

const listedItem = (shape: ListingShape, title: string, index: number, options: ListingOptions) => {
  const card = listedCard(title, index, options)
  const cell = shape.item === "tr" ? `<td>${card}</td><td>${index * 3} replies</td>` : card
  return `<${shape.item} class="${shape.itemClass}${index === 0 ? " pinned" : ""}">${cell}</${shape.item}>`
}

/** An advertisement among a listing's items, a card that is one link, as a promoted post is. */
const advertCard =
  `<a href="https://ads.example/boats"><h4>Buy a boat today</h4><p>Sponsored. Hulls, sails and moorings, delivered.</p></a>`

/** The elements of a listing's items' kind before it (`ListingOptions.ofKindBefore`). */
const ofKindBefore = (shape: ListingShape, options: ListingOptions) => {
  if (options.ofKindBefore === undefined) return ""
  const elements = Array.from({ length: 12 }, (_, index) => {
    const picture = `<a href="/categories/${index}" aria-label="Category ${index + 1}">` +
      `<img src="/images/category-${index}.jpg" alt=""></a>`
    const shown = options.ofKindBefore === "menu"
      ? `<a href="/sections/${index}">Section ${index + 1}</a>`
      : (options.ofKindBefore === "headedTiles" ? `<h3>${picture}</h3>` : picture) +
        `<span>Category ${index + 1} of the shore</span>`
    return `<${shape.item} class="${shape.itemClass}">${shown}</${shape.item}>`
  }).join("")
  return shape.item === "li" ? `<ul class="sections">${elements}</ul>` : `<div class="sections">${elements}</div>`
}

/** The description a listing shows above its items, as a community's or a board's. */
export const listingDescription = "Tide pools: photos, counts and questions from the shore."

/**
 * What a listing holds beside its items: a sort menu and a description above
 * them, and an advertisement among them.
 */
const listingExtras = (shape: ListingShape, bareAdvert: boolean) =>
  shape.item === "tr"
    ? {
      above: `<tr class="sort"><td>Sort by <a href="?sort=hot">Hot</a> or <a href="?sort=new">New</a></td></tr>` +
        `<tr class="description"><td><div><div><div><p>${listingDescription}</p></div></div></div></td></tr>`,
      advert: `<tr class="advert"><td>${advertCard}</td></tr>`
    }
    : {
      above: `<div class="sort">Sort by <a href="?sort=hot">Hot</a> or <a href="?sort=new">New</a></div>` +
        `<div class="description"><div><div><div><p>${listingDescription}</p></div></div></div></div>`,
      advert: bareAdvert ? advertCard : `<div class="advert">${advertCard}</div>`
    }

/** A line of the directory of departments beside a listing (`ListingOptions.shortPickBesideDirectory`). */
export const departmentLine = "Department of harbor works, number 7: moorings, slipways and the north jetty's gauge."

/** A directory of a site's departments, in plain lines, longer than a listing beside it. */
const departmentDirectory = `<ul class="departments">${
  Array.from({ length: 30 }, (_, index) => `<li>${departmentLine.replace("7", String(index))}</li>`).join("")
}</ul>`

/** The titles of the items a box beside the listing recommends (`ListingOptions.recommended`). */
export const recommendedTitles = ["Recommended: rock pools of the north shore", "Recommended: a guide to limpets"]

/**
 * A listing page of `shape`, as a subreddit, a forum board, a search or a
 * store shows one: a header with the page's heading, then the listing, a
 * sort menu above its items and an advertisement among them, whose first
 * item shows several paragraphs of its text and the others one, which
 * Readability takes for the page's main content, and a footer. `options`
 * say how its items are drawn (`ListingOptions`).
 */
export const listingWithLongItem = (shape: ListingShape, options: ListingOptions = {}) => {
  const extras = listingExtras(shape, options.bareAdvert === true)
  const between = options.recommendedBetween === true
    ? `<div role="complementary" aria-label="Recommended"><h2>Recommended posts</h2><p><a href="/recommended/0">` +
      `${recommendedTitles[0]}</a> A short preview of the rock pools along the north shore.</p></div>`
    : ""
  const drawn = listedTitles.map((title, index) =>
    `${index === 2 ? `${between}${extras.advert}` : ""}${listedItem(shape, title, index, options)}`
  )
  const items = options.split === true
    ? `<div class="batch">${drawn.slice(0, 3).join(shape.between)}</div><div class="batch">${
      drawn.slice(3).join(shape.between)
    }</div>`
    : drawn.join(shape.between)
  const listing = options.bare === true
    ? items
    : `<div class="page">${ofKindBefore(shape, options)}${shape.open}${extras.above}\n${items}\n${shape.close}</div>`
  const box = options.recommended === "complementary"
    ? { open: `<div role="complementary" aria-label="Recommended">`, close: "</div>" }
    : { open: `<${options.recommended}>`, close: `</${options.recommended}>` }
  const recommended = options.recommended === undefined ?
    "" :
    `${box.open}<h2>Recommended</h2>${
      recommendedTitles.map((title, index) => listedItem(shape, title, 10 + index, options)).join("")
    }${box.close}`
  const directory = options.shortPickBesideDirectory === true ? departmentDirectory : ""
  const level = options.pageHeading ?? "h1"
  const pageHeading = level === "none" ? "" : `<${level}>r/tidepools</${level}>`
  const base = options.rootBase === true ? `<base href="/">` : ""
  return `<!DOCTYPE html><html><head><title>${options.title ?? "r/tidepools"}</title>${base}</head><body>
<header><nav><a href="/">Home</a> <a href="/popular">Popular</a></nav>${pageHeading}</header>
${options.bare === true ? listing : `<main>${listing}${recommended}${directory}</main>`}
<footer>Copyright Tidepools. <a href="/about">About</a></footer>
</body></html>`
}

/** The names of the fifty events a calendar lists (`eventCalendar`). */
export const calendarEvents = Array.from(
  { length: 50 },
  (_, index) => `${["Shanty night", "Tide pool walk", "Lantern regatta", "Net mending class"][index % 4]} ${index + 1}`
)

/** How a calendar's page of events is drawn (`eventCalendar`). */
export interface CalendarOptions {
  /**
   * How the first events describe themselves: three with two paragraphs
   * each, by default; three with two paragraphs each much longer, so that
   * the three show more than the other forty-seven together; or four with
   * two short ones each, so that no one card is long, though together they
   * are.
   */
  readonly descriptions?: "long" | "longer" | "short"
  /**
   * Where the page's notices (`calendarNotices`) are: above the events and
   * below them; above them and between the second and third card; or above
   * them and between two groups of cards, the first four and the rest, as a
   * page that loads its later events into an element of their own.
   */
  readonly notices?: "around" | "between" | "split"
  /** The cards and the notices, each in a plain `<div>`, as the main region's own children, with no element around them. */
  readonly flat?: boolean
  /** Each described card ends in a box of eight links to related events, an `<aside>`. */
  readonly related?: boolean
  /** With `notices: "between"`, the card the second notice comes just before, by its index: the third, by default. */
  readonly noticeBefore?: number
  /** A card among the described ones left without its description, by its index. */
  readonly undescribed?: number
  /** Each card is one link around its heading, date and description, as a clickable card is. */
  readonly cardLinks?: boolean
  /**
   * The second and the eighth cards say below their title, in an `<aside>`,
   * how to reach their stage without steps: in a sentence (`accessNote`)
   * beside a booking link (`accessLink`), or, `compact`, in two words beside
   * it, so that the link is most of the note's text.
   */
  readonly accessNotes?: "sentence" | "compact"
  /** The second notice between the cards as plain text, or in a plain `<div>`, in place of a paragraph. */
  readonly noticeAs?: "text" | "div"
  /** The fourth to sixth cards, which have no description, come first, and the listing's heading is above its container. */
  readonly undescribedFirst?: boolean
}

/** The notices a calendar's page shows beside its events (`CalendarOptions.notices`). */
export const calendarNotices = [
  "Tonight's regatta is cancelled for the gale, and every ticket is refunded to the card that paid for it.",
  "Ferries to the north jetty run every twenty minutes from the old quay while the harbor road is closed."
]

/** What a related events box links to (`CalendarOptions.related`). */
export const relatedEvent = "Another night on the north jetty stage"

/** What the card of the event named `name` says of its stage's access (`CalendarOptions.accessNotes`). */
export const accessNote = (name: string) => `${name} is on a stage with no step-free entrance.`

/** The link beside an access note (`accessNote`). */
export const accessLink = "Reserve accessible seating"

/** What a compact access note says beside its link (`CalendarOptions.accessNotes`). */
export const compactAccessNote = "No lift."

const calendarDescription = (name: string, descriptions: "long" | "longer" | "short") => {
  if (descriptions === "short") {
    return `<p>${name} gathers the harbor's crews on the north jetty, whatever the weather.</p>` +
      "<p>Doors open an hour before, and the bar serves until the last boat is in.</p>"
  }
  const more = descriptions === "longer"
    ? " Bring a coat, since the wind off the water turns cold after dark, and a lantern if you mean to walk home" +
      " along the harbor wall, where the lamps are few and the stones are slick with spray at every high tide."
    : ""
  return `${paragraph(`${name} gathers the harbor's crews on the north jetty.${more}`)}${
    paragraph(`Doors open an hour before, and the bar serves until the last boat is in.${more}`)
  }`
}

const calendarCard = (name: string, index: number, options: CalendarOptions) => {
  const descriptions = options.descriptions ?? "long"
  const isDescribed = index < (descriptions === "short" ? 4 : 3) && index !== options.undescribed
  const related = options.related === true && isDescribed
    ? `<aside><h4>Related</h4><ul>${
      Array.from({ length: 8 }, (_, link) =>
        `<li><a href="/events/${index}/related/${link}">${relatedEvent} ${link}</a></li>`)
        .join("")
    }</ul></aside>`
    : ""
  const note = options.accessNotes === "compact" ? compactAccessNote : accessNote(name)
  const access = options.accessNotes !== undefined && (index === 1 || index === 7)
    ? `<aside><h4>Access</h4><p>${note} <a href="/events/${index}/access">${accessLink}</a></p></aside>`
    : ""
  const details = `<span>June ${String((index % 28) + 1)}, 8 pm, north jetty stage</span>${
    isDescribed ? calendarDescription(name, descriptions) : ""
  }${related}`
  return options.cardLinks === true
    ? `<a class="event" href="/events/${index}"><h3>${name}</h3>${access}${details}</a>`
    : `<div class="event"><h3><a href="/events/${index}">${name}</a></h3>${access}${details}</div>`
}

/**
 * A calendar's page of events, as a venue's or a ticket seller's lists them:
 * each event a card with its name as a link, its date and its stage, the
 * first few with a description too (`CalendarOptions`). Readability builds
 * its pick around the listing, since its described cards are alike, and then
 * leaves out every card whose text is mostly its link, so its pick is the
 * few described events of fifty.
 */
export const eventCalendar = (options: CalendarOptions = {}) => {
  const block = (text: string) => options.flat === true ? `<div>${text}</div>` : `<p>${text}</p>`
  const [first = "", second = ""] = options.notices === undefined ? [] : calendarNotices.map(block)
  const between = options.noticeAs === "text"
    ? calendarNotices[1]
    : options.noticeAs === "div"
    ? `<div>${calendarNotices[1]}</div>`
    : second
  const cards = calendarEvents.map((name, index) =>
    `${options.notices === "between" && index === (options.noticeBefore ?? 2) ? between : ""}${
      calendarCard(name, index, options)
    }`
  )
  const ordered = options.undescribedFirst === true
    ? [...cards.slice(3, 6), ...cards.slice(0, 3), ...cards.slice(6)]
    : cards
  const heading = `<h2>All events, ${calendarEvents.length} results</h2>`
  const listing = options.flat === true
    ? `${heading}${ordered.join("\n")}`
    : options.notices === "split"
    ? `<div class="events">${heading}${ordered.slice(0, 4).join("\n")}</div>${second}<div class="events">${
      ordered.slice(4).join("\n")
    }</div>`
    : options.undescribedFirst === true
    ? `${heading}<div class="events">${ordered.join("\n")}</div>`
    : `<div class="events">${heading}${ordered.join("\n")}</div>`
  return `<!DOCTYPE html><html><head><title>Events - Harbor Hall</title></head><body>
<header><nav><a href="/">Home</a> <a href="/venues">Venues</a></nav><h1>Events</h1></header>
<main>${first}${listing}${options.notices === "around" ? second : ""}</main>
<footer>Copyright Harbor Hall. <a href="/about">About</a></footer>
</body></html>`
}

/**
 * `articleAmongAlikeBlocks` with its heading in the article's block, stories
 * with previews, and the article's byline linked to its author outside its
 * paragraphs, which makes its block an item of the blocks' listing; with
 * `heading` for its heading and `title` for the page's title, which a page
 * can write otherwise than its heading, `around` the heading a link to its
 * section above it, alone or in an `<h2>`, or its permalink, and with `logo`, above the article the
 * site's name in an `<h1>` of its own, as some sites draw their logo.
 */
export const bylinedArticleAmongAlikeBlocks = (
  heading: string,
  title: string,
  around: "none" | "section" | "sectionHeading" | "permalink" = "none",
  logo = false
) => {
  const drawn = around === "section"
    ? `<a href="/science">Science</a><h1>${heading}</h1>`
    : around === "sectionHeading"
    ? `<h2><a href="/science">Science</a></h2><h1>${heading}</h1>`
    : around === "permalink"
    ? `<a href="/stories/tides"><h1>${heading}</h1></a>`
    : `<h1>${heading}</h1>`
  const page = articleAmongAlikeBlocks(true, true, true)
    .replace("<title>How tides work</title>", `<title>${title}</title>`)
    .replace("<h1>How tides work</h1>", drawn)
  return logo
    ? page.replace("<main>", `<header><h1><a href="/">Coastal Notes</a></h1></header><main>`)
    : page
}

/**
 * An article that holds lists of links of its own: the steps of a how-to,
 * each a link with a line of text, but for one step that runs to several
 * paragraphs, and a list of further reading after it.
 */
export const howToWithLinkedSteps = `<!DOCTYPE html><html><head><title>Reading a tide gauge</title></head><body>
<nav><a href="/">Home</a> <a href="/guides">Guides</a></nav>
<article><h1>Reading a tide gauge</h1>
${paragraph("A tide gauge is simple to read once you know where to look.")}
${paragraph("Most harbors keep one on the end of a pier, painted in tenths of a meter.")}
<ol class="steps">${
  ["Find the datum", "Note the time", "Read the staff", "Correct for waves", "Log the reading"].map((step, index) =>
    `<li class="step"><a href="/steps/${index}">${step}</a>: ${
      index === 2
        ? `${paragraph("Read the staff at eye level, three times a minute apart.")}${
          paragraph("Write down the middle one.")
        }`
        : "one step of the reading, done in order."
    }</li>`
  ).join("")
}</ol>
${paragraph("Keep the log dry, and keep it in one place.")}
${paragraph("Compare your readings with the published tables at the end of each month.")}
<h2>Further reading</h2>
<ul class="links">${
  ["Tides", "Datums", "Gauges", "Logs", "Waves"].map((name) => `<li class="link"><a href="/${name}">${name}</a></li>`)
    .join("")
}</ul>
</article>
<footer>Copyright Coastal Notes.</footer>
</body></html>`

/**
 * An article laid out beside the page's other parts in alike blocks, as some
 * sites build every page, each other block a list of stories elsewhere on the
 * site. With `headingInBlock`, the article's block holds the page's heading;
 * otherwise the heading is in the page's header, above the blocks. With
 * `previews`, each story shows a sentence of its text, so that the stories
 * together show more than the article. With `byline`, the article's block
 * names its author by a link outside its paragraphs.
 */
export const articleAmongAlikeBlocks = (headingInBlock: boolean, previews = false, byline = false) =>
  `<!DOCTYPE html><html><head><title>How tides work</title></head><body>
${headingInBlock ? "" : "<header><h1>How tides work</h1></header>"}
<main><div class="layout">
<div class="block lead">${headingInBlock ? "<h1>How tides work</h1>" : ""}${
    byline ? `<div class="byline">By <a href="/authors/em">Eleanor Morgan</a></div>` : ""
  }${paragraph("The Moon pulls on the oceans.")}${paragraph("The Sun pulls too, about half as strongly.")}${
    paragraph("Local geography shapes every tide.")
  }${paragraph("Storms add a surge on top.")}<p>See <a href="/moon">the Moon</a>.</p></div>
${
    ["Latest", "Popular", "From the archive", "Elsewhere"].map((name, block) =>
      `<div class="block"><h2>${name}</h2><ul>${
        [1, 2, 3, 4, 5].map((index) =>
          `<li><a href="/stories/${block}-${index}">A story about the coast, number ${index}</a>${
            previews
              ? ` <span>What the harbor master saw at dawn on the north jetty, and what the gulls did next.</span>`
              : ""
          }</li>`
        ).join("")
      }</ul></div>`
    ).join("\n")
  }
</div></main></body></html>`

/**
 * A short notice that asks its visitor to click the button below it to
 * continue, in the first of a row of alike cards, the others each a help
 * topic with its links, as a shop's confirmation page lays them out:
 * Readability takes the notice's card for the page's main content, and the
 * cards are a listing whose items it is one of, which together run past a
 * short notice's length.
 */
export const continueNoticeAmongHelpCards = `<!DOCTYPE html><html><head><title>Harbor Goods</title></head><body>
<main><div class="cards">
<div class="card"><h3><a href="/orders/1042">Order 1042 is ready</a></h3>
<p>Your order of a linen tote and two tea towels is packed and ready to leave our workshop today. Click the button
below to continue.</p>
<form action="/continue" method="post"><button>Continue</button></form></div>
${
  ["Returns", "Delivery", "Payments", "Your account", "Gift cards"].map((topic, index) =>
    `<div class="card"><h3><a href="/help/${index}">${topic}</a></h3><ul>` +
    `<li><a href="/help/${index}/start">Start with the basics of ${topic.toLowerCase()}</a></li>` +
    `<li><a href="/help/${index}/more">Read the questions asked most</a></li></ul></div>`
  ).join("\n")
}
</div></main></body></html>`

const listOf = (texts: ReadonlyArray<string>) => `<ul>${texts.map((text) => `<li>${text}</li>`).join("")}</ul>`

/**
 * An event's page whose header, with the event's date, place and notes in
 * short list items Readability scores none of, stands beside the block it
 * takes, a notice and the seat map, `seats` the seat map's text. Its first
 * attempt drops the header, whose class reads as one, and every attempt
 * keeps the block alone, shorter than a notice is. The header also holds a
 * promotion a reader does not see.
 */
export const eventBesideItsHeader = (seats: string) =>
  `<!DOCTYPE html><html><head><title>Harbor Lights Quartet | Fernvale Tickets</title></head><body>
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
<span hidden>Promo code inside</span></header></div>
<nav class="menu"><a href="/">Home</a> <a href="/concerts">Concerts</a> <a href="/help">Help</a></nav>
<div class="event-wrapper"><div class="event">
<div class="status"><span>This event has started, so ticket sales online have ended for it.</span> <button>Find similar events</button></div>
<section class="seats"><h2>Seat Map</h2><p>${seats}</p></section>
</div></div>
</div></body></html>`

/** The seat map's text for `eventBesideItsHeader`, with which the block shows under half of what the region around the heading shows. */
export const seatMapNote =
  "The seat map for this event is not shown online, and every seat in the hall, from the floor to the balcony, is sold at the box office from noon on the day."

const resultCard = (index: number) =>
  `<li><a href="/homes/${index}"><span>${12 + index} Quarry Road, Fernvale</span> <span>$${
    280 + index
  },900</span> <span>3 bd, 2 ba</span></a></li>`

const homeFacts = [
  "A stone cottage above the old quarry, with a slate roof and a wood stove in the front room",
  "An orchard of twelve apple trees, and a view across the valley to the river and the hills",
  "Bedrooms: 3",
  "Bathrooms: 2",
  "Heating: a wood stove and a heat pump",
  "Parking: a garage for two cars",
  "Lot: 0.8 acres, with the orchard",
  "Year built: 1911, restored in 2019",
  "Roof: slate, replaced in 2019",
  "Water: a private well, tested in 2026",
  "Sewer: a septic tank, pumped in 2025",
  "Floors: oak, and slate in the hall",
  "Kitchen: a range, a larder and a pantry",
  "Laundry: in the basement",
  "Basement: dry, with a workshop",
  "Windows: wooden sashes, restored",
  "Fireplaces: two, one of them working",
  "Garden: walled, facing south",
  "Outbuildings: a stone barn and a shed",
  "Fencing: dry stone walls on three sides"
]

const homeRooms = [
  "Front room: 4.2 by 3.9 meters, with the wood stove",
  "Kitchen: 4.8 by 3.1 meters, with a door to the garden",
  "Dining room: 3.6 by 3.4 meters, facing the orchard",
  "Study: 2.9 by 2.4 meters, with shelves on two walls",
  "First bedroom: 4.1 by 3.7 meters, with a view of the valley",
  "Second bedroom: 3.5 by 3.2 meters, above the kitchen",
  "Third bedroom: 2.8 by 2.6 meters, under the eaves",
  "Bathroom: a bath, a shower and a window over the lane",
  "Shower room: on the ground floor, beside the back door",
  "Hall: slate flags, and a staircase of oak",
  "Landing: a window seat, and a cupboard for linen",
  "Attic: boarded, reached by a ladder from the landing",
  "Cellar: under the front room, with a vaulted ceiling",
  "Porch: glazed, facing the lane, with a bench",
  "Workshop: in the basement, with a bench and power",
  "Garage: two cars, with a loft for storage above it",
  "Barn: stone, with a hayloft and a door to the field",
  "Shed: timber, beside the orchard gate",
  "Greenhouse: on the south wall, with a vine",
  "Terrace: paved, outside the kitchen door"
]

const homeNeighborhood = [
  "Ten minutes' walk from the station",
  "Five minutes from the primary school",
  "The market square nearby",
  "A farmers' market every Saturday",
  "The river path at the end of the lane",
  "Two pubs and a bakery in the village",
  "A bus to the town every half hour",
  "The quarry pond, for swimming in summer"
]

const homeDisclaimers = [
  "Listing information is provided by the regional listing service for the personal use of consumers, and may not be used for any purpose other than to find homes they may be interested in buying.",
  "School information is provided by the school districts, and is not guaranteed to be accurate; families should check enrollment with the district before buying a home in its area.",
  "Estimates of a home's value are computed from public records and recent sales nearby, and are not appraisals; a lender's appraisal can differ, sometimes by a large amount.",
  "Square footage, lot size and the year built are taken from public records or the listing agent, and buyers should confirm them, with an inspection, before making an offer.",
  "Prices, availability and the terms of sale can change at any time, and every listing is subject to errors, omissions, withdrawal or prior sale without notice to the reader."
]

/**
 * A home's details, open beside the search results it was chosen from,
 * outside the main region the page marks around the results: the details are
 * short list items and table cells Readability scores none of, so it takes
 * the results' disclaimers, inside the main region, for the content. The
 * results' own heading, before the home's, repeats the page's title too.
 */
export const homeBesideResults =
  `<!DOCTYPE html><html><head><title>48 Quarry Road, Fernvale | Homes</title></head><body>
<header><nav><a href="/">Homes</a> <a href="/rent">Rent</a> <a href="/sell">Sell</a></nav></header>
<div class="search-page"><div role="main" class="results"><h2>Homes in Fernvale</h2>
<ul>${Array.from({ length: 5 }, (_, index) => resultCard(index)).join("\n")}</ul>
<div class="disclaimers">${homeDisclaimers.map((sentence) => `<p>${sentence}</p>`).join("\n")}</div></div></div>
<div class="detail-lightbox"><div class="detail">
<h1>48 Quarry Road, Fernvale</h1>${listOf(["$289,900", "3 bd, 2 ba", "1,640 sqft"])}
<h2>Facts</h2>${listOf(homeFacts)}
<h2>Price history</h2><table>${
    [
      ["Mar 2, 2027", "Listed for sale", "$289,900"],
      ["Jun 18, 2019", "Sold", "$214,000"],
      ["Apr 1, 2019", "Listed for sale", "$225,000"],
      ["Aug 9, 2004", "Sold", "$131,500"],
      ["May 3, 2004", "Listed for sale", "$139,000"],
      ["Oct 22, 1987", "Sold", "$61,000"]
    ].map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")
  }</table>
<h2>Neighborhood</h2>${listOf(homeNeighborhood)}
<h2>Rooms</h2>${listOf(homeRooms)}
</div></div>
<footer><a href="/help">Help</a> <a href="/privacy">Privacy</a></footer>
</body></html>`

const newsSections = [
  "Town hall",
  "Schools",
  "Harbor",
  "Weather",
  "Sports",
  "Arts",
  "Markets",
  "Letters",
  "Obituaries",
  "Events",
  "Classifieds",
  "Archive"
]

/**
 * A local paper's article, its heading inside the main region, under the
 * paper's masthead, whose `<h1>` is the paper's name, which the page's title
 * ends with, above a long menu of the paper's sections and towns in a plain
 * `<div>`, short links Readability scores none of: the masthead's heading
 * repeats the title too, and says less of it.
 */
export const articleUnderMasthead =
  `<!DOCTYPE html><html><head><title>Morning Coffee Rally | Fernvale News</title></head>
<body><div class="masthead"><h1>Fernvale News</h1><div class="sections">${
    [
      "Fernvale",
      "Gull Island",
      "Quarry Hill",
      "Rivermouth",
      "Old Town",
      "Millbrook",
      "Saltmarsh",
      "Hollow End",
      "Kestrel Bay",
      "Upper Ford"
    ]
      .flatMap((town) =>
        newsSections.map((section) =>
          `<a href="/${town.toLowerCase().replace(" ", "-")}/${section.toLowerCase()}">${section} in ${town}</a>`
        )
      ).join(" ")
  }</div></div>
<main><article><h1>Morning Coffee Rally</h1>
<p>Forty cyclists met at the harbor on Saturday for the season's first coffee rally, a ride of twenty miles along the river.</p>
<p>The route passed three cafes, each of which served the riders a cup before they set off for the next one up the valley.</p>
<p>The club plans a second rally in June, and asks riders to bring lights, since the last cafe closes after sunset.</p>
<p>Riders of every age took part, the youngest eleven and the oldest seventy-four, and most of them finished the ride together.</p>
<p>Two riders mended punctures at the second cafe, where the owner lent them a pump and a set of tools from behind the counter.</p>
<p>The weather held until the last mile, when a shower blew in from the sea and sent the riders to the harbor wall for shelter.</p>
<p>The club's secretary thanked the cafes, the harbor master and the volunteers who marshalled the crossings on the river road.</p>
<p>Money raised on the day, from a bucket at each stop, goes to the lifeboat station, which has served the harbor for a century.</p>
</article></main></body></html>`

/**
 * A ferry's timetable in the main region the page marks, its departures in
 * short lines Readability scores above the note beside them, under a
 * banner, outside it, with the page's heading and a long note on travel,
 * which shows more than twice what the timetable shows.
 */
export const timetableUnderBanner = `<!DOCTYPE html><html><head><title>Fernvale Ferry Timetable</title></head><body>
<header><h1>Fernvale Ferry Timetable</h1>${
  [
    "Plan your crossing before you travel, since sailings can change at short notice in high winds, and check the board at the pier, where every change is posted as soon as the harbor master announces it.",
    "Arrive at least twenty minutes before a sailing with a car, and ten minutes on foot or with a bicycle; the ramp closes five minutes before the ferry leaves, and late arrivals wait for the next one.",
    "Tickets are sold at the kiosk on the pier and on board, by card only, and a return ticket is valid for a month from the day it was bought, on any sailing of the same route.",
    "Dogs travel free on a lead, bicycles for a small fee, and the lounge on the upper deck is open on every crossing, with hot drinks sold from the counter beside the stairs.",
    "In fog the ferry sounds its horn every two minutes, and keeps to the marked channel, so a crossing may take longer than the timetable shows, by up to a quarter of an hour."
  ].map((sentence) => `<p>${sentence}</p>`).join("\n")
}</header>
<main><h2>Departures</h2><div class="departures">${
  ["06:40", "07:30", "08:15", "09:20", "10:30", "11:40", "12:45", "15:00", "17:20", "19:35"].map((time) =>
    `<p>${time}, Fernvale to Gull Island, from pier 2</p>`
  ).join("\n")
}</div></main></body></html>`

/** Words of an article's headline for `articleUnderSiteName`, which no site's name holds. */
export const headlineWords = ["Morning", "Coffee", "Rally", "Lantern", "Parade", "Regatta", "Swim", "Market"] as const

/** Words of a site's name for `articleUnderSiteName`, which no headline holds. */
export const siteNameWords = ["Fernvale", "County", "News", "Gazette", "Herald", "Daily", "Courier"] as const

/**
 * An article in the main region, under a masthead outside it whose `<h1>`
 * is the site's name, above a long menu of short links in a plain `<div>`,
 * which shows more than twice what the article shows: the
 * page's title is the headline and the site's name, `separator` between
 * them, the site's name first when `siteFirst` says so; the article's own
 * heading is an element of `headingTag`, or none; the masthead is there
 * `mastheads` times, as a page that keeps one for wide screens and one for
 * narrow ones.
 */
export const articleUnderSiteName = (page: {
  readonly headline: string
  readonly site: string
  readonly separator: string
  readonly siteFirst: boolean
  readonly headingTag: "h1" | "h2" | "h3" | "none"
  readonly mastheads: number
}) => {
  const title = page.siteFirst
    ? `${page.site} ${page.separator} ${page.headline}`
    : `${page.headline} ${page.separator} ${page.site}`
  const masthead = `<div class="masthead"><h1>${page.site}</h1><div class="sections">${
    Array.from({ length: 120 }, (_, index) => `<a href="/topics/${index}">Topic ${index}, its notes and letters</a>`)
      .join(" ")
  }</div></div>`
  const heading = page.headingTag === "none" ? "" : `<${page.headingTag}>${page.headline}</${page.headingTag}>`
  return `<!DOCTYPE html><html><head><title>${title}</title></head>
<body>${masthead.repeat(page.mastheads)}
<main><article>${heading}
<p>Forty cyclists met at the harbor on Saturday for the season's first coffee rally, a ride of twenty miles along the river.</p>
<p>The route passed three cafes, each of which served the riders a cup before they set off for the next one up the valley.</p>
<p>The club plans a second rally in June, and asks riders to bring lights, since the last cafe closes after sunset.</p>
<p>Riders of every age took part, the youngest eleven and the oldest seventy-four, and most of them finished the ride together.</p>
<p>Two riders mended punctures at the second cafe, where the owner lent them a pump and a set of tools from behind the counter.</p>
<p>The weather held until the last mile, when a shower blew in from the sea and sent the riders to the harbor wall for shelter.</p>
</article></main></body></html>`
}

/** The details and reviews of the product page's (`productBesideItsReviews`), which its description leaves out. */
const lanternDetailsAndReviews = `<div class="box"><h2>Details</h2><dl>
<dt>Height</dt><dd>Thirty-one centimeters to the top of the ring</dd>
<dt>Weight</dt><dd>One kilogram and two hundred grams, empty</dd>
<dt>Fuel</dt><dd>Paraffin or kerosene, never petrol</dd>
<dt>Tank</dt><dd>Holds about three hundred milliliters</dd>
<dt>Finish</dt><dd>Raw brass, unlacquered, which weathers naturally</dd>
<dt>Origin</dt><dd>Assembled and soldered by hand in Fernvale</dd>
</dl></div>
<div class="box"><h2>Reviews</h2><ul>
<li>Bought two for our cabin up north; they survived a whole winter of sleet outside the door and still light first time.</li>
<li>Gorgeous object even unlit. My daughter reads by it during power cuts and says the glow feels warmer than any bulb.</li>
<li>Arrived quickly, packed beautifully in straw. The crate now holds firewood kindling beside our stove.</li>
<li>Slightly heavier than expected, so check your hook first. Otherwise flawless craftsmanship throughout.</li>
<li>We sail every weekend and this has replaced every battery lamp aboard; no flicker even rounding the headland.</li>
<li>Customer service replaced a cracked chimney free after my clumsy cousin knocked it off the railing.</li>
<li>Smells faintly of kerosene for the first evening, then nothing. Polish it monthly if shiny metal matters.</li>
<li>Third purchase from this maker. Their brass kettle matches perfectly on our kitchen shelf too.</li>
<li>Lit it for our garden wedding; forty guests asked where it came from, and two ordered their own that night.</li>
<li>The wheel that raises the flame turns stiffly at first but loosens after a week of evening use.</li>
<li>Kept one hanging in the henhouse through January frosts; the hens seemed calmer with steady light.</li>
<li>Works fine with lamp oil from the hardware store, though the citronella kind clogs the wick sooner.</li>
<li>Our scout troop carried six across the moor at midnight and none blew out despite gusty rain.</li>
<li>Patina came in evenly and quickly near the sea air; it now looks a century old in the best way.</li>
<li>Packaging was plastic free, which mattered to us. Instructions printed on recycled card inside the lid.</li>
</ul></div>`

/** The product page's (`productBesideItsReviews`) gallery and description, which Readability picks. */
const lanternDescription = `<div class="left"><div class="gallery"><img src="/lantern.jpg" alt=""></div>
<div class="description"><div class="copy">
<p>The storm lantern is made of brass and hand-blown glass in a small workshop by the harbor. Its wick burns for eleven hours on a single filling of lamp oil, and the chimney stays cool enough to carry by the top ring.</p>
<p>A hinged door lets you trim the wick without lifting the glass, and the base unscrews for cleaning. Every lantern is tested in a wind tunnel before it leaves the bench, so the flame holds steady on a boat deck or a porch in a gale.</p>
<p>The brass darkens over the first months to a deep bronze, which many owners prefer; a cloth and a little polish bring back the shine. Spare chimneys, wicks and burners are sold separately and fit every model made since the workshop opened.</p>
<p>The lantern hangs from a hook or stands on its own three feet, and it ships in a wooden crate lined with straw that can be kept for storage over the summer. We repair any lantern we have made, at any age, for the cost of the parts.</p>
<p>To light it, fill the tank two thirds full, let the wick soak for ten minutes, raise the chimney with the side lever and touch a match to the wick. Lower the chimney, and turn the wheel until the flame is a clean half moon with no smoke.</p>
</div></div></div>`

/** The product page's frame, around `main`. */
const lanternPage = (main: string) =>
  `<!DOCTYPE html><html><head><title>Storm Lantern | Fernvale Workshop</title></head><body>
<header><a href="/">Fernvale Workshop</a><nav><a href="/lamps">Lamps</a> <a href="/tools">Tools</a> <a href="/cart">Cart</a></nav></header>
<main>
${main}
</main>
<footer><a href="/help">Help</a> <a href="/terms">Terms</a> <p>© 2026 Fernvale Workshop.</p></footer>
</body></html>`

/**
 * A product's page: its heading, then its description, which Readability
 * picks, in one column, beside its details and its reviews in another, which
 * it leaves out, under the same heading. The description is long enough that
 * the region around the heading is not given in its place.
 */
export const productBesideItsReviews = lanternPage(
  `<div class="product-top"><h1>Storm Lantern</h1><span class="price">$64</span></div>
<div class="columns">
${lanternDescription}
<div class="right">
${lanternDetailsAndReviews}
</div>
</div>`
)

/**
 * The product page (`productBesideItsReviews`) with its details and reviews
 * where a page can also keep them: in an `<aside>` beside the description,
 * inside the main region, or in the header that holds the page's heading.
 */
export const productWithDetailsIn = (place: "aside" | "header") =>
  lanternPage(
    place === "aside"
      ? `<div class="product-top"><h1>Storm Lantern</h1><span class="price">$64</span></div>
<div class="columns">
${lanternDescription}
<aside class="right">
${lanternDetailsAndReviews}
</aside>
</div>`
      : `<header class="product-top"><h1>Storm Lantern</h1><span class="price">$64</span>
${lanternDetailsAndReviews}
</header>
<div class="columns">
${lanternDescription}
</div>`
  )

/**
 * A list of results with one of them opened over it in a dialog, which holds
 * the only `<h1>` that names the page: Readability picks the list, beside
 * the dialog, and the dialog's details are left out.
 */
export const itemOpenInDialog =
  `<!DOCTYPE html><html><head><title>Riverside Cottage | Fernvale Stays</title></head><body>
<header><a href="/">Fernvale Stays</a><nav><a href="/cottages">Cottages</a> <a href="/help">Help</a></nav></header>
<main>
<div class="results">
<p>Forty-two places to stay match your dates along the valley, from shepherd's huts on the high pasture to converted mills beside the weir. Prices include cleaning and linen, and every host answers messages within a day.</p>
<p>Most cottages sleep four, a few sleep eight, and dogs are welcome at about half of them. Sort by distance from the station if you are arriving without a car, since buses run only twice a day outside the summer.</p>
</div>
<div role="dialog" aria-modal="true" aria-label="Riverside Cottage">
<h1>Riverside Cottage</h1>
<ul>
<li>Thatched roof restored last spring by local craftsmen using reed cut from the marsh nearby.</li>
<li>Two bedrooms upstairs under sloping beams; mind your head on the landing between them.</li>
<li>Woodburner in the snug, with logs stacked in the lean-to beside the garden gate.</li>
<li>Kitchen has an old range cooker, a modern dishwasher, and a larder stocked with breakfast basics.</li>
<li>Garden runs down to the riverbank, where a rowing boat is moored for guests to borrow.</li>
<li>Otters are often seen at dusk from the jetty; binoculars hang on a peg inside the porch.</li>
<li>Nearest pub is a twenty-minute stroll along the towpath, past the lock keeper's house.</li>
<li>Arrival after four in the afternoon, departure by ten; the key waits in a numbered box.</li>
</ul>
</div>
</main>
<footer><a href="/terms">Terms</a> <p>© 2026 Fernvale Stays.</p></footer>
</body></html>`

// Shop words for the cards of `storeListing`, 60 made-up products from them.
const shopAdjectives = ["Copper", "Cedar", "Ash", "Slate", "Linen", "Birch", "Moss", "Iron", "Clay", "Willow"]
const shopThings = ["Hand Trowel", "Seed Tray", "Pruning Shears", "Watering Can", "Kneeling Pad", "Plant Labels"]

/** The name of product `index` of `storeListing`. */
export const storeProductName = (index: number): string =>
  `${shopAdjectives[index % shopAdjectives.length]} ${shopThings[index % shopThings.length]} No. ${index + 1}`

// About 1,000 characters of a store's introduction in four paragraphs: a
// block Readability picks over cards that hold no paragraph.
const storeIntroduction = `<div class="category-intro">
<p>Every tool in this range was tested by our own growers through a full season of digging, potting and pruning. We favour simple shapes, honest materials and replacement parts that stay in stock for years.</p>
<p>Handles are oiled by hand, blades are sharpened before they leave the workshop, and nothing ships in plastic. If a tool fails in normal use within five years, write to us and we will repair or replace it. Small orders travel by bicycle courier within the city, and larger ones by rail freight.</p>
<p>Our growers keep notes on what works in heavy clay, light sand and the pots on a balcony, and those notes shape the next batch. Seasonal kits gather the tools a new gardener needs most, from the first spring sowing to the last autumn tidy. Gift cards never expire, and a note can travel with any order.</p>
<p>Questions about a tool, a planting plan or a delivery are answered by the same small team that packs the boxes, and we print our catalogue once a year on paper made from garden waste, so that each season's notes reach the next.</p>
</div>`

/** The price of product `index` of `storeListing`. */
export const storeProductPrice = (index: number): string =>
  `$${8 + (index * 7) % 40}.${String((index * 13) % 100).padStart(2, "0")}`

/** The members' price that card `index` of `storeListing` shows on narrow screens alone, with `narrowPrices`. */
export const storeNarrowPrice = (index: number): string => `Members pay $${4 + index % 9}.${index % 10}0`

/** Where product `index` of `storeListing` is made, which its card shows with `parts`. */
export const storeMaker = (index: number): string => `Made in ${townName(index)}`

// The badge each card of `storeListing` shows beside where its product is made, with `parts`.
export const storeBadge = "Workshop pick"

// The letter that ends each product's model name on the cards of `storeListing`, with `parts`.
export const storeVariant = "B"

/**
 * The parts of card `index` of `storeListing` after its picture, with
 * `parts`: its name's link, the variant letter in an inline element of its
 * own straight after the name (`storeVariant`), where the name runs on into
 * it; then where it is made (`storeMaker`) in a block, and a badge
 * (`storeBadge`) in an inline element inside the next block, and its price
 * in bold in a block of its own, each written straight after the last with
 * no space between, as a page whose stylesheet sets them apart can be.
 */
const storeCardParts = (index: number, path: string): string =>
  `<div class="product-title"><a href="${path}">${
    storeProductName(index)
  }<span class="variant">${storeVariant}</span></a></div>` +
  `<div class="card-foot"><div class="card-left"><div class="maker">${storeMaker(index)}</div></div>` +
  `<div class="card-right"><div class="seller"><span>${storeBadge}</span></div></div></div>` +
  `<div class="sale"><b>${storeProductPrice(index)}</b></div>`

/**
 * Card `index` of `storeListing`: a picture's link, its name's link in a
 * `<div>`, a price and a rating; or, `labelOnly`, the picture's link named
 * by its `aria-label` alone, the only place the name appears; with
 * `compact`, no rating and no button, so that it shows its name and price
 * alone; with `narrowPrice`, a members' price (`storeNarrowPrice`) in an
 * element of its own after the price; with `parts`, the picture's link
 * and the parts `storeCardParts` gives.
 */
const storeCard = (
  index: number,
  options: {
    readonly labelOnly: boolean
    readonly compact: boolean
    readonly narrowPrice: boolean
    readonly parts: boolean
  }
): string => {
  const path = `/products/${index + 1}`
  if (options.parts) {
    return `<li class="product-card"><a class="product-image" href="${path}"><img src="/images/${
      index + 1
    }.jpg" alt=""></a>${storeCardParts(index, path)}</li>`
  }
  const rating = (3.5 + (index % 15) / 10).toFixed(1)
  const label = options.labelOnly ? ` aria-label="${storeProductName(index)}"` : ""
  const name = options.labelOnly
    ? ""
    : `\n<div class="product-title"><a href="${path}">${storeProductName(index)}</a></div>`
  const narrow = options.narrowPrice ? ` <span class="narrow-price">${storeNarrowPrice(index)}</span>` : ""
  const rest = options.compact ? "" : ` <span class="rating">${rating} out of 5 stars, ${10 + index * 3} reviews</span>
<button type="button">Add to cart</button>`
  return `<li class="product-card"><a class="product-image" href="${path}"${label}><img src="/images/${
    index + 1
  }.jpg" alt=""></a>${name}
<span class="price">${storeProductPrice(index)}</span>${narrow}${rest}</li>`
}

/** The caption of photo `index` of `storeListing`'s gallery, one of 30. */
export const galleryCaption = (index: number): string =>
  `The potting bench in week ${index + 1}, seed trays drying beside the cold frame.`

/** The name of accessory `index` of `storeListing`'s grid of accessories, with `accessories`. */
export const storeAccessoryName = (index: number): string => `Spare part kit ${index + 1}`

/**
 * Card `index` of `storeListing`'s grid of accessories: its name's link, a
 * price and a long description in a `<span>` of class `details`, which a
 * stylesheet may hide, and which, in no paragraph, Readability does not
 * score.
 */
const accessoryCard = (index: number): string =>
  `<li class="accessory-card"><a href="/accessories/${index + 1}">${storeAccessoryName(index)}</a> <span>$${
    3 + index
  }.50</span> <span class="details">${
    "Spare blades, springs and washers for the tools of this range, packed in a tin that keeps them dry through the winter. "
      .repeat(4)
  }</span></li>`

/** Entry `index` of a growers' guide: a link to the part and a sentence of what it holds. */
const guideEntry = (index: number): string =>
  `<a href="/guide/${index + 1}">${guidePartName(index)}</a> <span>What to sow, prune and lift in week ${
    index + 1
  }.</span>`

/** How `storeListing` builds its page, as its documentation says of each. */
export interface StoreOptions {
  readonly heading?: string
  readonly productsAfterMain?: boolean
  readonly withoutSortBar?: boolean
  readonly labelOnly?: boolean
  readonly headingInGrid?: boolean
  readonly gallery?: boolean
  readonly batches?: boolean
  readonly guideMenu?: boolean
  readonly productsInSection?: boolean
  readonly compact?: boolean
  readonly narrowPrices?: boolean
  readonly guideAmongCards?: boolean
  readonly accessories?: boolean
  readonly sectionHeading?: string
  readonly parts?: boolean
  readonly head?: string
}

/**
 * A store's listing of 60 products under a heading and an introduction of
 * a little over 1,000 characters, each card as `storeCard` makes it, none of it a
 * paragraph, so that Readability picks the introduction and leaves out every
 * card. Its heading names the page by its title, or, with `heading`,
 * otherwise; with `productsAfterMain`, the `<main>` ends after the
 * introduction and the cards follow it; with `withoutSortBar`, no bar of
 * the products' count and a sort link stands above the grid; with
 * `labelOnly`, each card names
 * its product by its picture link's `aria-label` alone; with
 * `headingInGrid`, the heading opens the grid, above its cards, and none
 * stands above the introduction; with `gallery`, the heading stands above
 * the `<main>`, beside a gallery of 30 captioned photos (`galleryCaption`)
 * that shows more than twice the introduction's text; with `batches`, the
 * cards are in two grids of 30, as a page that draws them in two batches;
 * with `guideMenu`, a `<nav>` of 120 parts of a growers' guide, each a link
 * and a sentence, larger than the grid, stands in the `<main>` before it;
 * with `productsInSection`, the grid and what stands above it are in a
 * `<section>` of their own, apart from the introduction; with `compact`,
 * each card shows its picture, its name and its price alone; with
 * `narrowPrices`, each card also holds a members' price
 * (`storeNarrowPrice`), of class `narrow-price`; with `guideAmongCards`, an
 * entry before the 31st card holds a headed `<nav>` of 12 parts of a
 * growers' guide, each a link and a sentence; with `accessories`, a grid of
 * 20 accessories (`storeAccessoryName`), each with a long description of
 * class `details`, follows the products; with `sectionHeading`, an `<h2>`
 * of that text stands above the gallery's photos and again as the grid's
 * first entry, above its cards; with `parts`, each card holds the parts
 * `storeCardParts` gives, pieces the page shows apart written with no space
 * between them;
 * `head` is put in its `<head>`, as a declaration of what the page is.
 */
export const storeListing = (options: StoreOptions = {}) => {
  const heading = `<h1>${options.heading ?? "Garden Tools"}</h1>`
  const card = {
    labelOnly: options.labelOnly === true,
    compact: options.compact === true,
    narrowPrice: options.narrowPrices === true,
    parts: options.parts === true
  }
  const guideBox = options.guideAmongCards === true
    ? [
      `<li class="guide-box"><nav><h2>From the growers' guide</h2><ul>\n${
        Array.from({ length: 12 }, (_, index) => `<li>${guideEntry(index)}</li>`).join("\n")
      }\n</ul></nav></li>`
    ]
    : []
  const cards = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => storeCard(from + index, card))
      .flatMap((each, index) => from + index === 30 ? [...guideBox, each] : [each])
      .join("\n")
  const section = options.sectionHeading === undefined ? "" : `<h2>${options.sectionHeading}</h2>`
  const grids = options.batches === true
    ? `<ul class="product-grid">\n${cards(0, 30)}\n</ul>\n<ul class="product-grid">\n${cards(30, 60)}\n</ul>`
    : `<ul class="product-grid">\n${
      options.headingInGrid === true ? `<li class="grid-heading">${heading}</li>\n` : ""
    }${section === "" ? "" : `<li class="grid-heading">${section}</li>\n`}${cards(0, 60)}\n</ul>`
  const sorted = options.withoutSortBar === true
    ? grids
    : `<div class="sort-bar"><span>60 products</span> <a href="?sort=price">Sort by price</a></div>\n${grids}`
  const accessories = options.accessories === true
    ? `\n<ul class="accessory-grid">\n${
      Array.from({ length: 20 }, (_, index) => accessoryCard(index)).join("\n")
    }\n</ul>`
    : ""
  const list = options.productsInSection === true
    ? `<section class="products">\n${sorted}\n</section>${accessories}`
    : `${sorted}${accessories}`
  const menu = options.guideMenu === true
    ? `<nav class="guide-pages"><ul>\n${
      Array.from({ length: 120 }, (_, index) => `<li>${guideEntry(index)}</li>`).join("\n")
    }\n</ul></nav>\n`
    : ""
  const gallery = options.gallery === true
    ? `<div class="hero">${heading}${section}<div class="gallery">\n${
      Array.from(
        { length: 30 },
        (_, index) =>
          `<figure><img src="/images/bench-${index + 1}.jpg" alt=""><figcaption>${
            galleryCaption(index)
          }</figcaption></figure>`
      ).join("\n")
    }\n</div></div>\n`
    : ""
  const above = options.headingInGrid === true || options.gallery === true ? "" : heading
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Garden Tools | Fernvale Workshop</title>${
    options.head ?? ""
  }</head>
<body>
<header><a href="/">Fernvale Workshop</a><nav><a href="/garden">Garden</a> <a href="/kitchen">Kitchen</a> <a href="/about">About</a></nav></header>
${gallery}<main>
${above}
${storeIntroduction}
${menu}${options.productsAfterMain === true ? `</main>\n${list}` : `${list}\n</main>`}
<footer><p>Fernvale Workshop, a made-up store.</p><a href="/contact">Contact</a></footer>
</body></html>`
}

// Made-up towns a store delivers to, for `storeBesideMenu`.
const townStarts = ["Ash", "Bram", "Cal", "Dun", "Elm", "Fen", "Gar", "Hol", "Kel", "Lin"]
const townEnds = ["ford", "by", "wick", "ton", "mere", "stead"]

/** The name of town `index` of `storeBesideMenu`'s list. */
export const townName = (index: number): string =>
  `${townStarts[index % townStarts.length]}${townEnds[index % townEnds.length]} ${Math.floor(index / 30) + 1}`

// The sections of `storeBesideMenu`'s table of contents.
const contentsSections = [
  "Sowing",
  "Potting on",
  "Pruning",
  "Feeding",
  "Watering",
  "Pests",
  "Harvest",
  "Storage",
  "Tools",
  "Compost",
  "Glasshouse",
  "Winter"
]

/** The name of page `page` of section `section` of `storeBesideMenu`'s table of contents. */
export const contentsPage = (section: number, page: number): string => `${contentsSections[section]}, page ${page + 1}`

/** The name of part `index` of `storeBesideMenu`'s growers' guide. */
export const guidePartName = (index: number): string => `Growers' guide, part ${index + 1}`

/**
 * The introduction of `storeListing` under its heading, beside a list that
 * shows more text than it and is the site's navigation, not its content:
 * with `towns`, 300 towns it delivers to, each a short link; with `guide`,
 * 30 parts of a growers' guide, each a link and a sentence, in a `<nav>`
 * inside the `<main>`; with `guideInEntries`, the same parts in a list,
 * each wrapped in a `<nav>` of its own; with `contents`, a table of contents
 * of 12 sections, each a link above its list of 25 pages (`contentsPage`);
 * with `iconLinks`, 120 parts of the guide in a list, each a link that holds
 * an icon beside the part's name.
 */
export const storeBesideMenu = (menu: "towns" | "guide" | "guideInEntries" | "contents" | "iconLinks") => {
  const list = menu === "towns"
    ? `<div class="towns"><h2>Towns we deliver to</h2><ul>
${Array.from({ length: 300 }, (_, index) => `<li><a href="/towns/${index + 1}">${townName(index)}</a></li>`).join("\n")}
</ul></div>`
    : menu === "contents"
    ? `<div class="contents"><ul>\n${
      contentsSections.map((section, index) =>
        `<li><a href="/guide/${index + 1}">${section}</a><ul>${
          Array.from(
            { length: 25 },
            (_, page) => `<li><a href="/guide/${index + 1}/${page + 1}">${contentsPage(index, page)}</a></li>`
          )
            .join("")
        }</ul></li>`
      ).join("\n")
    }\n</ul></div>`
    : menu === "iconLinks"
    ? `<ul class="guide-pages">\n${
      Array.from(
        { length: 120 },
        (_, index) =>
          `<li><a href="/guide/${index + 1}"><img src="/icons/${index + 1}.svg" alt=""> ${
            guidePartName(index)
          }</a></li>`
      ).join("\n")
    }\n</ul>`
    : menu === "guide"
    ? `<nav class="guide-pages"><ul>\n${
      Array.from({ length: 30 }, (_, index) => `<li>${guideEntry(index)}</li>`).join("\n")
    }\n</ul></nav>`
    : `<ul class="guide-pages">\n${
      Array.from({ length: 30 }, (_, index) => `<li><nav>${guideEntry(index)}</nav></li>`).join("\n")
    }\n</ul>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Garden Tools | Fernvale Workshop</title></head>
<body>
<header><a href="/">Fernvale Workshop</a></header>
<main>
<h1>Garden Tools</h1>
${storeIntroduction}
${list}
</main>
<footer><p>Fernvale Workshop, a made-up store.</p></footer>
</body></html>`
}

/** How `describedStoreListing` builds its cards, and what it puts around them. */
export interface DescribedStoreOptions {
  /** How many products it lists; 60 unless said. */
  readonly count?: number
  /**
   * How its products are named: as `storeProductName` names them, each
   * ending in its number; by two words alone, which name 30 products apart;
   * or all by one name, as a product's variants, each with a page of its own.
   */
  readonly names?: "numbered" | "plain" | "same"
  /**
   * What each description says beside its sentence: nothing; the product's
   * name before it, as a search result's summary can; the name in a
   * sentence of its own before it, "<name> is", or so after a sprout's
   * emoji, a character outside the basic plane; or, after it, a longer
   * model's name that starts with the product's, as `No. 10` and `No. 1B`
   * start with `No. 1`.
   */
  readonly description?:
    | "sentence"
    | "namedFirst"
    | "namedInSentence"
    | "sproutInSentence"
    | "longerModel"
    | "suffixedModel"
  /**
   * How each card gives its name: its name's link in a `<div>`; the same
   * with a product code the page hides inside the link; a picture's link
   * named only by an `aria-label`; or one link around its picture and its
   * name, the name in a `<div>` whose class Readability leaves out; or its
   * picture's link inside its name's `<div>`, so that both are left out.
   */
  readonly title?: "link" | "hiddenCode" | "labelOnly" | "aroundPicture" | "pictureInTitle"
  /** How each card links its maker before its name: not at all; to one maker for every card; or to a maker of its own. */
  readonly makerLink?: "none" | "shared" | "distinct"
  /**
   * What each card holds after its description: care notes a closed
   * `<details>` folds; a frost diagram it folds the same way; the card's
   * own picture, described as a frost warning, folded the same way; an
   * icon's link to the manual, named by its `aria-label`, folded the same
   * way; a `<nav>` of three guides; or the same three as icons named by
   * their `aria-label`.
   */
  readonly extra?: "foldedCare" | "foldedDiagram" | "foldedPictureNote" | "foldedManual" | "guides" | "iconGuides"
  /** The one card that holds `extra`, by its index, where not every card does. */
  readonly extraOnly?: number
  /**
   * Whether the first card holds only its picture's link, its name's link
   * and its `extra`, with no price, description or button, and no white
   * space between its elements.
   */
  readonly bareFirst?: boolean
  /** Whether each card's price and rating touch, with no space between their elements, as a page's markup can. */
  readonly touching?: boolean
  /** Whether a buying guide of twelve paragraphs stands above the grid, in a `<section>` of its own. */
  readonly guide?: boolean
  /**
   * Whether a second grid of as many products, styled apart, follows the
   * first under a heading of its own, its products numbered after the first's.
   */
  readonly secondGrid?: boolean
  /**
   * How many shelves the products stand on, in turn, each a `<section>` of
   * its own with a heading, a sentence and a grid of its share; none unless
   * said.
   */
  readonly shelves?: number
  /** What goes in the page's `<head>`, as a page's markup that says what the page is. */
  readonly head?: string
}

// One-sentence descriptions for the cards of `describedStoreListing`, in turn.
const productDescriptions = [
  "A sturdy everyday tool with a grip shaped to stay comfortable through a long afternoon of planting.",
  "Made from recycled material and sized to fit neatly on a narrow potting bench or a sunny windowsill.",
  "Light enough to carry around the whole garden, with a finish that shrugs off rain, mud and frost.",
  "Packed flat in a paper sleeve, ready to use the day it arrives, and easy to clean with a quick rinse.",
  "Balanced for small hands and large ones alike, with a hanging loop so it is always where you left it.",
  "Built to last for many seasons, with every part available on its own should one ever wear out."
]

/** The description sentence of product `index` of `describedStoreListing`. */
export const storeProductSentence = (index: number): string =>
  productDescriptions[index % productDescriptions.length] ?? ""

/** The name of product `index` of `describedStoreListing`, as `names` says (`DescribedStoreOptions.names`). */
export const describedProductName = (index: number, names: DescribedStoreOptions["names"] = "numbered"): string =>
  names === "same"
    ? "Cedar Seed Tray"
    : names === "plain"
    ? `${shopAdjectives[index % shopAdjectives.length]} ${shopThings[index % shopThings.length]}`
    : storeProductName(index)

/** The care note of product `index` of `describedStoreListing`, which a closed `<details>` folds. */
export const storeCareNote = (index: number): string =>
  `Wipe clean after use and store number ${index + 1} somewhere dry through the winter months.`

/** The guides each card of `describedStoreListing` links in a `<nav>`, with `extra: "guides"` or `"iconGuides"`. */
export const storeGuides = ["Installation manual", "Replacement parts", "Sizing guide"]

// The paragraphs of the buying guide above `describedStoreListing`'s grid, with `guide`, each about 200 characters.
const buyingGuide = Array.from(
  { length: 12 },
  (_, index) =>
    `<p>Step ${
      index + 1
    } of choosing a tool: think about the beds you dig, the soil you have and how often you work it, then hold the handle before you buy, since a grip that suits your hand matters more than a famous name.</p>`
).join("\n")

/** Card `index` of `describedStoreListing`, as `options` says, with the class `card`. */
const describedCard = (index: number, options: DescribedStoreOptions, card = "product-card"): string => {
  const path = `/products/${index + 1}`
  const name = describedProductName(index, options.names)
  const picture = `<img src="/images/${index + 1}.jpg" alt="">`
  const title = options.title === "labelOnly"
    ? `<a class="product-image" href="${path}" aria-label="${name}">${picture}</a>`
    : options.title === "aroundPicture"
    ? `<a class="product-link" href="${path}">${picture}<div class="sidebar">${name}</div></a>`
    : options.title === "pictureInTitle"
    ? `<div class="product-title"><a class="product-image" href="${path}">${picture}</a> <a href="${path}">${name}</a></div>`
    : `<a class="product-image" href="${path}">${picture}</a>
<div class="product-title"><a href="${path}">${name}${
      options.title === "hiddenCode" ? `<span hidden> Code FW-${1000 + index}</span>` : ""
    }</a></div>`
  const sentence = storeProductSentence(index)
  const description = options.description === "namedFirst"
    ? `${name}: ${sentence}`
    : options.description === "namedInSentence"
    ? `${name} is an excellent choice. ${sentence}`
    : options.description === "sproutInSentence"
    ? `\u{1F331} ${name} is an excellent choice. ${sentence}`
    : options.description === "longerModel"
    ? `${sentence} Compare with the ${name}0.`
    : options.description === "suffixedModel"
    ? `${sentence} Compare with the ${name}B.`
    : sentence
  const guides = storeGuides.map((each, at) => `<a href="${path}/guide-${at}">${each}</a>`).join(" ")
  const icons = storeGuides.map((each, at) => `<a href="${path}/guide-${at}" aria-label="${each}">↗</a>`).join(" ")
  const extra = options.extraOnly !== undefined && options.extraOnly !== index
    ? ""
    : options.extra === "foldedCare"
    ? `<details><summary>Care</summary><p>${storeCareNote(index)}</p></details>`
    : options.extra === "foldedDiagram"
    ? `<details><summary>Care</summary><img src="/diagrams/frost-${index + 1}.png" alt="Frost warning ${
      index + 1
    }"></details>`
    : options.extra === "foldedPictureNote"
    ? `<details><summary>Care</summary><img src="/images/${index + 1}.jpg" alt="Frost warning ${index + 1}"></details>`
    : options.extra === "foldedManual"
    ? `<details><summary>Resources</summary><a href="${path}/manual" aria-label="Manual">↗</a></details>`
    : options.extra === "guides"
    ? `<nav class="product-guides">${guides}</nav>`
    : options.extra === "iconGuides"
    ? `<nav class="product-guides">${icons}</nav>`
    : ""
  const maker = options.makerLink === "shared"
    ? `<span class="maker"><a href="/makers/fernvale">By Fernvale Workshop</a></span> `
    : options.makerLink === "distinct"
    ? `<span class="maker"><a href="/makers/${index + 1}">By maker number ${index + 1}</a></span> `
    : ""
  if (options.bareFirst === true && index === 0) {
    return `<li class="${card}"><a class="product-image" href="${path}">${picture}</a><div class="product-title"><a href="${path}">${name}</a></div>${
      extra.replace("<summary>Care</summary>", "")
    }</li>`
  }
  return `<li class="${card}">${maker}${title}
<span class="price">${storeProductPrice(index)}</span>${options.touching === true ? "" : " "}<span class="rating">${
    (3.5 + (index % 15) / 10).toFixed(1)
  } out of 5 stars</span>
<p class="product-description">${description}</p>
${extra}<button type="button">Add to cart</button></li>`
}

/** The sentence that opens shelf `index` of `describedStoreListing`, with `shelves`. */
export const storeShelfSentence = (index: number): string =>
  `Shelf ${index + 1} holds the tools our customers reach for most often in this part of the season.`

/** `describedStoreListing`'s products on `count` shelves, each a `<section>` with a heading, a sentence and a grid. */
const storeShelves = (count: number, options: DescribedStoreOptions): string => {
  const each = Math.ceil((options.count ?? 60) / count)
  return Array.from({ length: count }, (_shelf, shelf) =>
    `<section class="shelf"><h2>Shelf ${shelf + 1}</h2>
<p class="shelf-note">${storeShelfSentence(shelf)}</p>
<ul class="product-grid">
${
      Array.from(
        { length: Math.min(each, (options.count ?? 60) - shelf * each) },
        (_, index) => describedCard(shelf * each + index, options)
      ).join("\n")
    }
</ul></section>`).join("\n")
}

/**
 * A store's listing of products under a heading, each card as `options`
 * says, by default a picture's link, its name's link in a `<div>`, a price,
 * a rating and a one-sentence description in a paragraph: Readability picks
 * the grid, as the descriptions are its paragraphs, and leaves out each
 * name's `<div>`, which is all link, so that its pick keeps every card's
 * price and description and none of their names.
 */
export const describedStoreListing = (options: DescribedStoreOptions = {}) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Garden Tools | Fernvale Workshop</title>${
    options.head ?? ""
  }</head>
<body>
<header><a href="/">Fernvale Workshop</a><nav><a href="/garden">Garden</a> <a href="/kitchen">Kitchen</a> <a href="/about">About</a></nav></header>
<main>
<h1>Garden Tools</h1>
${options.guide === true ? `<section class="catalog-guide">\n${buyingGuide}\n</section>` : ""}
<div class="sort-bar"><span>${options.count ?? 60} products</span> <a href="?sort=price">Sort by price</a></div>
${options.secondGrid === true ? "<h2>Hand tools</h2>\n" : ""}${
    options.shelves === undefined
      ? `<ul class="product-grid">\n${
        Array.from({ length: options.count ?? 60 }, (_, index) => describedCard(index, options)).join("\n")
      }\n</ul>`
      : storeShelves(options.shelves, options)
  }
${
    options.secondGrid === true
      ? `<h2>Planters</h2>\n<ul class="planter-grid">\n${
        Array.from(
          { length: options.count ?? 60 },
          (_, index) => describedCard((options.count ?? 60) + index, options, "planter-card")
        ).join("\n")
      }\n</ul>`
      : ""
  }
</main>
<footer><p>Fernvale Workshop, a made-up store.</p><a href="/contact">Contact</a></footer>
</body></html>`

/** The posters of `forumThread`, each a link to their profile, in turn. */
export const forumPosters = ["harbor_wren", "tidecount", "mara.quill", "north_jetty", "limpet_lore", "saltmarsh"]

// What each post of `forumThread` says, in turn: a paragraph or two.
const forumReplies = [
  "We counted the rock pools below the north jetty again this morning, and the anemones are back in the three deepest ones after the winter storms cleared them out completely.",
  "Same here on the south side. The limpets seem to recover first, then the barnacles, and the anemones last of all, which matches what the survey found a few years ago.",
  "Does anyone know whether the council still keeps the old tide gauge records? I would like to compare this spring's low waters with the ones from before the breakwater was built.",
  "They do, in the reading room of the harbor office. Ask for the bound volumes; the early ones are handwritten, but the heights are easy enough to read once you know the columns.",
  "Thanks, I will go on Thursday. If the records go back far enough we might be able to say whether the pools now drain faster than they used to at the lowest spring tides.",
  "Please post what you find. I have photos of the same pools from the last ten springs, taken at the same hour after low water, and could line them up with the heights."
]

/**
 * A forum's thread of twelve posts, each its poster's name as a link to
 * their profile in a `<div>` of its own, then what the post says in
 * paragraphs: Readability picks the posts and leaves out each poster's
 * `<div>`, which is all link, as a listing's titles are. `head` goes in the
 * page's `<head>`, as a page's markup that says what the page is.
 */
export const forumThread = (head: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Rock pools after the storms | Fernvale Shore Forum</title>${head}</head>
<body>
<header><a href="/">Fernvale Shore Forum</a><nav><a href="/latest">Latest</a> <a href="/top">Top</a></nav></header>
<main>
<h1>Rock pools after the storms</h1>
<div class="posts">
${
    Array.from({ length: 12 }, (_, index) =>
      `<div class="post"><div class="poster"><a href="/u/${forumPosters[index % forumPosters.length]}">${
        forumPosters[index % forumPosters.length]
      }</a></div>
<p>${forumReplies[index % forumReplies.length]}</p>
<span class="likes">${index + 2} likes</span></div>`).join("\n")
  }
</div>
</main>
<footer><p>Fernvale Shore Forum, a made-up forum.</p></footer>
</body></html>`

/** The cards of `guidesHub`'s first section, each a title, a sentence and its button's label, by its topic. */
export const guideTopics = [
  [
    "seasonal",
    "Seasonal planning",
    "Stay ahead of frost dates, dry spells, and early springs with month-by-month plans from the people who tend our beds."
  ],
  [
    "wildlife",
    "Wildlife Garden Lab",
    "Learn what our wildlife garden team found about hedgehogs, bees and birds over three years, and which plants and habits helped them most."
  ]
] as const

/** The cards of `guidesHub`'s second section, each a title and its button's label, by its guide. */
export const guideBasics = [
  ["raised-beds", "Building your first raised bed", "Learn about building raised beds"],
  ["compost", "How a compost heap breaks down", "Learn about compost heaps"],
  ["seed-packets", "Seed packets and what they tell you", "Learn about reading seed packets"],
  ["cold-frames", "Cold frames for an early start", "Learn about using cold frames"],
  ["hand-tools", "Choosing hand tools that last", "Learn about choosing hand tools"],
  ["no-dig", "Gardening without digging", "Learn about no-dig gardening"]
] as const

/**
 * How `guidesHub` lays out its cards: `section`, each section a `<section>`
 * element, or a `<div>` with the landmark role `region`, in place of a plain
 * `<div>`, or `direct`, each section a `<section>` that holds its heading and
 * its cards, each an `<article>`, with nothing between; `hiddenInButton`, a
 * span the page hides inside each button's paragraph, before its link;
 * `hintInButton`, a span of the class `hint` there, which a stylesheet can
 * hide; `beforeButton`, a paragraph before each button that is a hidden link,
 * or an icon's link that shows no text; `iconInHeading`, an icon's link of
 * the class `print` inside each card's heading, which a stylesheet can hide;
 * `note`, a visitor's note (`guideNote`) in the second section's container,
 * between its first two cards or after its last, where its cards stand in
 * the section (`direct`), or after its list in its grid otherwise;
 * `besideHeading`, beside the second section's heading, a badge of the class
 * `badge` in its wrapper, or a help block of the class `help` between it and
 * the cards, either of which a stylesheet can hide; `divCards`, the second
 * section's cards each a `<div>` where they stand in the section (`direct`);
 * `hiddenHeading`, a hidden second heading right after the second section's
 * heading in its wrapper, as a page keeps for other screens. The second section's grid, or its cards where they stand in the section,
 * carry the class `basics`.
 */
export interface GuidesHubOptions {
  readonly section?: "section" | "region" | "direct"
  readonly hiddenInButton?: boolean
  readonly hintInButton?: boolean
  readonly beforeButton?: "hiddenLink" | "iconLink"
  readonly iconInHeading?: boolean
  readonly note?: "between" | "after"
  readonly besideHeading?: "badge" | "help"
  readonly divCards?: boolean
  readonly hiddenHeading?: boolean
  /** A section of its own after the guides, of four open roles with a count of them. */
  readonly jobsSection?: boolean
}

/** The note `guidesHub` can show among the second section's cards (`GuidesHubOptions.note`). */
export const guideNote =
  "Visitors may photograph any of the beds these guides describe, but please keep to the gravel paths and leave the labels in place."

/** A card of `guidesHub`: a heading, a sentence where `text` gives one, and a button, a paragraph that is one link. */
const guideCard = (
  title: string,
  text: string | undefined,
  href: string,
  button: string,
  picture: boolean,
  options: GuidesHubOptions
) =>
  (options.section === "direct"
    ? `<${cardTag(picture, options)} class="card${picture ? "" : " basics"}">`
    : `<li><div class="card">`) +
  (picture ? `<div class="card-image"><img src="${href}.jpg" alt=""></div>` : "") +
  `<div class="card-body"><h3 class="card-heading">${title}` +
  (options.iconInHeading === true
    ? `<a class="print" href="${href}/print"><img src="/icons/print.svg" alt=""></a>`
    : "") +
  `</h3>${text === undefined ? "" : `<p>${text}</p>`}` +
  (options.beforeButton === "hiddenLink" ? `<p hidden><a href="${href}/print">Print this guide</a></p>` : "") +
  (options.beforeButton === "iconLink"
    ? `<p class="save"><a href="${href}/save"><img src="/icons/save.svg" alt=""></a></p>`
    : "") +
  `<p class="button-container">${options.hiddenInButton === true ? "<span hidden>Guide reference</span>" : ""}` +
  (options.hintInButton === true ? `<span class="hint">Open: </span>` : "") +
  `<a href="${href}" class="button">${button}<span class="arrow"></span></a></p>` +
  `</div>${options.section === "direct" ? `</${cardTag(picture, options)}>` : "</div></li>"}`

/** The element of a card of `guidesHub` that stands right inside its section (`direct`): a `<div>` for the second section's where `divCards` asks, else an `<article>`. */
const cardTag = (picture: boolean, options: GuidesHubOptions) =>
  !picture && options.divCards === true ? "div" : "article"

/**
 * A section of `guidesHub`: its heading in a wrapper of its own, and its
 * cards in a grid, `grid` its class beside `band-grid`; or, `direct`, its
 * heading and cards right inside it. The second section's (`basics`) holds
 * what `note` and `besideHeading` ask for.
 */
const guideSection = (heading: string, cards: ReadonlyArray<string>, options: GuidesHubOptions, grid: string) => {
  const extras = grid === "basics" ? options : {}
  const note = `<p class="note">${guideNote}</p>`
  const badge = extras.besideHeading === "badge" ? `<span class="badge">New this month</span>` : ""
  const help = extras.besideHeading === "help"
    ? `<div class="help"><p>Tap any card below to open its guide in a new page.</p></div>`
    : ""
  if (options.section === "direct") {
    const [first, ...rest] = cards
    const between = extras.note === "between" ? note : ""
    const after = extras.note === "after" ? note : ""
    return `<section class="band"><h2>${heading}</h2>${badge}${help}${first ?? ""}${between}${
      rest.join("")
    }${after}</section>`
  }
  const [open, close] = options.section === "section"
    ? [`<section class="band">`, "</section>"]
    : options.section === "region"
    ? [`<div class="band section" role="region">`, "</div>"]
    : [`<div class="band section">`, "</div>"]
  const alternate = extras.hiddenHeading === true ? `<h2 hidden>${heading.split(" ").at(-1) ?? ""}</h2>` : ""
  return `${open}<div class="band-content"><h2>${heading}</h2>${alternate}${badge}</div>${help}` +
    `<div class="band-grid ${grid}"><div class="grid block"><ul>${cards.join("")}</ul>${
      extras.note === undefined ? "" : note
    }</div></div>${close}`
}

/**
 * A garden site's page of guides in two sections of cards of one class, as
 * a hub of topics lays them out: the first section's cards each a heading,
 * a sentence and a button, a paragraph that is one link (`guideTopics`), the
 * second section's a heading and a button only (`guideBasics`), as `options`
 * says (`GuidesHubOptions`). Readability keeps the page's introduction, both
 * headings and the first section's cards, and leaves out each card of the
 * second, whose link is too much of its text.
 */
export const guidesHub = (options: GuidesHubOptions = {}) =>
  `<!DOCTYPE html><html><head><title>Garden guides | Harbor Garden</title></head><body>
<header><nav><a href="/">Home</a></nav></header>
<main><h1>Garden guides</h1>
<p>Guides for every season, from the first trays of spring to the last leaves of autumn, written by the people who tend our own beds and answer your letters each week.</p>
${
    guideSection(
      "Explore our garden research",
      guideTopics.map(([topic, title, text]) =>
        guideCard(title, text, `/topics/${topic}`, `Explore ${topic} notes`, true, options)
      ),
      options,
      "topics"
    )
  }
${
    guideSection(
      "Start with the gardening basics",
      guideBasics.map(([slug, title, button]) =>
        guideCard(title, undefined, `/guides/${slug}`, button, false, options)
      ),
      options,
      "basics"
    )
  }
${
    options.jobsSection === true
      ? `<section class="roles"><h2>Work in the garden</h2><p>4 jobs</p><div class="role-list">${
        ["Bed keeper", "Seed clerk", "Path mender", "Glasshouse hand"].map((role, index) =>
          `<div class="role"><a href="/roles/${index + 1}">${role}</a> <span>Harbor Garden, part time</span></div>`
        ).join("")
      }</div></section>`
      : ""
  }
</main>
<footer><p>Copyright Harbor Garden.</p></footer>
</body></html>`

// Roles, employers and towns for the cards of `jobBoard`, 15 made-up jobs from them.
const jobRoles = ["Deckhand", "Harbor Pilot", "Net Mender", "Dock Clerk", "Ferry Cook"]
const jobEmployers = ["Fernvale Ferries", "North Quay Works", "Saltmarsh Co-op"]

/** The title of job `index` of `jobBoard`, or, with `repeated`, its role alone, which three jobs share. */
export const jobTitle = (index: number, repeated = false): string =>
  repeated ? jobRoles[index % jobRoles.length] ?? "" : `${jobRoles[index % jobRoles.length]} No. ${index + 1}`

// About 3,000 characters of one job's description, open beside the board's
// cards: the block Readability picks, as the cards hold no paragraph.
const jobDescription = [
  "The ferry crosses the estuary twelve times a day in summer and eight in winter, and every crossing needs two hands on deck who know the moorings, the tides and the passengers' questions as well as the skipper does.",
  "You will cast off and make fast at both slipways, keep the car deck clear and the lanes marked, and help passengers with bicycles, prams and wheelchairs up and down the ramp in every weather the coast can bring.",
  "Between crossings you will scrub the deck, coil and check the lines, top up the fuel log and the water tanks, and write down anything that needs the engineer's eye before the next tide turns against the boat.",
  "Training is paid and given on board: the first month is spent beside an experienced hand, and the sea survival, first aid and fire courses are booked for you at the college in the next town and counted as working hours.",
  "Shifts run four days on and three days off, from the first crossing at six in the morning to the last at ten at night, with a meal break ashore at the north slipway and a hot drink on board whenever the weather turns.",
  "We are a small company owned by the people who work on its boats. Profits go back into the fleet and into wages, and every hand has a vote on the timetable, the routes we run and the boats we buy or sell each year.",
  "The pay is set by the crew's own agreement and rises after one year and after three. Overtime is paid at time and a half, and the winter storm days, when the ferry cannot sail, are paid in full like any other working day.",
  "To apply, write to the skipper with a few lines about yourself and any time you have spent on the water, at sea or on a river. No forms and no certificates are needed to start, only a good head for heights and an early alarm.",
  "Interviews are held on board on a calm afternoon, with a short crossing so that you can see the work for yourself and ask the crew anything. We answer every letter within a week, and we keep the post open until it is filled."
]

/** The paragraphs of `jobDescription`, the block Readability picks. */
const descriptionParagraphs = jobDescription.map((sentence) => `<p>${sentence}</p>`).join("\n")

/**
 * The places a sign that `jobBoard` is a board stands, each one the page's
 * address can leave out, and the forms its cards and its parts can take.
 */
export interface JobBoardOptions {
  /**
   * A count of the results above the cards, as `"plain"` writes it, with its
   * number in bold, with its number and its noun each in an element of its
   * own, or as the first child of the element that holds the cards.
   */
  readonly count?: "plain" | "bold" | "spans" | "inGrid" | "inPageLinks"
  /**
   * Page links after the cards: numbered links to the board's next pages, or,
   * as `"nextByListKey"`, a "Next Page" link alone, its page's number under a
   * query key named after the list, as `?8eb5252b_page=2`.
   */
  readonly pageLinks?: "numbered" | "nextByListKey" | "hashRoute"
  /** The job opened is headed by its card's title, in an `<h2>` or the page's `<h1>`. */
  readonly openedTitle?: "h2" | "h1"
  /** The page's markup says it is an article, one work of its own (`og:type`). */
  readonly declaresArticle?: boolean
  /** The page's linked data says it is a search's results. */
  readonly declaresResults?: boolean
  /** Each card's title is its role alone, which three jobs share. */
  readonly repeatedTitles?: boolean
  /**
   * Each card a `<div>`, the first holding a short paragraph of its own,
   * which Readability keeps beside the job, or, as `"duties"`, a paragraph of
   * the job's duties that Readability keeps with the card.
   */
  readonly paragraphInCard?: boolean | "duties"
  /** An icon's link to save the job, to a place on the page, before each card's title. */
  readonly saveLinks?: boolean
  /** Each card's title links to the job's view by a hash route, `#/role/<n>`. */
  readonly hashRoutes?: boolean
  /** A longer section of related stories after the job, each a card linking to a story. */
  readonly relatedStories?: boolean
  /** The cards and the job opened side by side in one element, the job after them. */
  readonly cardsBesideOpened?: boolean
  /**
   * The job opened before the cards, holding a heading of its own above its
   * requirements, or, as `"recommendedOnly"`, headed only by "Recommended
   * qualifications" at its top.
   */
  readonly openedFirst?: boolean | "recommendedOnly"
  /** A section of its own before the board, of recommended reading. */
  readonly readingBefore?: boolean
  /** A larger row of employers' cards beside the board, and a sidebar whose heading names one employer. */
  readonly employerRow?: boolean
  /** The page's `<title>` names the job opened, alone or, as `"withSite"`, before the site's name. */
  readonly titleIsOpened?: "alone" | "withSite"
  /** A larger directory of employers before the board, its first card holding a long paragraph. */
  readonly employerDirectory?: boolean
  /** A section of 23 related vessels after the job, each a card of a long title link and a short label. */
  readonly relatedVessels?: boolean
  /** Before each card's title link, a copy of it for narrow screens, `.narrow`, which a stylesheet can hide. */
  readonly narrowTitleCopies?: boolean
  /** The first card's link with a fragment that names no route, `#//`. */
  readonly fragmentWithoutRoute?: boolean
  /**
   * The cards inside the job opened, after its description, each card's
   * content in a block of its own, a logo, a heading and the employer's link,
   * which Readability takes out of the card and leaves its element; with
   * `"notice"`, a notice of the board's own before the cards, an entry of
   * the list that is no card, a paragraph with a link in an entry whose
   * class Readability takes for a side panel's, which leaves it out; with
   * `"offices"`, the list inside the first of seven offices of a directory,
   * each office an entry whose link stands in a block of its own; with
   * `"teams"`, the list inside the first of four teams of the first office,
   * each team an entry so; with `"pictureTitle"`, the first card named only
   * by its picture link's `aria-label`, in a block of a class Readability
   * takes for share buttons; with `"officesPicture"`, the directory of
   * `"offices"` and the first card of `"pictureTitle"`, the first office's
   * title a heading beside a link that shows only an icon, in a block of a
   * class Readability takes for a side panel's, and each other card's title
   * and employer links in paragraphs of their own; with
   * `"twoBatches"`, 14 cards in two lists under one heading, the first four
   * cards and the next four each named so by its picture, with their terms,
   * the last six short cards named by their text.
   */
  readonly emptiedCards?: boolean | "notice" | "offices" | "teams" | "pictureTitle" | "officesPicture" | "twoBatches"
}

/** The notice of `jobBoard`'s list after its emptied cards (`JobBoardOptions.emptiedCards`). */
export const boardNotice = "Applications close on Friday at noon"

/** The title of team `index` of `jobBoard`'s first office around its emptied cards (`JobBoardOptions.emptiedCards`). */
export const teamTitle = (index: number): string =>
  `Apply with the waterfront operations team No. ${index + 1}, our coastal division`

/** The title of office `index` of `jobBoard`'s directory around its emptied cards (`JobBoardOptions.emptiedCards`). */
export const officeTitle = (index: number): string =>
  `Open roles at the north quay office No. ${index + 1}, for the summer season`

// The employers of `jobBoard`'s employer row, with `employerRow`.
const employerCards = Array.from(
  { length: 8 },
  (_, index) =>
    `<div class="employer-card"><a href="/employer/${index + 1}">${jobEmployers[index % jobEmployers.length]} ${
      index + 1
    }</a><p>A cooperative of the north quay that has run boats, nets and moorings on the estuary for ${
      index + 20
    } years.</p></div>`
).join("\n")

// A paragraph of a job's duties, which Readability keeps with the card that holds it.
const dutiesParagraph =
  "On weekdays the new hand checks the ropes, cleans the deck, speaks with the harbor crew and helps passengers board. On weekends the new hand checks the ramps, files the log, stocks the cabin and helps the skipper dock."

// The employers of `jobBoard`'s directory, with `employerDirectory`: each
// card shows more than a job's, and the first holds a paragraph Readability
// keeps with it.
const employerDirectory = Array.from(
  { length: 10 },
  (_, index) =>
    `<div class="firm"><a href="/firm/${index + 1}">${jobEmployers[index % jobEmployers.length]} ${
      index + 1
    }</a> <span>Boats, nets and moorings on the estuary, run by its crews for ${index + 20} years.</span>${
      index === 0 ? `<p>${dutiesParagraph}</p>` : ""
    }</div>`
).join("\n")

/** The title of vessel `index` of `jobBoard`'s related vessels (`JobBoardOptions.relatedVessels`). */
export const vesselTitle = (index: number): string =>
  `The ${
    townName(index)
  } ferry, a forty-foot wooden boat built on the north quay and refitted for the estuary crossing No. ${index + 1}`

// The cards of `jobBoard`'s related vessels, with `relatedVessels`.
const relatedVessels = Array.from(
  { length: 23 },
  (_, index) =>
    `<div class="vessel"><a href="/vessels/${index + 1}">${vesselTitle(index)}</a> <span>In service</span></div>`
).join("\n")

// The stories of `jobBoard`'s related section, with `relatedStories`.
const harborStories = Array.from(
  { length: 6 },
  (_, index) =>
    `<div class="story"><a href="/stories/${index + 1}">The north quay's ${
      jobRoles[index % jobRoles.length]?.toLowerCase()
    }s, ${
      index + 2
    } years on</a><p>A look back at how the work changed on the quay, with the people who did it and the boats they worked on through ${
      index + 3
    } winters.</p></div>`
).join("\n")

/** `jobBoard`'s four teams of its first office, the first holding `inFirst` (`JobBoardOptions.emptiedCards`). */
const teamsAround = (inFirst: string): string =>
  `<ul class="teams">${
    Array.from({ length: 4 }, (_, index) =>
      `<li class="team"><div class="team-info"><a href="/teams/team-${index + 1}">${teamTitle(index)}</a></div>${
        index === 0 ? inFirst : ""
      }</li>`).join("\n")
  }</ul>`

/**
 * A job board's page: 15 short cards, each a job's title linking to the
 * job's own page, its employer, its town and its age, with one job's long
 * description open beside them, which Readability picks; the cards together
 * show less text than the description and less than a main content needs
 * to be taken for one. Its signs of a board are `options`'.
 */
export const jobBoard = (options: JobBoardOptions = {}) => {
  const tag = options.paragraphInCard !== undefined || options.cardsBesideOpened === true || options.count === "inGrid"
    ? "div"
    : "li"
  const cards = Array.from({ length: 15 }, (_, index) => {
    const path = options.hashRoutes === true
      ? `#/role/${index + 1}`
      : `/role/${index + 1}-${jobRoles[index % jobRoles.length]?.toLowerCase().replace(" ", "-")}${
        options.fragmentWithoutRoute === true && index === 0 ? "#//" : ""
      }`
    const save = options.saveLinks === true
      ? `<a href="#save-${index + 1}" class="save" aria-label="Save this job"><svg></svg></a> `
      : ""
    const note = index !== 0 || options.paragraphInCard === undefined
      ? ""
      : options.paragraphInCard === "duties"
      ? `<p>${dutiesParagraph}</p>`
      : `<p>Urgent: the post starts on the next spring tide, and the crew would like a new hand on deck before the summer timetable begins. The hand would cast off, keep the car deck clear and help the passengers aboard.</p>`
    const narrow = options.narrowTitleCopies === true
      ? `<a class="narrow" href="${path}">${jobTitle(index, options.repeatedTitles)}</a> `
      : ""
    const pictureTitled = (options.emptiedCards === "pictureTitle" || options.emptiedCards === "officesPicture") &&
        index === 0 || options.emptiedCards === "twoBatches" && index < 8
    if (pictureTitled) {
      return `<li class="job-card">
  <div class="card-body share"><a class="card-link" href="${path}" aria-label="${jobTitle(index)}"><img src="/logos/${
        index + 1
      }.png" alt=""></a><div class="info"><span>${
        jobEmployers[index % jobEmployers.length]
      }</span> <div class="meta"><span class="town">${townName(index)}</span> <span class="age">${
        index + 1
      } days ago</span>${
        options.emptiedCards === "twoBatches"
          ? ` <span class="terms">Full time, with paid training on board</span>`
          : ""
      }</div></div></div>
</li>`
    }
    if (options.emptiedCards === "officesPicture") {
      return `<li class="job-card">
  <div class="card-body"><p><a class="card-link" href="${path}"><span class="label">${
        jobTitle(index)
      }</span></a></p><div class="logo"><img src="/logos/${index + 1}.png" alt=""></div><div class="info"><h3>${
        jobTitle(index)
      }</h3><p><a href="/firm/${index % jobEmployers.length}">${
        jobEmployers[index % jobEmployers.length]
      }</a></p><div class="meta"><span class="town">${townName(index)}</span> <span class="age">${
        index + 1
      } days ago</span></div></div></div>
</li>`
    }
    if (options.emptiedCards !== undefined && options.emptiedCards !== "twoBatches") {
      return `<li class="job-card">
  <div class="card-body"><a class="card-link" href="${path}"><span class="label">${
        jobTitle(index, options.repeatedTitles)
      }</span></a><div class="logo"><img src="/logos/${index + 1}.png" alt=""></div><div class="info"><h3>${
        jobTitle(index, options.repeatedTitles)
      }</h3><h4><a href="/firm/${index % jobEmployers.length}">${
        jobEmployers[index % jobEmployers.length]
      }</a></h4><div class="meta"><span class="town">${townName(index)}</span> <span class="age">${
        index + 1
      } days ago</span></div></div></div>
</li>`
    }
    return `<${tag} class="job-card">${save}${narrow}<a href="${path}">${
      jobTitle(index, options.repeatedTitles)
    }</a> <span class="employer">${jobEmployers[index % jobEmployers.length]}</span> <span class="town">${
      townName(index)
    }</span> <span class="age">${index + 1} days ago</span>${note}</${tag}>`
  })
  const inGrid = options.count === "inGrid" ? `<p class="summary">15 jobs on the water</p>` : ""

  const notice = options.emptiedCards === "notice"
    ? `<li class="sidebar"><p>${boardNotice}, and a ferry pass is needed for the early crossings. <a href="/rules">Read the rules for applying</a>.</p></li>\n`
    : ""
  const list = options.emptiedCards === "twoBatches"
    ? `<div class="more-jobs"><h3>More work on the water</h3><ul class="job-cards">${cards.slice(0, 4).join("\n")}</ul>
<ul class="job-cards">${cards.slice(4, 14).join("\n")}</ul></div>`
    : tag === "li" ?
    `<ul class="job-cards">${notice}${cards.join("\n")}</ul>` :
    `<div class="job-cards">${inGrid}${cards.join("\n")}</div>`
  const head = [
    options.declaresArticle === true ? `<meta property="og:type" content="article">` : "",
    options.declaresResults === true
      ? `<script type="application/ld+json">{"@context":"https://schema.org","@type":"SearchResultsPage"}</script>`
      : ""
  ].join("")
  const count = options.count === "bold"
    ? `<p class="summary"><strong>15</strong> jobs on the water</p>`
    : options.count === "spans"
    ? `<p class="summary"><span>15</span> <span>jobs on the water</span></p>`
    : options.count === "plain"
    ? `<p class="summary">15 jobs on the water</p>`
    : ""
  const pages = options.pageLinks === "numbered"
    ? `<div class="pages"><a href="?page=1">1</a> <a href="?page=2">2</a> <a href="?page=3">3</a></div>`
    : options.pageLinks === "hashRoute"
    ? `<nav class="pagination"><a href="#/harbor-work?page=2">Next page</a></nav>`
    : options.pageLinks === "nextByListKey"
    ? `<div class="pages"><a href="?8eb5252b_page=2" aria-label="Next Page" class="pagination-next">Next</a></div>`
    : options.count === "inPageLinks"
    ? `<nav class="pages"><p class="summary">Showing 1-15 of 15 jobs</p><ul class="pagination"><li class="active"><span>1</span></li></ul></nav>`
    : ""
  const heading = options.openedFirst === "recommendedOnly"
    ? `<h3>Recommended qualifications</h3>`
    : options.openedTitle === undefined
    ? `<h2>About the role</h2>`
    : `<${options.openedTitle}>${jobTitle(0)}</${options.openedTitle}>`
  const opened = `<div class="opened">${heading}
${descriptionParagraphs}${
    options.openedFirst === true ? `<h3>Recommended qualifications</h3><p>A first aid certificate.</p>` : ""
  }${
    options.emptiedCards === "offices" || options.emptiedCards === "teams" || options.emptiedCards === "officesPicture"
      ? `<ul class="offices">${
        Array.from({ length: 7 }, (_, index) =>
          `<li class="office">${
            options.emptiedCards === "officesPicture" && index === 0
              ? `<div class="office-info sidebar"><h3>${
                officeTitle(index)
              }</h3><a class="map" href="/locations/office-${index + 1}"><svg></svg></a></div>`
              : `<div class="office-info"><a href="/locations/office-${index + 1}">${officeTitle(index)}</a></div>`
          }${index === 0 ? options.emptiedCards === "teams" ? teamsAround(list) : list : ""}</li>`).join("\n")
      }</ul>`
      : options.emptiedCards !== undefined
      ? list
      : ""
  }
</div>`
  const results = options.emptiedCards !== undefined
    ? `<div class="results">${count}${pages}</div>`
    : options.cardsBesideOpened === true
    ? `${count}${cards.join("\n")}${pages}`
    : `<div class="results">
${count}
${list}
${pages}
</div>`
  const title = options.titleIsOpened === "alone"
    ? jobTitle(0)
    : options.titleIsOpened === "withSite"
    ? `${jobTitle(0)} | Quayside Work`
    : "Work on the water | Quayside Work"
  return `<!DOCTYPE html><html><head><title>${title}</title>${head}</head><body>
<header><nav><a href="/">Quayside Work</a> <a href="/employers">Employers</a> <a href="/pay">Pay</a></nav></header>
<main>${
    options.readingBefore === true
      ? `<section class="reading"><h2>Recommended reading</h2><p>Guides for the season ahead.</p></section>`
      : ""
  }<div class="board">${
    options.employerDirectory === true ? `<div class="firms"><h2>Firms on the quay</h2>${employerDirectory}</div>` : ""
  }${options.openedFirst === undefined ? `${results}\n${opened}` : `${opened}\n${results}`}
${
    options.employerRow === true
      ? `<div class="employers"><h2>Firms on the quay</h2>${employerCards}</div><div class="sidebar"><h3>${
        jobEmployers[1]
      } 2</h3><p>Hiring now.</p></div>`
      : ""
  }
${
    options.relatedStories === true
      ? `<section class="related"><h2>Related industry stories</h2>${harborStories}</section>`
      : ""
  }${
    options.relatedVessels === true
      ? `<section class="vessels"><h2>Related vessels</h2>${relatedVessels}</section>`
      : ""
  }
</div></main>
<footer><a href="/terms">Terms</a> <a href="/privacy">Privacy</a></footer>
</body></html>`
}

// The modules of `storyModules`, larger first, each of stories of its own.
const storyDesks = ["Harbor", "Weather", "Markets", "Ferries"]

/** The title of story `index` of `storyModules`' module `desk`, of `storyDesks`. */
export const moduleStory = (desk: number, index: number): string =>
  `${storyDesks[desk]} desk story ${index + 1}: ${rowStories[index % rowStories.length]}`

/**
 * A front page that opens one story, its long text, beside four modules of
 * five short stories each, each a link to a story's page of one shape: a
 * box of top stories' linked headings names one story of each of the three
 * larger modules, and the story opened is the first of the last module, the
 * smallest; no sign says the page is a board.
 */
export const storyModules = (): string => {
  const modules = storyDesks.map((desk, module) =>
    `<div class="module"><h2>${desk}</h2><div class="cards">${
      Array.from({ length: 5 }, (_, index) =>
        `<div class="card"><a href="/news/${desk.toLowerCase()}-${index + 1}">${moduleStory(module, index)}</a> <span>${
          module < 3 ? "A morning's reading from the quay, with the people who were there and what they saw." : "Today."
        }</span></div>`).join("")
    }</div></div>`
  ).join("\n")
  const top = [0, 1, 2].map((module) =>
    `<li><h3><a href="/news/${storyDesks[module]?.toLowerCase()}-2">${moduleStory(module, 1)}</a></h3></li>`
  ).join("")
  return `<!DOCTYPE html><html><head><title>Quayside News</title></head><body>
<header><nav><a href="/">Quayside News</a> <a href="/about">About</a></nav></header>
<main><div class="front"><div class="story"><h2>${moduleStory(3, 0)}</h2>
${descriptionParagraphs}
</div>
${modules}
<div class="top"><h2>Top stories</h2><ul>${top}</ul></div>
</div></main>
<footer><a href="/terms">Terms</a></footer>
</body></html>`
}

/** A sentence of `jobBoard`'s open description, which the main content holds whatever it adds. */
export const jobDescriptionLine = "every crossing needs two hands on deck"

/** How a card row beside `proseBesideCardRow`'s prose is titled, and what stands beside it. */
export type CardRow =
  /** Cards each titled by a "Learn more" button's link, one of them by a name of its own. */
  | "button"
  /** Story cards under a "Related stories" heading. */
  | "related"
  /** Story cards under a "Related stories" heading and a line of text below it. */
  | "relatedWithIntroduction"
  /** Story cards, and a heading in a section of its own elsewhere that names one of them. */
  | "headingElsewhere"
  /** Story cards, and a count of things in a short line of the prose. */
  | "countInProse"
  /** Story cards, and an empty element named a pagination beside them. */
  | "emptyPagination"
  /** Story cards, and a link to the next article beside them. */
  | "nextArticle"
  /** Story cards, and a count of results beside them that a stylesheet hides. */
  | "hiddenCount"
  /** Story cards, and a visible label beside them whose count of results a stylesheet hides. */
  | "hiddenCountInLabel"
  /** Story cards, and a visible pagination beside them whose one link a stylesheet hides. */
  | "hiddenPageLink"
  /** Story cards, and a link to the next article, numbered one more than this one's. */
  | "nextNumberedArticle"
  /** Story cards, on a page whose markup declares it an article and a collection. */
  | "articleDeclaringCollection"
  /** Story cards under a "Related stories" heading in a `<header>` with a long introduction. */
  | "relatedInHeader"
  /** Four story cards, the fourth's title link with an empty address. */
  | "emptyLink"
  /** Story cards, and an element named a pagination holding a link to the next article. */
  | "articlePagination"
  /** Story cards, and a count of results in a section of its own beside them. */
  | "countInOwnSection"
  /** Story cards, and a count of results whose number a stylesheet hides inside an element it draws. */
  | "hiddenCountRun"
  /** Story cards, and a section of four short job cards with a count of them beside the row. */
  | "jobsBesideArchive"
  /** Story cards, and a pagination's link to another article on the same numbered page. */
  | "articleOnSamePage"
  /** Four story cards, the fourth's title link with an empty address, on a page whose base is the stories' folder. */
  | "emptyLinkBesideBase"
  /** Eight cards titled "Learn more", each with a different suffix a stylesheet hides. */
  | "buttonHiddenSuffix"
  /** Story cards, and a heading in the prose whose own text a stylesheet hides beside a child naming a card. */
  | "headingPartlyHidden"
  /** Story cards, and a count of results in a section of its own inside a plain wrapper. */
  | "countInWrappedSection"
  /** Story cards under a "Related stories" heading, a row of display buttons between them. */
  | "relatedWithControls"

// The story names of `proseBesideCardRow`'s story cards.
const rowStories = ["Lanterns of the north quay", "A keeper's year", "Brass and salt", "The last wick", "Night tides"]

/**
 * A page of one long block of prose beside a row of five cards, each linking
 * to a page of one shape, as `row` says (`CardRow`): no row of them is the
 * page's content, whatever its address says.
 */
export const proseBesideCardRow = (row: CardRow) => {
  const button = row === "button"
  const fourCards = row === "emptyLink" || row === "emptyLinkBesideBase"
  const cards = Array.from(
    { length: button || row === "buttonHiddenSuffix" ? 8 : fourCards ? 4 : 5 },
    (_, index) =>
      row === "buttonHiddenSuffix"
        ? `<div class="feature"><h3>Grade ${index + 1} brass</h3><p>Sealed against salt air and spray for ${
          index + 2
        } winters.</p><p><a href="/features/${index + 1}">Learn more<span class="suffix"> about grade ${
          index + 1
        }</span></a></p></div>`
        : button
        ? `<div class="feature"><h3>Grade ${index + 1} brass</h3><p>Sealed against salt air and spray for ${
          index + 2
        } winters.</p><p><a href="/features/${index + 1}">${
          index < 5 ? "Learn more" : `See grade ${index + 1}`
        }</a></p></div>`
        : `<div class="story"><a href="${fourCards && index === 3 ? "" : `/stories/${index + 1}`}">${
          rowStories[index]
        }</a> <span>How the north quay kept its lights through ${index + 2} hard winters.</span></div>`
  )
  const heading = row === "related"
    ? `<h2>Related stories</h2>`
    : row === "relatedWithIntroduction"
    ? `<h2>Related stories</h2><p>Picked by our editors.</p>`
    : row === "relatedWithControls"
    ? `<h2>Related stories</h2><nav aria-label="Display options"><button>Grid</button><button>List</button></nav>`
    : row === "relatedInHeader"
    ? `<header><h2>Related stories</h2><p>${relatedIntroduction}</p></header>`
    : button || row === "buttonHiddenSuffix"
    ? `<h2>Why brass</h2>`
    : `<h2>From the archive</h2>`
  const beside = row === "emptyPagination"
    ? `<div class="pagination-placeholder"></div>`
    : row === "nextArticle"
    ? `<p><a rel="next" href="/lanterns/wicks">Next: trimming a wick</a></p>`
    : row === "hiddenCount"
    ? `<p class="count">5 results</p>`
    : row === "hiddenCountInLabel"
    ? `<p>Archive <span class="count">5 results</span></p>`
    : row === "hiddenPageLink"
    ? `<nav class="pagination" aria-label="Pagination">Page 1 <a class="later" href="?page=2">2</a></nav>`
    : row === "nextNumberedArticle"
    ? `<p><a rel="next" href="/lanterns/29">Next: trimming a wick</a></p>`
    : row === "articlePagination"
    ? `<nav class="post-pagination"><a href="/lanterns/29">Next: trimming a wick</a></nav><nav aria-label="Article pagination"><a href="?article=wicks">Next article</a></nav>`
    : row === "countInOwnSection"
    ? `<section><p>15 jobs</p></section>`
    : row === "countInWrappedSection"
    ? `<div><section><p>15 jobs</p></section></div>`
    : row === "articleOnSamePage"
    ? `<nav aria-label="Article pagination"><a href="?article=wicks&page=2">Next article</a></nav>`
    : row === "hiddenCountRun"
    ? `<p class="count">5 <span>results</span></p>`
    : ""
  const elsewhere = row === "headingElsewhere"
    ? `<section class="program"><h3>${rowStories[1]}</h3><p>A reading at the harbor museum.</p></section>`
    : row === "jobsBesideArchive"
    ? `<div class="roles"><p>4 jobs</p><div class="role-list">${
      quayRoles.map((role, index) =>
        `<div class="role"><a href="/roles/${index + 1}">${role}</a> <span>Quayside, part time</span></div>`
      )
        .join("")
    }</div></div>`
    : ""
  const countLine = row === "countInProse"
    ? `<p>We tried 15 products.</p>`
    : row === "headingPartlyHidden"
    ? `<h2 class="partly">Lanterns of the <span>north quay</span></h2>`
    : ""
  const head = row === "articleDeclaringCollection"
    ? `<meta property="og:type" content="article"><script type="application/ld+json">{"@context":"https://schema.org","@type":"CollectionPage"}</script>`
    : row === "emptyLinkBesideBase"
    ? `<base href="/stories/">`
    : ""
  return `<!DOCTYPE html><html><head><title>Harbor Lantern | Quayside</title>${head}</head><body>
<header><nav><a href="/">Quayside</a> <a href="/about">About</a></nav></header>
<main><div class="page"><div class="text"><h1>Harbor Lantern</h1>
${countLine}
${descriptionParagraphs}
</div>
<div class="row">${heading}<div class="cards">${cards.join("\n")}</div>${beside}</div>
${elsewhere}
</div></main>
<footer><a href="/terms">Terms</a></footer>
</body></html>`
}

// A line below `proseBesideCardRow`'s "Related stories" heading, longer than a summary line.
const relatedIntroduction =
  "Our editors read the archive each week for stories of the lamps, the keepers and the boats that worked by their light, and these are the ones that readers of this piece went on to read most often after it."

/** The roles of `proseBesideCardRow`'s short job cards (`CardRow`'s `"jobsBesideArchive"`). */
export const quayRoles = ["Lamp keeper", "Wick trimmer", "Brass polisher", "Night watch"]

/**
 * The text of a card of `proseBesideCardRow`'s row, which the main content
 * leaves out: the first card's, but for `"headingPartlyHidden"`, whose
 * prose holds the first card's title as a heading.
 */
export const cardRowText = (row: CardRow): string =>
  row === "button" || row === "buttonHiddenSuffix"
    ? "Grade 1 brass"
    : rowStories[row === "headingPartlyHidden" ? 1 : 0] ?? ""

// The short entries of `helpAnswerBesideMenu`'s menu of help pages.
const helpTopics = ["Refunds", "Delivery", "Returns", "Gift cards", "Your account", "Tickets", "Lost items", "Seasons"]

/**
 * A help page's answer, one long block of prose, beside a menu of the help
 * pages, each a short entry linking to a page of one shape: the page's
 * address names a search, and the menu is still no content of it.
 */
export const helpAnswerBesideMenu = `<!DOCTYPE html><html><head><title>Help | Quayside</title></head><body>
<header><a href="/">Quayside</a></header>
<main><div class="help"><ul class="topics">${
  helpTopics.map((topic, index) => `<li><a href="/help/${index + 1}">${topic}</a></li>`).join("")
}</ul>
<div class="answer"><h1>Refunds for a cancelled crossing</h1>
${descriptionParagraphs}
</div></div></main>
<footer><a href="/terms">Terms</a></footer>
</body></html>`

/** A help page `helpAnswerBesideMenu`'s menu names, which its answer does not. */
export const helpTopic = helpTopics[3] ?? ""

/**
 * The headlines of `storiesInModules`, in the page's order: four in its lead
 * cluster, two in each of its four topic sections, then eight in its feed.
 */
export const moduleStories = [
  "Harbor board approves the new ferry terminal",
  "Quay traders count a busier December",
  "Lighthouse museum reopens after its roof repair",
  "Fishing fleet returns early ahead of the gale",
  "Harbor index ends the week higher",
  "Salt prices ease at the quay market",
  "Night cranes run a second shift",
  "Container berth gets a deeper channel",
  "Tidal turbine passes its first winter",
  "Wind farm cable reaches the shore",
  "Bayside library extends its hours",
  "Old ropeworks becomes a market hall",
  "Ferry fares hold steady for the spring timetable",
  "Boatyard hires twelve apprentices",
  "Harbor bakery opens a second shop",
  "Pilot boats get new engines",
  "Quay lights switch to low-power lamps",
  "Ropemakers win a navy order",
  "Sea wall survey finds no new cracks",
  "Fish market moves its opening hour"
]

/** What a story's card in `storiesInModules`'s feed says below its headline, a paragraph Readability scores. */
export const moduleSummary = (index: number) =>
  `Story ${index + 1}: the harbor office, the traders and the crews met on the quay this week to settle the ` +
  `details, and the town council will read the plan again before the spring season starts in earnest.`

/** How `storiesInModules` draws its page otherwise, each a shape the cards of its template must be read right in. */
export interface StoriesInModulesOptions {
  /** Two more cards of the template, after the feed, lead to a partner site's stories. */
  readonly partnerCards?: boolean
  /** The `<main>` opens with a menu of short entries that carry the cards' class, each a link to a section. */
  readonly menuOfTemplate?: boolean
  /**
   * The topic sections' cards are `<div>`s, each its headline's link and a short label with no date, in a `<div>`
   * whose class Readability takes for one of a part beside the content, so that it keeps nothing of them but the
   * sections' headings.
   */
  readonly headlinesOnly?: boolean
  /**
   * With `headlinesOnly`, the Markets and Port sections are one: each heading followed by its two cards, every card
   * of a class Readability takes for one of a part beside the content, so that it keeps the headings and none of
   * the cards.
   */
  readonly interleavedTopics?: boolean
  /**
   * After the feed, two more cards of the template (`recommendedStories`) under a "Recommended stories" heading,
   * each in a wrapper of its own, the first with a summary.
   */
  readonly recommendedInWrappers?: boolean
  /**
   * After the feed, a card of the template that is a digest (`digestStory`): its own headline, then a list of the
   * headlines of stories 3 and 9, which cards of their own give too, in a list whose class Readability takes for one
   * of a part beside the content, so that it keeps nothing of it.
   */
  readonly digestCard?: boolean
  /** Above the cluster, a card of the template that leads to the section's own page (`sectionCard`), as its banner. */
  readonly sectionCard?: boolean
  /** After the feed, a card of the template that is a newsletter's sign-up box (`signUpCard`), with an email field. */
  readonly signUpCard?: boolean
  /**
   * After the feed, a box of the newsroom's own words (`newsroomNote`) Readability keeps, then the partner-free
   * "More" cards (`moreStories`), each a card of the template in a list whose class Readability takes for one of a
   * part beside the content, so that it keeps the box and none of the cards.
   */
  readonly noteBeforeMore?: boolean
}

/** The paragraph of the newsroom's box `storiesInModules` can draw (`StoriesInModulesOptions.noteBeforeMore`). */
export const newsroomNote = "The business desk reads every letter from the quay traders and answers the most asked " +
  "questions each Friday, from the price of berths to the hours of the fish market and the new ferry timetable."

/** The headlines of the "More" cards `storiesInModules` can draw (`StoriesInModulesOptions.noteBeforeMore`). */
export const moreStories = ["Dock workers vote on the new shift plan", "Harbor café wins the town's coffee prize"]

/** The headline of the card `storiesInModules` can draw of the section's own page (`StoriesInModulesOptions.sectionCard`). */
export const sectionCard = "Business news from the harbor and the town"

/** The headline of the sign-up box `storiesInModules` can draw (`StoriesInModulesOptions.signUpCard`). */
export const signUpCard = "Get the morning business briefing by email"

/** The headline of the digest card `storiesInModules` can draw (`StoriesInModulesOptions.digestCard`). */
export const digestStory = "The week on the waterfront in four minutes"

/** The headlines of the recommended stories `storiesInModules` can draw (`StoriesInModulesOptions.recommendedInWrappers`). */
export const recommendedStories = ["Island bus route returns for the summer", "Coast path reopens past the old fort"]

/** The headlines of the partner site's stories `storiesInModules` can draw (`StoriesInModulesOptions.partnerCards`). */
export const partnerStories = ["Inland rail line adds a night train", "Valley farms report a record harvest"]

/** A story's card of `storiesInModules`'s template, a list item, with a summary paragraph where one is given. */
const storyCard = (headline: string, href: string, variant: string, summary: string | undefined, date: number) =>
  `<li class="story-card story-card--${variant}"><div class="headline"><a href="${href}">` +
  `<span>${headline}</span></a></div>${summary === undefined ? "" : `<p class="summary">${summary}</p>`}` +
  `<time>December ${date}</time></li>`

/**
 * A card of `storiesInModules`'s template as a `<div>`, its headline's link and a short label
 * (`StoriesInModulesOptions.headlinesOnly`), with the classes `more` names besides its own.
 */
const labeledStoryCard = (index: number, more = "") =>
  `<div class="story-card story-card--simple${more}"><div class="headline"><a href="/stories/${index + 1}">` +
  `<span>${moduleStories[index] ?? ""}</span></a></div><span class="label">Business desk</span></div>`

/** The story of `moduleStories` at `index` as a card of `storiesInModules`'s template (`storyCard`), with its summary where asked. */
const templateStory = (index: number, variant: string, summary: boolean) =>
  storyCard(
    moduleStories[index] ?? "",
    `/stories/${index + 1}`,
    variant,
    summary ? moduleSummary(index) : undefined,
    index + 1
  )

/**
 * A business section's front page, whose stories share one card template
 * (`story-card`, its headline's link in a `div.headline`) across its
 * modules (`moduleStories`): a lead cluster of four, four topic sections of
 * two, each module a `<section>` of its own with its own list, and a feed
 * of eight whose cards each hold a summary paragraph (`moduleSummary`), so
 * that only the feed is long enough to be a listing, and Readability picks
 * it, while the cluster and the pairs are too few or too short to be one.
 * `options` draws it otherwise (`StoriesInModulesOptions`).
 */
export const storiesInModules = (options: StoriesInModulesOptions = {}) => {
  const topics = ["Markets", "Port", "Energy", "Towns"]
  const menu = options.menuOfTemplate === true
    ? `<ul class="sections">${
      topics.map((topic) =>
        `<li class="story-card"><div class="headline"><a href="/${topic.toLowerCase()}"><span>${topic}</span></a></div></li>`
      ).join("")
    }</ul>`
    : ""
  const partners = options.partnerCards === true
    ? `<section class="partners"><ul class="partner-list">${
      partnerStories.map((headline, index) =>
        storyCard(headline, `https://partner.example.net/stories/${index + 1}`, "partner", undefined, index + 1)
      ).join("")
    }</ul></section>`
    : ""
  const recommended = options.recommendedInWrappers === true
    ? `<section class="more"><h2>Recommended stories</h2>${
      recommendedStories.map((headline, index) =>
        `<div class="more-slot"><ul class="more-list">${
          storyCard(
            headline,
            `/stories/${21 + index}`,
            "more",
            index === 0 ? moduleSummary(20) : undefined,
            21 + index
          )
        }</ul></div>`
      ).join("")
    }</section>`
    : ""
  return `<!DOCTYPE html><html><head><title>Business | Harbor Town Post</title></head><body>
<header><a href="/">Harbor Town Post</a></header>
<main>${menu}<h1>Business</h1>${
    options.sectionCard === true
      ? `<div class="story-card story-card--banner"><div class="headline"><a href="/business"><span>${sectionCard}` +
        `</span></a></div><p>Markets, the port, the energy firms and the shops of the town, every day.</p></div>`
      : ""
  }
<section class="cluster"><ul class="cluster-list">${
    [0, 1, 2, 3].map((index) => templateStory(index, index === 0 ? "hero" : "simple", false)).join("")
  }</ul></section>
${
    options.headlinesOnly === true && options.interleavedTopics === true
      ? `<section class="topic">${
        topics.slice(0, 2).map((topic, topicIndex) =>
          `<h2>${topic}</h2>${
            [0, 1].map((each) => labeledStoryCard(4 + topicIndex * 2 + each, " extra-story")).join("")
          }`
        ).join("")
      }</section>\n`
      : ""
  }${
    topics.map((topic, topicIndex) =>
      options.headlinesOnly === true && options.interleavedTopics === true && topicIndex < 2
        ? ""
        : options.headlinesOnly === true
        ? `<section class="topic"><h2>${topic}</h2><div class="extra-stories">${
          [0, 1].map((each) => labeledStoryCard(4 + topicIndex * 2 + each)).join("")
        }</div></section>`
        : `<section class="topic"><h2>${topic}</h2><ul class="pair">${
          [0, 1].map((each) => templateStory(4 + topicIndex * 2 + each, "simple", false)).join("")
        }</ul></section>`
    ).join("\n")
  }
<section class="feed"><h2>Latest</h2><ul class="feed-list">${
    [12, 13, 14, 15, 16, 17, 18, 19].map((index) => templateStory(index, "feed", true)).join("")
  }</ul></section>
${partners}
${recommended}
${
    options.noteBeforeMore === true
      ? `<section class="desk"><h2>From the desk</h2><p>${newsroomNote}</p></section>` +
        `<section class="more-stories"><ul class="extra-stories">${
          moreStories.map((headline, index) =>
            storyCard(headline, `/stories/${23 + index}`, "simple", undefined, 23 + index)
          ).join("")
        }</ul></section>`
      : ""
  }
${
    options.signUpCard === true
      ? `<section class="signup"><div class="story-card story-card--signup"><div class="headline"><a href="/newsletter">` +
        `<span>${signUpCard}</span></a></div><form><label>Email <input type="email" name="email"></label>` +
        `<button type="submit">Sign up</button></form></div></section>`
      : ""
  }
${
    options.digestCard === true
      ? `<section class="digest"><ul class="digest-list extra-stories"><li class="story-card story-card--digest">` +
        `<div class="headline"><a href="/stories/21"><span>${digestStory}</span></a></div><ul class="digest-items">${
          [2, 8].map((index) => `<li><a href="/stories/${index + 1}">${moduleStories[index] ?? ""}</a></li>`).join("")
        }</ul><time>December 21</time></li></ul></section>`
      : ""
  }
</main>
<footer><a href="/terms">Terms</a></footer>
</body></html>`
}

/** The laptops `laptopsWithSponsored` lists, in the page's order; those at `sponsoredLaptops` are sponsored. */
export const gridLaptops = [
  "Harbor Book 14 Laptop",
  "Quay Air 13 Laptop",
  "Mooring Pro 16 Laptop",
  "Beacon Slim 15 Laptop",
  "Tidewater Go 12 Laptop",
  "Keel Studio 14 Laptop",
  "Anchor Flex 13 Laptop",
  "Breakwater Max 17 Laptop",
  "Gull Lite 14 Laptop",
  "Pier Duo 13 Laptop",
  "Buoy One 15 Laptop",
  "Compass Edge 16 Laptop"
]

/** The places among `gridLaptops` of the sponsored ones. */
export const sponsoredLaptops: ReadonlyArray<number> = [0, 5, 10]

/**
 * A store's page of laptops, a grid of twelve product cards
 * (`gridLaptops`), each a picture's link, a name's link, a price, a rating
 * and four short features: the grid's items are list items of the class
 * `product-item`, while the sponsored ones (`sponsoredLaptops`) are the
 * same card, a `<div>` of that class with a "Sponsored" line, in a list
 * item of another class and a wrapper of their own; a panel of filters
 * stands beside the grid.
 */
export const laptopsWithSponsored = () => {
  const body = (index: number, sponsored: boolean) =>
    `<div class="sku"><div class="sku-image"><a href="/laptops/${index + 1}"><img alt="" src="/pictures/${
      index + 1
    }.jpg"></a></div><div class="sku-body">${sponsored ? `<div class="sponsored">Sponsored</div>` : ""}` +
    `<div class="sku-title"><h3><a href="/laptops/${index + 1}">${gridLaptops[index] ?? ""}</a></h3></div>` +
    `<div class="price">$${499 + index * 50}.99</div><div class="rating">Rated 4.${index % 10} out of 5 stars (${
      40 + index
    } reviews)</div><ul class="specs"><li>16 GB memory</li><li>512 GB storage</li><li>14 hour battery</li>` +
    `<li>Backlit keyboard</li></ul></div></div>`
  const cards = gridLaptops.map((_, index) =>
    sponsoredLaptops.includes(index)
      ? `<li class="sponsored-slot"><div class="sponsored-wrap"><div class="product-item grid-view">${
        body(index, true)
      }</div></div></li>`
      : `<li class="product-item grid-view">${body(index, false)}</li>`
  )
  const filters = ["Brand", "Price", "Screen size", "Memory", "Storage", "Battery life"]
  return `<!DOCTYPE html><html><head><title>Laptops | Harbor Electronics</title></head><body>
<header><a href="/">Harbor Electronics</a></header>
<main><h1>Laptops</h1>
<div class="results-page"><aside class="filters"><h2>Filters</h2>${
    filters.map((filter) => `<fieldset><legend>${filter}</legend><label><input type="checkbox"> Any</label></fieldset>`)
      .join("")
  }</aside>
<div class="results"><p class="count">12 results</p><ul class="grid">${cards.join("")}</ul></div></div>
</main>
<footer><a href="/terms">Terms</a></footer>
</body></html>`
}

/** What the box of `storiesInBoxes` says after its three stories. */
export const boxNote = "Picked for the weekend by the night desk"

/** The headline `storiesInBoxes` gives its story `number`. */
export const boxedHeadline = (number: number) => `Headline of story number ${number}`

/** A story of `storiesInBoxes`, its `<article>`. */
const boxedStory = (number: number) =>
  `<article class="entry"><figure><a href="/stories/${number}"><img alt="" src="/pictures/${number}.jpg"></a>` +
  `</figure><h2 class="entry__title"><a href="/stories/${number}">${boxedHeadline(number)}</a></h2>` +
  `<p>Story ${number}: the harbor office, the traders and the crews met on the quay this week to settle the ` +
  `details, and the town council will read the plan again before the spring season starts.</p>` +
  `<em class="entry__author">Writer ${number}</em></article>`

/**
 * A news front whose stories are `<article>`s of one template, each its
 * picture's link, its headline's link in an `<h2>`, a summary and its
 * writer: an opening module of eight, each in a `<div class="block__item">`
 * of its own, a feed of eight, and between them a box, a `block__item` that
 * holds stories 2, 3 and 4 and then `boxNote`, in a section whose class
 * Readability takes for one of a part beside the content, so that it keeps
 * nothing of it. The box is a card of the opening module's template, and each
 * of its stories a card of the feed's. With `regional`, a "Regional reporting"
 * section stands before the feed, its heading followed by story 20 in a
 * `block__item` of its own, a card of the opening module's template, then
 * story 21's bare `<article>`, a card of the feed's, both in an element whose
 * class Readability takes for one of a part beside the content, so that it
 * keeps the heading and neither story.
 */
export const storiesInBoxes = (options: { readonly regional?: boolean } = {}) =>
  `<!DOCTYPE html><html><head><title>News | Harbor Town Post</title></head><body><main><h1>News</h1>
<div class="page">
<section class="opening"><div class="block__items">${
    [1, 5, 6, 7, 8, 9, 10, 11].map((number) => `<div class="block__item">${boxedStory(number)}</div>`).join("")
  }</div></section>
<section class="more extra-stories"><div class="block__item">${
    [2, 3, 4].map(boxedStory).join("")
  }<p class="box-note">${boxNote}</p></div></section>
${
    options.regional === true
      ? `<section class="regional"><h2>Regional reporting</h2><div class="extra-stories">` +
        `<div class="block__item">${boxedStory(20)}</div>${boxedStory(21)}</div></section>`
      : ""
  }
<section class="feed"><div class="feed-list">${
    [12, 13, 14, 15, 16, 17, 18, 19].map(boxedStory).join("")
  }</div></section>
</div></main></body></html>`

/** The campsites `campsitesWithBoxes` ranks, each its own page's link. */
export const rankedCampsites = [
  "Pine Hollow",
  "Cedar Bluff",
  "Fern Meadow",
  "Otter Bend",
  "Heron Point",
  "Birch Landing",
  "Moss Creek",
  "Willow Flats",
  "Aspen Ridge",
  "Larch Cove",
  "Rowan Glade",
  "Elm Shore",
  "Alder Spring",
  "Juniper Rise",
  "Hazel Dell",
  "Spruce Hollow"
]

/** The campsites of the box of reservation cards between `campsitesWithBoxes`' entries. */
export const bookableCampsites = [
  "Quarry Pool",
  "Lantern Field",
  "Kestrel Camp",
  "Bracken Farm",
  "Tarn Edge",
  "Thistle Down"
]

/** The walks and the dishes of the two boxes that lead elsewhere among `campsitesWithBoxes`' entries. */
export const campsiteWalks = ["Dawn Lake Walk", "Ridge Supper Hike", "Mill Trail Tour", "Old Quarry Stroll"]
export const campsiteDishes = ["Smoked Trout", "Camp Bread", "Berry Pie", "Bean Stew"]

/** How `campsitesWithBoxes` draws its box of reservation cards. */
export interface CampsitesOptions {
  /** The box opens with a paragraph of several lines in place of its short label. */
  readonly introInBox?: boolean
  /** Each card of the box shows only its campsite's link, as a contents' entry. */
  readonly linksOnly?: boolean
  /**
   * Each card of the box is titled by its count of reviews alone, its campsite's name a picture's text: the count
   * as a number, `0` to `5` (`true`, `"number"`), a number of three digits, `120` to `125` (`"large"`), or with its
   * noun, `120 reviews` (`"reviews"`), or as a short count, `1.2K reviews` and `120+ reviews` in turn (`"short"`).
   */
  readonly countTitles?: boolean | "number" | "large" | "reviews" | "short"
  /** The box's label in place of `Book a pitch`. */
  readonly label?: string
  /** The label is a text of its own beside the `See all` link, in no element of its own. */
  readonly labelBare?: boolean
  /** Each card's `Reserve` link carries a tracking query, `?utm_source=reservation`. */
  readonly trackedReserve?: boolean
  /** Each card holds, last, a link to another campsite, of the class `elsewhere`, which a page may draw nothing of. */
  readonly otherLink?: boolean
  /** The box stands right before the ranked list's wrapper, in the same `<main>`, not among its entries. */
  readonly boxBefore?: boolean
  /** The box stands right after the ranked list's wrapper, in the same `<main>`, not among its entries. */
  readonly boxAfter?: boolean
  /**
   * The box's label, `Book a pitch`, in a span of its own, at the end of the first entry's sentence (`true`,
   * `"first"`), or of the sixth's, right before the box (`"sixth"`).
   */
  readonly labelInEntry?: boolean | "first" | "sixth"
  /** The box's head holds this many more action links beside `See all`, as `Manage`. */
  readonly moreActions?: number
  /** The texts of the box's head's action links, in place of `See all` and the `Manage` links. */
  readonly actions?: ReadonlyArray<string>
  /**
   * Each card opens with a link of the class `lead`, which a page may draw nothing of: to another kind of page, a
   * comparison (`"compare"`), or to a part of the campsite's own page (`"fragment"`).
   */
  readonly leadLink?: "compare" | "fragment"
  /** Each card's title link and its `Reserve` link carry tracking queries of different values. */
  readonly trackedBoth?: boolean
  /**
   * Each card's title link leads to the list of all campsites, `Site_Review-g10.html`, and its other links to two
   * campsites by their ids, its own and another's: as `?id=2001` (`true`), or as `?ref=P-2001` (`"ref"`).
   */
  readonly byIds?: boolean | "ref"
  /**
   * Each card's links carry one query, `?id=2001&area=East%20Bay`, and its `Reserve` link a tracking key after it,
   * `&utm_source=reserve` (`true`), or the same keys in another order, `?area=East%20Bay&id=2001&utm_source=reserve`
   * (`"reordered"`).
   */
  readonly areaQuery?: boolean | "reordered"
  /**
   * The box's label is a link, `/recommendations` (`"link"`), or a link inside an `<h2>`, with each card's title link
   * inside an `<h2>` too (`"heading"`).
   */
  readonly labelLinked?: "link" | "heading"
  /** The box's label stands in a `<div>` of its own, and this line in a second one after it, before `See all`. */
  readonly subtitle?: string
  /** The box's `See all` is a `<button>`, not a link. */
  readonly actionButton?: boolean
  /** The box holds its first card alone. */
  readonly oneCard?: boolean
  /** The box opens with a short paragraph, `These pitches open next month.`, beside `See all`. */
  readonly shortIntro?: boolean
  /**
   * The label's words are written with markup inside its span: `Book` in a `<strong>` (`"strong"`), a `<br>` between
   * `a` and `pitch` (`"break"`), an `Extra ` run in a span of the class `extra` before them (`"extra"`), `Book` and
   * `a pitch` in two elements with a space between them (`"spaced"`), each word in an element of its own with a space
   * between each two (`"spacedEach"`), or `Book<br>able pitches`, a `<br>` inside a word (`"breakInWord"`).
   */
  readonly labelMarkup?: "strong" | "break" | "extra" | "spaced" | "spacedEach" | "breakInWord"
}

/** A campsite's own page, `Site_Review-g10-d<id>-Reviews-<name>.html`: its kind and numbers, then its name. */
export const campsitePageOf = (id: number, name: string) =>
  `https://example.com/Site_Review-g10-d${id}-Reviews-${name.replaceAll(" ", "_")}.html`

/** The `index`th entry of `campsitesWithBoxes`' ranked list, of the campsite `name`. */
const campsiteEntryOf = (name: string, index: number, labelInEntry: boolean) =>
  `<div class="entry"><div class="site-row"><div class="site-name"><a href="${
    campsitePageOf(1001 + index, name)
  }">${name}</a></div>` +
  `<span class="score">4.${9 - (index % 9)}</span> <a href="${campsitePageOf(1001 + index, name)}#reviews">(${
    120 + index * 13
  } reviews)</a>` +
  `<p class="note">A quiet pitch by the water with shade by noon, a tap, and a path to the shore.${
    labelInEntry ? " <span>Book a pitch</span>" : ""
  }</p></div></div>`

/**
 * A ranked list of 16 campsites, each entry a block of the class `entry` holding its
 * name's link to its own page (`campsitePageOf`), its score, its reviews' link
 * and a sentence, inside a page's `<main>` under its heading and an
 * introduction; among the entries, three boxes of cards of other designs, too
 * short to be listings of their own: after the sixth, a box labelled `Book a
 * pitch` with a `See all` link, of six cards that lead to campsites' own pages
 * (`bookableCampsites`), each its name's link, a score, a line on the
 * pitch and its price, and a `Reserve` link;
 * after the tenth, a box of guided walks whose cards lead to tours' pages; and
 * after the twelfth, a box of dishes whose cards lead to a search of the
 * campsites by a dish. `options` draws the reservation box otherwise.
 */
export const campsitesWithBoxes = (options: CampsitesOptions = {}) => {
  const bookable = bookableCampsites.map((name, index) => {
    const page = campsitePageOf(2001 + index, name)
    if (options.linksOnly === true) return `<div class="mini"><a href="${page}">${name}</a></div>`
    if (options.countTitles !== undefined && options.countTitles !== false) {
      const count = options.countTitles === "large"
        ? `${120 + index}`
        : options.countTitles === "reviews"
        ? `${120 + index} reviews`
        : options.countTitles === "short"
        ? (index % 2 === 0 ? `1.${index + 1}K reviews` : `${120 + index}+ reviews`)
        : `${index}`
      return `<div class="mini"><a href="${page}">${count}</a><img src="/images/site-${index}.jpg" alt="${name}">` +
        `<span>4.${8 - index}</span></div>`
    }
    if (options.byIds !== undefined && options.byIds !== false) {
      const list = "https://example.com/Site_Review-g10.html"
      const idOf = (id: number) => options.byIds === "ref" ? `ref=P-${id}` : `id=${id}`
      return `<div class="mini"><a href="${list}">${name}</a><span>4.${8 - index}</span>` +
        `<span>Lakeside, open all year, ${18 + index} dollars a night</span>` +
        ` <a href="${list}?${idOf(2001 + index)}">Reserve</a> <a href="${list}?${idOf(9999)}">Nearby</a></div>`
    }
    const lead = options.leadLink === "compare"
      ? `<a class="lead" href="https://example.com/Compare?sites=${2001 + index}">Compare</a> `
      : options.leadLink === "fragment"
      ? `<a class="lead" href="${page}#availability">Check availability</a> `
      : ""
    const query = options.areaQuery === undefined || options.areaQuery === false
      ? ""
      : `?id=${2001 + index}&area=East%20Bay`
    const title = options.trackedBoth === true ? `${page}?utm_source=list` : `${page}${query}`
    const reserve = options.trackedReserve === true || options.trackedBoth === true
      ? `${page}?utm_source=reservation`
      : options.areaQuery === "reordered"
      ? `${page}?area=East%20Bay&id=${2001 + index}&utm_source=reserve`
      : options.areaQuery === true
      ? `${page}${query}&utm_source=reserve`
      : page
    const other = options.otherLink === true
      ? ` <a class="elsewhere" href="${campsitePageOf(2101 + index, `${name} North`)}">${name} North</a>`
      : ""
    const titleLink = options.labelLinked === "heading"
      ? `<h2><a href="${title}">${name}</a></h2>`
      : `<a href="${title}">${name}</a>`
    return `<div class="mini">${lead}${titleLink}<span>4.${8 - index}</span>` +
      ` <a href="${page}${query}#reviews">(${60 + index} reviews)</a><span>Lakeside, open all year, ${
        18 + index
      } dollars a night</span>` +
      ` <a href="${reserve}">Reserve</a>${other}</div>`
  })
  const words = options.labelMarkup === "strong"
    ? "<strong>Book</strong> a pitch"
    : options.labelMarkup === "break"
    ? "Book a<br>pitch"
    : options.labelMarkup === "extra"
    ? "<span class=\"extra\">Extra </span>Book a pitch"
    : options.labelMarkup === "spaced"
    ? "<strong>Book</strong> <em>a pitch</em>"
    : options.labelMarkup === "spacedEach"
    ? "<strong>Book</strong> <em>a</em> <b>pitch</b>"
    : options.labelMarkup === "breakInWord"
    ? "Book<br>able pitches"
    : undefined
  const label = options.label ?? "Book a pitch"
  const actions = options.actionButton === true
    ? "<button>See all</button>"
    : options.actions === undefined
    ? `<a href="https://example.com/book">See all</a>${
      Array.from(
        { length: options.moreActions ?? 0 },
        (_, at) => ` <a href="https://example.com/manage/${at}">Manage</a>`
      )
        .join("")
    }`
    : options.actions.map((text, at) => `<a href="https://example.com/action/${at}">${text}</a>`).join(" ")
  const head = options.shortIntro === true
    ? `<div class="box-head"><p>These pitches open next month.</p>${actions}</div>`
    : words !== undefined
    ? `<div class="box-head"><span>${words}</span>${actions}</div>`
    : options.introInBox === true
    ? `<div class="box-head"><p>Pitches open this weekend across the lakes, from wooded hollows to open meadows, ` +
      `each with water close by and room for a tent and a car; book ahead in the summer months.</p></div>`
    : options.labelBare === true
    ? `<div class="box-head">${label}${actions}</div>`
    : options.labelLinked === "link"
    ? `<div class="box-head"><a href="https://example.com/recommendations">${label}</a>${actions}</div>`
    : options.labelLinked === "heading"
    ? `<div class="box-head"><h2><a href="https://example.com/recommendations">${label}</a></h2>${actions}</div>`
    : options.subtitle !== undefined
    ? `<div class="box-head"><div>${label}</div><div>${options.subtitle}</div>${actions}</div>`
    : `<div class="box-head"><span>${label}</span>${actions}</div>`
  const box = `<div class="box">${head}<div class="box-cards"><div class="box-row">${
    (options.oneCard === true ? bookable.slice(0, 1) : bookable).join("")
  }</div></div></div>`
  const walks = `<div class="box"><div class="box-head"><span>Guided walks</span></div><div class="box-cards">${
    campsiteWalks.map((walk, index) =>
      `<div class="tour"><a href="https://example.com/Tour_Review-g10-d${3001 + index}-${
        walk.replaceAll(" ", "_")
      }.html">${walk}</a><span>From $${20 + index}</span></div>`
    ).join("")
  }</div></div>`
  const dishes = `<div class="box"><div class="box-head"><span>Dishes to try</span></div><div class="box-cards">${
    campsiteDishes.map((dish, index) =>
      `<div class="dish"><a href="https://example.com/Sites-g10-zfd${4001 + index}-${
        dish.replaceAll(" ", "_")
      }.html">${dish}</a><span>Near ${2 + index} sites</span></div>`
    ).join("")
  }</div></div>`
  const beforeList = options.boxBefore === true
  const afterList = options.boxAfter === true
  const entries = rankedCampsites.flatMap((name, index) => [
    campsiteEntryOf(
      name,
      index,
      (options.labelInEntry === true || options.labelInEntry === "first") && index === 0 ||
        options.labelInEntry === "sixth" && index === 5
    ),
    ...(index === 5 && !beforeList && !afterList ? [box] : index === 9 ? [walks] : index === 11 ? [dishes] : [])
  ])
  return `<!DOCTYPE html><html><head><title>Campsites near Harbor Lake | Pitchbook</title></head><body>
<header><nav><a href="/">Home</a> <a href="/lakes">Lakes</a></nav></header>
<main><h1>Campsites near Harbor Lake</h1>
<p>Campsites ranked by their guests' scores and reviews, from wooded hollows to open shores around the lake.</p>
${beforeList ? box : ""}<div class="results">${entries.join("")}</div>${afterList ? box : ""}</main>
<footer>Copyright Pitchbook.</footer>
</body></html>`
}
