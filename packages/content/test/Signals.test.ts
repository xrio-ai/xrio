// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import type { ResolvedMode } from "xrio-contract"
import * as Content from "../src/Content.ts"
import { refreshDelayOf } from "../src/Signals.ts"
import * as Pages from "./Pages.ts"

const inspect = (html: string, mode: ResolvedMode = "headless", options: { readonly scriptsRan?: boolean } = {}) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return (yield* Effect.scoped(content.inspect({ html, url: "https://example.com/page" }, { mode, ...options })))
      .signals
  }).pipe(Effect.provide(Content.layer))

/** Whether a page titled `title` names signing in, as `PageSignals.titleNamesSignIn` reads it. */
const titleNamesSignIn = (title: string) =>
  inspect(`<head><title>${title}</title></head><body><p>Hello.</p></body>`).pipe(
    Effect.map((signals) => signals.titleNamesSignIn)
  )

/** `text` in upper case, in lower case, or as written. */
const casedAs = (letterCase: "upper" | "lower" | "as written", text: string) =>
  letterCase === "upper" ? text.toUpperCase() : letterCase === "lower" ? text.toLowerCase() : text

/** A paragraph of a page's own text, longer than a page that shows only its frame shows beside it. */
const paragraph = "Rivers carry water from the hills to the sea, and towns grew up where people could cross them. " +
  "Old stone bridges still stand at many of those crossings, and some carry traffic every day. " +
  "Ferries still cross where the rivers grew too wide to bridge."

/**
 * A page whose header, menus and footer, its frame, are drawn around `content`: a site's name, a menu of
 * eight links and a search, and a footer with its links and notice.
 */
const framed = (content: string) =>
  `<body><header><a href="/">Shop</a><nav>${
    Array.from({ length: 8 }, (_, index) => `<a href="/section-${index}">Section ${index}</a>`).join("")
  }</nav><form><input name="q" placeholder="Search"></form></header>${content}<footer><a href="/help">Help</a>` +
  `<a href="/terms">Terms</a><p>© 2026 Shop. All rights reserved.</p></footer></body>`

/** A search for a town, picked in `select`'s options, inside the shop's frame (`framed`). */
const townSearch = (select: string) =>
  framed(`<main><form><select name="to">${select}</select><button>Search</button></form></main>`)

/**
 * An app's shell whose header holds a menu longer than the 200 characters a page may show beside its frame, and
 * `inHeader` after it.
 */
const shellWithLongMenu = (inHeader: string) =>
  `<body><header><a href="/">Shop</a><nav>${
    Array.from({ length: 30 }, (_, index) => `<a href="/section-${index}">Section ${index}</a>`).join("")
  }</nav>${inHeader}</header><div id="app"></div></body>`

/** A page that refreshes with the given `content`. */
const refreshingPage = (content: string) =>
  `<head><meta http-equiv="Refresh" content="${content}"></head><body>Wait.</body>`

describe("Content.inspect", () => {
  it.effect("counts the words a page shows, not its scripts, styles or no-script fallback", () =>
    Effect.gen(function*() {
      const page = `<head><style>p { color: red }</style></head><body><p>One two three.</p>
<script>var hidden = "four five"</script><noscript>Enable JavaScript</noscript><div hidden>six</div></body>`
      // Hidden content counts: it is on the page, and may be opened.
      assert.deepStrictEqual(yield* inspect(page), {
        words: 4,
        characters: 18,
        captcha: false,
        refreshAfter: undefined,
        passwordField: false,
        form: false,
        links: 0,
        namesACheck: false,
        namesAProtection: false,
        suspectsABot: false,
        namesARefusal: false,
        titleRefusesAccess: false,
        titleNamesSignIn: false,
        playsMedia: false,
        statesItIsForbidden: false,
        namesAnError: false,
        onlyAFrame: false,
        // A page this short shows no more than a frame would.
        frameOnly: true,
        asksToContinue: false
      })
    }))

  it.effect("counts no words in a <noscript> in the page's <head>, which keeps its text there", () =>
    Effect.gen(function*() {
      // Parsed without scripting, such text would close the head and go into the body.
      const page = `<head><noscript>Please turn on JavaScript to continue.</noscript></head><body></body>`
      assert.strictEqual((yield* inspect(page)).words, 0)
    }))

  it.effect("counts no words in the rest of a <head> after a <noscript> image there", () =>
    Effect.gen(function*() {
      // Parsed without scripting, the image would end the head, and the title
      // after it would go into the body with it.
      const page = `<head><noscript><img src="https://example.com/pixel.gif"></noscript><title>Welcome</title></head>`
      assert.strictEqual((yield* inspect(page)).words, 0)
    }))

  it.effect("reads no refresh from a <noscript> in the <head> after a title there", () =>
    Effect.gen(function*() {
      // Parsed without scripting, the title would end the `<noscript>`, and the
      // refresh after it would stay in the head, outside it.
      const page = `<head><noscript><title>Redirecting</title>
<meta http-equiv="refresh" content="0; url=/enable-javascript"></noscript></head><body></body>`
      assert.strictEqual((yield* inspect(page)).refreshAfter, undefined)
    }))

  it.effect("reads escaped markup in a <title> or <textarea> as text on a page with a shadow root", () =>
    Effect.gen(function*() {
      const page = `<head><title>&lt;/title&gt;&lt;meta http-equiv="refresh" content="0"&gt;</title></head>` +
        `<body><x-form><template shadowrootmode="open"><slot></slot></template>Sign in</x-form>` +
        `<textarea>&lt;/textarea&gt;&lt;input type="password" class="captcha"&gt;</textarea></body>`
      const signals = yield* inspect(page)
      assert.isUndefined(signals.refreshAfter)
      assert.isFalse(signals.passwordField)
      assert.isFalse(signals.captcha)
    }))

  it.effect("reads nothing from a host's children that only an SVG or MathML <slot> asks for", () =>
    Effect.gen(function*() {
      // A browser assigns nothing to an SVG or MathML `<slot>`, so the host's
      // children are not shown. Put in an SVG one's place, they would sit
      // inside SVG, where a script's or a style's text reads back as markup.
      for (
        const page of [
          `<x-icon><template shadowrootmode="open"><svg><slot></slot></svg></template>` +
          `<script>var s = '<meta http-equiv="refresh" content="0">'</script></x-icon>`,
          `<x-icon><template shadowrootmode="open"><svg><slot></slot></svg></template>` +
          `<math><mi><style></svg><meta http-equiv="refresh" content="0"></style></mi></math></x-icon>`
        ]
      ) {
        assert.isUndefined((yield* inspect(page)).refreshAfter, page)
      }
      const mathMlSlot = `<x-icon><template shadowrootmode="open"><math><slot></slot></math></template>` +
        `<p>Words no browser shows</p></x-icon>`
      assert.strictEqual((yield* inspect(mathMlSlot)).words, 0)
    }))

  it.effect("counts the words after a <noscript> left with an element open in it", () =>
    Effect.gen(function*() {
      // Parsed without scripting, the open `<div>` would keep `</noscript>`
      // from ending it, and the rest of the page would go inside.
      const page = `<body><noscript><div>Please turn on JavaScript.</noscript><p>Welcome to the shop.</p></body>`
      assert.strictEqual((yield* inspect(page)).words, 4)
    }))

  it.effect("counts no words in a <noscript> whose element would end the paragraph around it", () =>
    Effect.gen(function*() {
      // Parsed without scripting, the `<div>` would close the `<p>`, and the
      // `<noscript>` with it, and stay in the body.
      const page = `<body><p>Read on.<noscript><div>Please turn on JavaScript.</div></noscript></p></body>`
      assert.strictEqual((yield* inspect(page)).words, 2)
    }))

  it.effect("counts no words in a title the parse puts in the body after an element a script put in the head before it", () =>
    Effect.gen(function*() {
      // A browser keeps a frame a script put in the head there, before the title, and draws no text. Parsed again,
      // the frame ends the head, and the title after it goes into the body.
      const shell = `<head><iframe hidden></iframe><title>Book a Room | Harbour Hotels</title></head><body></body>`
      const signals = yield* inspect(shell)
      assert.deepStrictEqual([signals.words, signals.characters], [0, "Book a Room | Harbour Hotels".length])
      // Nor a title the page put in its body itself, nor what names a drawing, which a browser draws no more.
      const page = `<body><title>Rivers</title><p>Rivers run to the sea.</p>` +
        `<svg><title>Map of rivers</title><desc>A map of the rivers of Europe</desc></svg></body>`
      assert.strictEqual((yield* inspect(page)).words, 5)
    }))

  it.effect("counts the words of the titles a feed's entries hold, which a browser shows, read as HTML", () =>
    Effect.gen(function*() {
      // Read as HTML, a feed's `<title>`s are HTML's inside its elements, each that element's own, and Markdown and
      // text keep them.
      const feed = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Coastal Notes</title>
<entry><title>How tides work</title><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">` +
        `<p>The Moon pulls on the oceans.</p></div></content></entry></feed>`
      for (const mode of ["http", "headless"] as const) {
        assert.strictEqual((yield* inspect(feed, mode)).words, 11, mode)
      }
    }))

  it.effect("counts the characters of the text a page shows, its title included, each run of white space as one", () =>
    Effect.gen(function*() {
      // Not its scripts, no-script fallback or other text in its head; text in blocks side by side is not run together.
      const page = `<head><title> Rivers </title><noframes>${"Fallback ".repeat(65)}</noframes></head>
<body>
  <h1>  Rivers </h1><p>run&nbsp;to\tthe sea.</p><script>var more = "text"</script><noscript>Turn it on</noscript>
</body>`
      assert.strictEqual((yield* inspect(page)).characters, "Rivers Rivers run to the sea.".length)
      assert.strictEqual((yield* inspect(`<body> \n </body>`)).characters, 0)
      // A title alone, and a title in the body, which is counted once, with the body.
      assert.strictEqual((yield* inspect(`<head><title>Rivers</title></head><body></body>`)).characters, 6)
      assert.strictEqual((yield* inspect(`<body><title>Rivers</title><p>run</p></body>`)).characters, 10)
      // Not the fallback no browser that has them draws, nor what names a drawing.
      const fallback = "Fallback ".repeat(65)
      for (
        const element of [
          `<iframe src="about:blank">${fallback}</iframe>`,
          `<embed src="/a"><noembed>${fallback}</noembed>`,
          `<video src="/a.mp4">${fallback}</video>`,
          `<audio src="/a.mp3">${fallback}</audio>`,
          `<svg><title>${fallback}</title><desc>${fallback}</desc><metadata>${fallback}</metadata></svg>`
        ]
      ) {
        assert.strictEqual((yield* inspect(`<body><p>Loading</p>${element}</body>`)).characters, 7, element)
      }
      // A second title, which a browser hides; the first is the page's, counted once.
      assert.strictEqual(
        (yield* inspect(`<head><title>Loading</title></head><body><p>Loading</p><title>${fallback}</title></body>`))
          .characters,
        15
      )
      // The page's title is the first in the document, wherever it is, as a browser takes it.
      assert.strictEqual(
        (yield* inspect(`<body><div><title>Loading</title></div><p>Loading</p><title>${fallback}</title></body>`))
          .characters,
        15
      )
      // Not a title a browser that runs scripts does not have, in a template or a `<noscript>`, nor a formula's annotations.
      for (const holder of ["template", "noscript"]) {
        assert.strictEqual(
          (yield* inspect(
            `<body><${holder}><title>${fallback}</title></${holder}><p>Loading</p><title>Loading</title></body>`
          ))
            .characters,
          15,
          holder
        )
      }
      for (const element of ["title", "desc", "metadata"]) {
        const formula =
          `<math><semantics><mi>x</mi><annotation-xml encoding="application/xml"><${element}>${fallback}</${element}></annotation-xml><annotation>${fallback}</annotation></semantics></math>`
        assert.strictEqual((yield* inspect(`<body><p>Loading</p>${formula}</body>`)).characters, 9, element)
      }
      // Nor a formula's title, which is not the page's, wherever it sits in the formula.
      assert.strictEqual(
        (yield* inspect(
          `<body><math><mphantom><title>${fallback}</title></mphantom></math><p>Loading</p><title>Loading</title></body>`
        )).characters,
        15
      )
      // The page's title is found where its text is not drawn, as a browser takes the first HTML one anywhere.
      for (const holder of ["video", "audio"]) {
        assert.strictEqual(
          (yield* inspect(
            `<body><${holder}><title>Loading</title></${holder}><p>Loading</p><title>${fallback}</title></body>`
          )).characters,
          15,
          holder
        )
      }
      // And in a drawing's or a formula's undrawn part, where an HTML `<title>` can still sit.
      for (
        const [part, expected] of [
          [`<svg><desc><title>Loading</title></desc></svg>`, 15],
          [
            `<math><semantics><mi>x</mi><annotation-xml encoding="text/html"><title>Loading</title></annotation-xml></semantics></math>`,
            17
          ]
        ] as const
      ) {
        assert.strictEqual(
          (yield* inspect(`<body>${part}<p>Loading</p><title>${fallback}</title></body>`)).characters,
          expected,
          part
        )
      }
      // A drawing's definitions, drawn only where they are used.
      assert.strictEqual(
        (yield* inspect(
          `<head><title>Loading</title></head><body><p>Loading</p><svg><defs><text>${fallback}</text></defs></svg></body>`
        ))
          .characters,
        15
      )
      // A formula's own description and metadata are not drawn.
      assert.strictEqual(
        (yield* inspect(
          `<body><p>Loading</p><math><mi>x</mi><desc>${fallback}</desc><metadata>${fallback}</metadata></math></body>`
        )).characters,
        9
      )
      // Inside a formula's text, elements are HTML's again: their fallback is not drawn, and a `<title>` there is
      // the page's, as a browser takes the first HTML one.
      for (
        const element of [
          `<iframe src="about:blank">${fallback}</iframe>`,
          `<embed src="/a"><noembed>${fallback}</noembed>`,
          `<video src="/a.mp4">${fallback}</video>`,
          `<audio src="/a.mp3">${fallback}</audio>`
        ]
      ) {
        assert.strictEqual(
          (yield* inspect(
            `<head><title>Loading</title></head><body><p>Loading</p><math><mi>${element}</mi></math></body>`
          ))
            .characters,
          15,
          element
        )
      }
      for (const holder of ["mi", "mtext"]) {
        assert.strictEqual(
          (yield* inspect(
            `<body><math><${holder}><title>Loading</title></${holder}></math><p>Loading</p><title>${fallback}</title></body>`
          )).characters,
          15,
          holder
        )
      }
      // An annotation outside a formula is an element HTML does not know, whose text a browser shows.
      for (const element of ["annotation", "annotation-xml"]) {
        assert.strictEqual(
          (yield* inspect(
            `<head><title>Loading</title></head><body><p>Loading</p><${element}>Shown</${element}></body>`
          ))
            .characters,
          21,
          element
        )
      }
      // A `<desc>` outside a drawing is an element HTML does not know, whose text a browser shows.
      assert.strictEqual((yield* inspect(`<body><desc>Loading</desc></body>`)).characters, 7)
      // What a page of frames holds for a browser without them.
      assert.strictEqual(
        (yield* inspect(`<head><noframes>${fallback}</noframes></head><frameset><frame src="/a"></frameset>`))
          .characters,
        0
      )
      // Code points: a character outside the Basic Multilingual Plane is one.
      assert.strictEqual((yield* inspect(`<body><p>Loading ${"\u{1F600}".repeat(3)}</p></body>`)).characters, 11)
    }))

  it.effect("counts words in languages that put no spaces between them", () =>
    Effect.gen(function*() {
      // A Chinese sentence: twelve words, no spaces.
      assert.strictEqual((yield* inspect(`<body><p>潮水慢慢地漫过了滩涂，填满了每一条水道。</p></body>`)).words, 12)
    }))

  it.effect("reads a page of frames as showing no text of its own", () =>
    Effect.gen(function*() {
      // Its text is in the frames, which a Fetch does not load.
      assert.strictEqual(
        (yield* inspect(`<html><head></head><frameset><frame src="a.html"></frameset></html>`)).words,
        0
      )
    }))

  it.effect("counts no words in the fallback a frame, a page of frames, a plugin, a video or a sound holds, which a browser that has them never shows", () =>
    Effect.gen(function*() {
      // A page whose body is only a frame shows the frame's document, which a Fetch does not load, as a page of frames
      // does.
      const frame = `<iframe src="/frame" width="100%" height="100%">The request failed. Incident 4412</iframe>`
      assert.strictEqual((yield* inspect(`<body>${frame}</body>`)).words, 0)
      for (
        const element of [
          frame,
          `<embed src="/a"><noembed>Install the plugin</noembed>`,
          `<video src="/a.mp4">Your browser cannot play this</video>`,
          `<audio src="/a.mp3">Your browser cannot play this</audio>`,
          `<noframes>View this site without frames</noframes>`
        ]
      ) {
        assert.strictEqual((yield* inspect(`<body><p>Rivers run to the sea.</p>${element}</body>`)).words, 5, element)
      }
    }))

  it.effect("reads nothing a fallback says, nor its links or forms, but still the address of a frame", () =>
    Effect.gen(function*() {
      for (
        const fallback of [
          `<iframe src="/report">Something went wrong. Access denied.</iframe>`,
          `<video src="/a.mp4"><p>Something went wrong. Access denied. Our systems think you are a bot.</p>` +
          `<p>Status: 403</p><a href="/a.mp4">Download</a><form><input type="password"></form></video>`
        ]
      ) {
        const signals = yield* inspect(`<body>${fallback}</body>`)
        assert.deepStrictEqual(
          [
            signals.words,
            signals.links,
            signals.form,
            signals.passwordField,
            signals.namesAnError,
            signals.namesARefusal,
            signals.suspectsABot,
            signals.statesItIsForbidden
          ],
          [0, 0, false, false, false, false, false, false],
          fallback
        )
      }
      assert.isTrue((yield* inspect(`<body><iframe src="/captcha/frame">Loading</iframe></body>`)).captcha)
    }))

  it.effect("notices a page that plays a video, or a sound a reader can play or that plays itself, but not a frame, a plugin, a hidden player or one with nothing to play", () =>
    Effect.gen(function*() {
      for (
        const player of [
          `<video controls src="/clip.mp4">Download the clip</video>`,
          `<video><source src="/clip.webm" type="video/webm"></video>`,
          `<audio controls src="/talk.mp3"></audio>`,
          `<audio autoplay src="/talk.mp3"></audio>`
        ]
      ) {
        const signals = yield* inspect(`<body>${player}</body>`)
        assert.deepStrictEqual([signals.playsMedia, signals.words], [true, 0], player)
      }
      for (
        const other of [
          `<iframe src="/clip"></iframe>`,
          `<embed src="/clip.swf">`,
          `<object data="/clip.html"></object>`,
          `<video controls></video>`,
          // A blank source, which a script fills in, plays nothing until it runs.
          `<video controls src=""></video>`,
          `<video controls src=" "></video>`,
          `<audio controls><source src="" type="audio/mpeg"></audio>`,
          // A blank `src` of its own leaves a player nothing to play, whatever its sources say, as a browser reads it.
          `<video controls src=""><source src="/clip.mp4"></video>`,
          // A sound a reader cannot play and that does not play itself, as a notification's, or a hidden player.
          `<audio src="/ding.mp3"></audio>`,
          `<audio><source src="/ding.mp3"></audio>`,
          `<div hidden><video controls src="/clip.mp4"></video></div>`,
          `<audio controls hidden src="/talk.mp3"></audio>`,
          `<math><video src="/clip.mp4"></video></math>`
        ]
      ) {
        assert.isFalse((yield* inspect(`<body>${other}</body>`)).playsMedia, other)
      }
    }))

  it.effect("counts the words a drawing draws through <use>, from its definitions", () =>
    Effect.gen(function*() {
      const plan = `<svg><defs><text id="kitchen">Kitchen</text><text id="hall">Hall</text></defs>` +
        `<use href="#kitchen"/><use href="#hall"/></svg>`
      assert.strictEqual((yield* inspect(`<body>${plan}</body>`)).words, 2)
    }))

  it.effect("sees an article as many words, and an empty shell as none", () =>
    Effect.gen(function*() {
      assert.isAbove((yield* inspect(Pages.article)).words, 150)
      assert.strictEqual((yield* inspect(`<body><div id="app"></div><script>start()</script></body>`)).words, 0)
    }))

  it.effect("notices an element named for a CAPTCHA, in any case, by id, class, name or the address of a frame or of a named element", () =>
    Effect.gen(function*() {
      for (
        const marker of [
          `<div id="captcha-box"></div>`,
          `<div class="g-xcaptcha"></div>`,
          `<input name="captcha_answer">`,
          `<iframe src="https://challenges.example/xcaptcha/frame"></iframe>`,
          `<div><span><iframe src="/captcha/frame"></iframe></span></div>`,
          `<div id="CaptchaImage"></div>`,
          `<img id="code" src="/captcha.php" alt="Letters">`
        ]
      ) {
        assert.isTrue((yield* inspect(`<body><p>Prove you are a person.</p>${marker}</body>`)).captcha, marker)
      }
      assert.isFalse((yield* inspect(`<body><p>Captcha is a word in the text only.</p></body>`)).captcha)
      // A hidden form field is never something a person solves.
      assert.isFalse((yield* inspect(`<body><form><input type="hidden" name="captcha_token"></form></body>`)).captcha)
      assert.isFalse((yield* inspect(`<body><form><input type="HIDDEN" name="captcha_token"></form></body>`)).captcha)
      // An image's address counts only when the image is named; a frame's counts whether or not it is named.
      assert.isFalse((yield* inspect(`<body><p>Hello</p><img src="/captcha.php" alt="Letters"></body>`)).captcha)
    }))

  it.effect("never takes the page's own address for a CAPTCHA", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      for (const url of ["https://nocaptcha.example.com/", "https://example.com/what-is-a-captcha/"]) {
        const { signals } = yield* Effect.scoped(
          content.inspect({ html: `<p>Hello</p><img class="hero" src="hero.jpg">`, url }, { mode: "headless" })
        )
        assert.isFalse(signals.captcha, url)
      }
    }).pipe(Effect.provide(Content.layer)))

  it.effect("reads the delay of a refresh, wherever the page puts it", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* inspect(refreshingPage("5; url=/next"))).refreshAfter, 5)
      assert.strictEqual((yield* inspect(refreshingPage("0"))).refreshAfter, 0)
      assert.strictEqual((yield* inspect(refreshingPage("soon"))).refreshAfter, undefined)
      assert.strictEqual(
        (yield* inspect(`<body><meta http-equiv="refresh" content="8">Wait.</body>`)).refreshAfter,
        8
      )
    }))

  it.effect("finds a password field, as a sign-in form has, in the page or a shadow root", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<form><input name="user"><input type="password" name="secret"></form>`,
          `<input type="PassWord">`,
          `<x-sign-in><template shadowrootmode="open"><input type="password"></template></x-sign-in>`
        ]
      ) {
        assert.isTrue((yield* inspect(page)).passwordField, page)
      }
      for (
        const page of [
          `<form><input name="password"><input type="text"></form>`,
          `<input type=" password ">`,
          `<p>Your password</p>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).passwordField, page)
      }
    }))

  it.effect("counts the links a page shows, in an image map too, but not anchors without an address", () =>
    Effect.gen(function*() {
      const page = `<nav><a href="/">Home</a><a href="/shop">Shop</a><a name="top">Top</a></nav>` +
        `<map name="m"><area href="/map" alt="Map"></map><script>var a = '<a href="/x">'</script>`
      assert.strictEqual((yield* inspect(page)).links, 3)
      assert.strictEqual(
        (yield* inspect(`<x-menu><template shadowrootmode="open"><a href="/">Home</a></template></x-menu>`)).links,
        1
      )
    }))

  it.effect("notices a page that says it checks its visitor, in its title or its text", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<head><title>Security verification</title></head><body><button>Start</button></body>`,
          `<body><h1>Let us know you\u2019re human</h1></body>`,
          `<body><p>Please confirm you are not a robot.</p></body>`,
          `<body><p>Checking your browser before you continue.</p></body>`,
          `<body><p>This page is shown while the site verifies you are not a bot.</p></body>`,
          `<body><p>Verify that you're a human.</p></body>`,
          `<body><p>Please verify that you are a human.</p></body>`,
          `<body><h1>Human verification required</h1></body>`,
          `<body><p>Please complete a security check to continue.</p></body>`,
          `<body><p>Checking the browser.</p></body>`,
          `<body><p>Enable JavaScript and cookies to continue.</p></body>`,
          `<body><h1>Shoppers, not robots</h1><p>Please press and hold the button below so we know it is you.</p></body>`,
          `<head><title>No bots past this point</title></head><body><button>Press &amp; Hold</button></body>`,
          `<body><p>Complete the press-and-hold step to show a human is here.</p></body>`,
          `<body><p>«No robots?» Press and hold the button below.</p></body>`,
          `<body><p>Press and hold. No bots allowed.</p></body>`,
          // A language written without spaces sets the word right against its own letters.
          `<body><p>ロボットではありません。a humanであることを確認するため、press and holdしてください。</p></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isTrue(signals.namesACheck, page)
        assert.isFalse(signals.namesARefusal, page)
      }
    }))

  it.effect("notices a page that says its visitor's access was refused", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<head><title>Access Denied</title></head><body><p>Error code 4d1d.</p></body>`,
          `<body><p>Sorry, you have been blocked.</p></body>`,
          `<body><p>We've noticed some unusual activity.</p></body>`,
          `<body><p>We don't allow automated traffic.</p></body>`,
          `<body><p>The page you're trying to reach is restricted.</p></body>`,
          `<body><p>Access to the site was denied.</p></body>`,
          `<body><p>You've been blocked.</p></body>`,
          `<body><p>Your address has been blocked.</p></body>`,
          `<body><p>This request was blocked.</p></body>`,
          `<body><p>We detected unusual traffic from your network.</p></body>`,
          `<body><p>Automated queries are not allowed.</p></body>`,
          `<body><p>Access has been restricted.</p></body>`,
          `<body><h1>403 Forbidden</h1></body>`,
          `<body><p>Request blocked.</p></body>`,
          `<body><p>Access restricted.</p></body>`,
          `<body><p>Automated access is not permitted.</p></body>`,
          `<body><p>Too many automated requests.</p></body>`,
          `<body><p>Access to this page is denied.</p></body>`,
          `<body><p>Access to the website has been denied.</p></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isTrue(signals.namesARefusal, page)
        assert.isFalse(signals.namesACheck, page)
      }
    }))

  it.effect("notices a page whose title says its visitor's access was refused, and no other", () =>
    Effect.gen(function*() {
      for (
        const title of [
          "Access Denied - The Shop",
          "403 Forbidden",
          "You have been blocked",
          "Access restricted",
          "Access is restricted",
          "Access is denied",
          "Access forbidden",
          "Forbidden",
          "Forbidden - The Shop",
          "Forbidden!",
          "403 Forbidden - The Shop",
          "Error 403 Forbidden",
          "The Shop | 403 Forbidden",
          "The Shop|403 Forbidden",
          "Sorry, you have been blocked",
          "Error: Access Denied"
        ]
      ) {
        assert.isTrue(
          (yield* inspect(`<head><title>${title}</title></head><body><p>Hello.</p></body>`)).titleRefusesAccess,
          title
        )
      }
      // Said in the body alone, or a title that names no refusal.
      for (
        const page of [
          `<head><title>The Shop</title></head><body><p>Access denied.</p></body>`,
          `<head><title>Members - The Shop</title></head><body><p>Hello.</p></body>`,
          `<body><p>Access denied.</p></body>`,
          // Traffic, or a subject that is restricted, which a site's own page may be titled for.
          `<head><title>Automated Traffic Report</title></head><body><p>Hello.</p></body>`,
          `<head><title>Unusual activity on your card</title></head><body><p>Hello.</p></body>`,
          `<head><title>Why parking is restricted downtown</title></head><body><p>Hello.</p></body>`,
          // The word "forbidden" as a page's subject.
          `<head><title>Forbidden Requests Report</title></head><body><p>Hello.</p></body>`,
          `<head><title>Forbidden URLs Report</title></head><body><p>Hello.</p></body>`,
          `<head><title>403 Forbidden Responses Report</title></head><body><p>Hello.</p></body>`,
          `<head><title>Counting 403 Forbidden answers</title></head><body><p>Hello.</p></body>`,
          // The words inside a longer name, or before a colon that leads on to what the page is about.
          `<head><title>Access Denied Events Report</title></head><body><p>Hello.</p></body>`,
          `<head><title>403 Forbidden: Responses Report</title></head><body><p>Hello.</p></body>`,
          `<head><title>Request blocked: how our filters work</title></head><body><p>Hello.</p></body>`,
          `<head><title>The forbidden city</title></head><body><p>Hello.</p></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isFalse(signals.titleRefusesAccess, page)
      }
    }))

  it.effect("reads a title that names signing in, by a part of it, and not one about signing in", () =>
    Effect.gen(function*() {
      for (
        const title of [
          "Example: Log In or Sign Up",
          "登录",
          "登录_Example",
          "Sign in - Example",
          "Example Login",
          "Example | Sign-In",
          // A typographic hyphen, and a nonbreaking one.
          "Example | Sign\u2010In",
          "Acme: Sign\u2011in",
          "Log on.",
          "Example — Iniciar sesión",
          "Example - Zaloguj się",
          "Войти · Example",
          "회원 로그인"
        ]
      ) {
        assert.isTrue(yield* titleNamesSignIn(title), title)
      }
      for (
        const title of [
          // The site's name alone, or a slogan.
          "Example",
          "Example - Shop the best deals",
          // About signing in, or words that only hold the letters.
          "How to log in to your router - Example",
          "Example | Why signing in keeps you safe",
          "Design online - Example",
          "Catalogin - Example",
          "Sign up - Example",
          "如何登录您的帐户"
        ]
      ) {
        assert.isFalse(yield* titleNamesSignIn(title), title)
      }
      // Not a title in the body, nor one a page has none of.
      assert.isFalse(
        (yield* inspect(`<body><h1>Log in</h1><form><input type="password"></form></body>`)).titleNamesSignIn
      )
    }))

  it.effect.prop(
    "reads words for signing in at either end of a title's part, in any case, and never inside it",
    [
      Schema.Literals(["Example", "The Shop", "Acme News", "例子"]),
      Schema.Literals([" - ", " | ", "|", " · ", ": ", " — "]),
      Schema.Literals([
        "Log In",
        "LOGIN",
        "Sign-In",
        "signin",
        "Log on",
        "Anmelden",
        "Connexion",
        "Se connecter",
        "Iniciar Sesión",
        "Entrar",
        "Accedi",
        "Inloggen",
        "Zaloguj się",
        "Войти",
        "ВХОД",
        "登录",
        "登入",
        "ログイン",
        "로그인"
      ]),
      Schema.Boolean
    ],
    ([site, separator, words, siteFirst]) =>
      Effect.gen(function*() {
        const named = siteFirst ? `${site}${separator}${words}` : `${words}${separator}${site}`
        assert.isTrue(yield* titleNamesSignIn(named), named)
        assert.isTrue(yield* titleNamesSignIn(`${words} or Sign Up${separator}${site}`), named)
        const about = `${site}${separator}Help with how we ${words} every reader today`
        assert.isFalse(yield* titleNamesSignIn(about), about)
      })
  )

  it.effect("reads a short main content that asks its visitor to click a button to continue, whatever menus and footer surround it", () =>
    Effect.gen(function*() {
      const notice = Pages.continueNotice(
        "To continue, please click the \u201cContinue shopping\u201d button below.",
        "Continue shopping"
      )
      for (const mode of ["headless", "http"] as const) {
        const signals = yield* inspect(notice, mode)
        // The shop's menus lead everywhere, and with its footer make the page long.
        assert.isAtLeast(signals.links, 50, mode)
        assert.isAtLeast(signals.characters, 2_000, mode)
        assert.isTrue(signals.asksToContinue, mode)
      }
    }))

  it.effect("reads a short notice in the page's header that asks its visitor to click the button below to continue", () =>
    Effect.gen(function*() {
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(Pages.continueNoticeInHeader, mode)).asksToContinue, mode)
      }
    }))

  it.effect("reads a request to continue in a short notice that is one of a row of alike cards, not their listing", () =>
    Effect.gen(function*() {
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(Pages.continueNoticeAmongHelpCards, mode)).asksToContinue, mode)
      }
    }))

  it.effect("reads no request to continue in a short main content that asks for none, a long one, or the page's frame alone", () =>
    Effect.gen(function*() {
      for (
        const [page, about] of [
          [Pages.shortProductPage, "a short product page that links on with \"Continue reading\""],
          [Pages.checkoutStep, "a checkout step past 300 characters that asks to click the button below to continue"],
          [Pages.articleWithBasketDrawer, "a long article whose empty basket's drawer says \"Continue shopping\""],
          [
            Pages.continueNotice("Press and hold the button to continue.", "Hold"),
            "a check that asks its visitor to hold a button down"
          ],
          [Pages.continueNotice("Your order is on its way.", "Track it"), "a short notice that asks for nothing"]
        ] as const
      ) {
        assert.isFalse((yield* inspect(page)).asksToContinue, about)
      }
    }))

  it.effect("reads a request to continue where Markdown and text read the page: in a <noscript> in http Mode, past what its scripts weigh, around a hidden message, beside a button, and not folded away", () =>
    Effect.gen(function*() {
      const notice = "<h4>Click the button below to continue.</h4><form><button>OK</button></form>"
      // Shown only by a browser that runs no scripts, as `http` Mode reads the page.
      for (
        const shown of [
          notice,
          // Its words in elements of their own, which a parse with scripting on keeps as markup between them.
          "<h4>To continue,<br>Please click the button marked Next.</h4><button>Next</button>",
          "<h4>Click the button below to <strong>continue</strong>.</h4><button>OK</button>"
        ]
      ) {
        const inNoscript = Pages.continueNotice("", "OK").replace("<h4></h4>", `<noscript>${shown}</noscript>`)
        assert.isTrue((yield* inspect(inNoscript, "http")).asksToContinue, `http: ${shown}`)
        assert.isFalse((yield* inspect(inNoscript, "headless")).asksToContinue, `headless: ${shown}`)
      }
      // An image's fallback in a <noscript> of 6 MiB, which a browser that runs scripts shows none of.
      const heavyFallback = Pages.continueNotice("Click the button below to continue.", "OK").replace(
        "</h4>",
        `</h4><noscript><img src="/a.png" srcset="${"x".repeat(6 * 1024 * 1024)} 1x"></noscript>`
      )
      assert.isTrue((yield* inspect(heavyFallback, "headless")).asksToContinue, "a heavy fallback")
      // The request in a heading that repeats the page's title, which Markdown and text put back above the content.
      const titled = Pages.continueNotice("", "OK")
        .replace("<title>Harbor Goods</title>", "<title>Click the button below to continue</title>")
        .replace("<h4></h4>", "<h1>Click the button below to continue</h1>")
      assert.isTrue((yield* inspect(titled)).asksToContinue, "a heading that repeats the title")
      // A script of 6 MiB, which Markdown and text leave out before they measure the page.
      const weighty = Pages.continueNotice("Click the button below to continue.", "OK").replace(
        "</head>",
        `<script>var data = "${"x".repeat(6 * 1024 * 1024)}"</script></head>`
      )
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(weighty, mode)).asksToContinue, mode)
      }
      // Its words on either side of a message the page keeps hidden until it is needed.
      const split = Pages.continueNotice("", "Next").replace(
        "<h4></h4>",
        "<h4>To continue,</h4><p hidden>Loading your session\u2026</p><p>Please click the Next button.</p>"
      )
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(split, mode)).asksToContinue, `split by a hidden message, ${mode}`)
      }
      // A link to follow, with no button or submit control beside it: the shop's search box, in its header, with a
      // field to type in, is no such control.
      for (
        const linked of [
          `To continue, please <a href="/orders">click here</a>.`,
          `Klicken Sie auf den <a href="/confirm">Best\u00e4tigungslink</a>, um fortzufahren.`
        ]
      ) {
        const linkOnly = Pages.continueNotice(linked, "OK").replace(/<form action="\/continue"[^]*?<\/form>/, "")
        assert.isFalse((yield* inspect(linkOnly)).asksToContinue, linked)
      }
      // Its only button in a search form, beside the field to type in.
      const searchOnly = Pages.continueNotice("Click the button below to continue.", "OK").replace(
        /<form action="\/continue"[^]*?<\/form>/,
        `<form role="search" action="/search"><input type="search" name="q"><button>Search</button></form>`
      )
      assert.isFalse((yield* inspect(searchOnly)).asksToContinue, "a search form's button")
      // A form of hidden fields and a submit button, which sends the visitor on with no field to type in.
      const hiddenFields = Pages.continueNotice("Click the button below to continue shopping", "OK").replace(
        /<form action="\/continue"[^]*?<\/form>/,
        `<form method="get" action="/continue"><input type="hidden" name="token" value="a1b2"><input type="hidden" ` +
          `name="return" value="/"><button type="submit">Continue shopping</button></form>`
      )
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(hiddenFields, mode)).asksToContinue, `a form of hidden fields, ${mode}`)
      }
      // Folded in a closed <details>, which a reader opens, as the main content's length leaves it out.
      const folded = Pages.continueNotice("", "OK").replace(
        "<h4></h4>",
        "<h4>Order help</h4><details><summary>Paying by card</summary><p>Click the button below to continue.</p></details>"
      )
      assert.isFalse((yield* inspect(folded)).asksToContinue)
    }))

  it.effect("reads a request to continue whose first words end in markup before its comma", () =>
    Effect.gen(function*() {
      for (
        const [notice, button] of [
          ["<strong>To continue</strong>, please click Next.", "Next"],
          ["<span>To continue</span>, please click Next.", "Next"],
          [`<a href="/help">To proceed</a>, click the button below.`, "OK"],
          ["<b>Um fortzufahren</b>, klicken Sie auf die Schaltfl\u00e4che.", "Weiter"],
          ["<em>Pour continuer</em>, veuillez cliquer sur le bouton.", "Continuer"],
          ["<strong>Para continuar</strong>, <em>por favor</em>, haga clic en el bot\u00f3n.", "Continuar"]
        ] as const
      ) {
        for (const mode of ["headless", "http"] as const) {
          assert.isTrue(
            (yield* inspect(Pages.continueNotice(notice, button), mode)).asksToContinue,
            `${mode}: ${notice}`
          )
        }
      }
    }))

  it.effect("reads no request to continue on a help page whose request is folded in a closed <details>", () =>
    Effect.gen(function*() {
      const request = "<p>Click the button below to continue.</p>"
      const cases: ReadonlyArray<{ readonly answer: string; readonly title?: string }> = [
        { answer: request },
        // In blocks of its own, one of which Readability can pick, leaving out the `<details>` around it.
        { answer: `<div>${request}<p>Your order number is on the receipt.</p></div>` },
        { answer: `<div class="answer"><div>${request}<p>You will be taken to a secure payment page.</p></div></div>` },
        // Its text alone in a `<div>`, which Readability puts in a new paragraph of its own.
        {
          answer: "<div>Click the button below to continue.</div><div><p>Your order number is on the receipt.</p>" +
            "<p>Enter your billing address, then check the total.</p></div>"
        },
        // After line breaks, which Readability turns into a new paragraph that it moves the text into.
        { answer: "<p><br><br>Click the button below to continue.</p>" },
        // A heading that repeats most of the page's title, which Markdown and text put back above the content.
        {
          answer: "<h2>Click the button below to continue.</h2>",
          title: "How to continue when the button below is unavailable"
        }
      ]
      for (const { answer, title } of cases) {
        for (const mode of ["headless", "http"] as const) {
          const closed = yield* inspect(Pages.helpPageWithDetails(false, answer, title), mode)
          assert.isFalse(closed.asksToContinue, `closed, ${mode}: ${answer}`)
          // Opened, the details show the request, and the page asks for it.
          const opened = yield* inspect(Pages.helpPageWithDetails(true, answer, title), mode)
          assert.isTrue(opened.asksToContinue, `open, ${mode}: ${answer}`)
        }
      }
    }))

  it.effect(
    "reads a request to click a button to continue in any letter case and in common languages, and never a link to read on",
    () =>
      Effect.gen(function*() {
        const asking = [
          "To continue, please click the \u201cContinue\u201d button below.",
          "Click the button below to continue.",
          "Press the button to continue",
          "Please tap here to continue!",
          "Click to continue.",
          "Click the button below to proceed.",
          "Tap here to go on.",
          "Continue shopping",
          "Klicken Sie auf die Schaltfl\u00e4che unten, um fortzufahren.",
          "Um fortzufahren, klicken Sie bitte auf die Schaltfl\u00e4che.",
          "Klicken Sie auf \u201eWeiter\u201c.",
          "Weiter einkaufen",
          "Cliquez sur le bouton ci-dessous pour continuer.",
          "Pour continuer, veuillez cliquer sur le bouton.",
          "Continuer mes achats",
          "Haga clic en el bot\u00f3n para continuar.",
          "Para continuar, haga clic en el bot\u00f3n.",
          "Seguir comprando",
          "Clique no bot\u00e3o abaixo para continuar.",
          "Continuar comprando",
          "Fai clic sul pulsante per continuare.",
          "Continua lo shopping",
          "\u8bf7\u70b9\u51fb\u4e0b\u65b9\u6309\u94ae\u7ee7\u7eed\u3002",
          "\u70b9\u51fb\u7ee7\u7eed",
          "\u7ee7\u7eed\u8d2d\u7269",
          "\u7d9a\u884c\u3059\u308b\u306b\u306f\u3001\u4e0b\u306e\u30dc\u30bf\u30f3\u3092\u30af\u30ea\u30c3\u30af\u3057\u3066\u304f\u3060\u3055\u3044\u3002",
          "\u8cb7\u3044\u7269\u3092\u7d9a\u3051\u308b"
        ]
        const notAsking = [
          "Continue reading",
          "Click here to continue reading.",
          "Press and hold the button to continue.",
          "Press & hold to continue",
          "Weiter lesen",
          "Continuer la lecture",
          "Seguir leyendo",
          "Haga clic aqu\u00ed para continuar leyendo.",
          "Cliquez ici pour continuer la lecture.",
          "Click the button below to continue reading.",
          "Click the button below to download your invoice.",
          "To download your invoice, click the button below.",
          "Click the button below, then save your invoice.",
          "Click on the button below.",
          "Pour continuer, appuyez et maintenez le bouton enfonc\u00e9.",
          "Appuyez et maintenez le bouton pour continuer.",
          "Um fortzufahren, dr\u00fccken und halten Sie die Taste.",
          "To continue, press and hold the button.",
          "To continue reading, click the button below.",
          "Click the button below if you want to continue reading.",
          "To continue, press the button and hold it for three seconds.",
          "Pour continuer, appuyez sur le bouton et maintenez-le enfonc\u00e9.",
          "\u7d9a\u884c\u3059\u308b\u306b\u306f\u3001\u4e0b\u306e\u30dc\u30bf\u30f3\u3092\u9577\u62bc\u3057\u3057\u3066\u304f\u3060\u3055\u3044\u3002",
          "Click the link in your confirmation email to continue.",
          "Cliquez sur \u00ab Continuer la lecture \u00bb",
          "Klicken Sie auf \u201eWeiter lesen\u201c",
          "\u7ee7\u7eed\u9605\u8bfb",
          "\u70b9\u51fb\u7ee7\u7eed\u9605\u8bfb",
          "Your order is on its way."
        ]
        // Every phrase once a run, since each read of this page takes about 10 ms. The letter case and the lead-in
        // turn with the phrase, so that each list meets all six of their pairs.
        const letterCases = ["as written", "upper", "lower"] as const
        const leadIns = ["", "Your visit has paused. "] as const
        for (const [phrases, asks] of [[asking, true], [notAsking, false]] as const) {
          for (const [index, phrase] of phrases.entries()) {
            const letterCase = letterCases[index % letterCases.length] ?? "as written"
            const before = leadIns[Math.floor(index / letterCases.length) % leadIns.length] ?? ""
            const signals = yield* inspect(Pages.continueNotice(`${before}${casedAs(letterCase, phrase)}`, "OK"))
            assert.strictEqual(signals.asksToContinue, asks, `${letterCase}, "${before}": ${phrase}`)
          }
        }
      })
  )

  it.effect("reads holding a button as a check only in the words that ask for it, on a page that says 'a human' or denies a robot or a bot", () =>
    Effect.gen(function*() {
      for (
        const page of [
          // A device's help, which asks the same of its reader, says no "a human" and denies no robot or bot.
          `<body><p>Press and hold the power button for ten seconds to restart.</p></body>`,
          // The bare word "human", which a keyboard's pairing help and an office's say.
          `<body><p>Press and hold the Connect key. If it is not listed, look under Human Interface Devices.</p></body>`,
          `<body><p>Press and hold the badge reader's button, then call human resources.</p></body>`,
          // A robot's own help, which names a robot, or says "no robot" of the device, and denies none.
          `<body><p>Press and hold the power button on your robot vacuum for three seconds to restart it.</p></body>`,
          `<body><p>Press and hold the toy robot's head to switch it off. The bots in the set do not talk.</p></body>`,
          `<body><p>No robot found? Press and hold the Wi-Fi button for three seconds.</p></body>`,
          // Near misses of the phrase itself.
          `<body><p>Press the button and hold it for three seconds, as a robot vacuum asks.</p></body>`,
          `<body><p>Our press and holding company sold the robot plant.</p></body>`,
          `<body><p>Hold the door and press on, human.</p></body>`,
          // The words beside a denial of robots that only holds "robots": "notrobots", "no robotsmith".
          `<body><p>Press and hold. Visit notrobots.example; no robotsmith works here.</p></body>`,
          // The words, beside words that only hold "a human": after a letter, "ultra human", and before one, "a humanoid".
          `<body><p>Press and hold the power button. The Ultra human-size speaker fills a room.</p></body>`,
          `<body><p>Press and hold the button on a humanoid robot's back.</p></body>`,
          // A device's help page in English and Portuguese: "no botão" is "on the button", no denial of bots.
          `<body><p>Press and hold the power button.</p><p>Mantenha o dedo no botão por dez segundos.</p></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).namesACheck, page)
      }
    }))

  it.effect("notices a page whose title or heading says, in another language than English, that it checks its visitor is not a robot or a bot", () =>
    Effect.gen(function*() {
      for (
        const page of [
          // A check's title and heading in Russian, the heading broken in two as such a page draws it.
          `<head><title>Проверяем, что вы не робот</title></head><body><h2>Проверяем,<br>что вы не робот</h2></body>`,
          // The title alone, or a heading alone, beside text of its own.
          `<head><title>Подтвердите, что вы не бот</title></head><body><p>Нажмите кнопку.</p></body>`,
          `<body><h1>Bitte bestätigen Sie, dass Sie kein Roboter sind</h1><button>Weiter</button></body>`,
          `<body><h1>Vérifions que vous n'êtes pas un robot</h1></body>`,
          `<body><h1>Vérifions que vous n’êtes pas un robot</h1></body>`,
          `<body><h1>Demuestra que no eres un robot</h1></body>`,
          `<body><h1>Confirme que você não é um robô</h1></body>`,
          `<body><h3>Conferma di non essere un robot</h3></body>`,
          `<body><div role="heading" aria-level="1">Potwierdź, że nie jesteś robotem</div></body>`,
          `<body><h1>Robot olmadığınızı doğrulayın</h1></body>`,
          // Languages written without spaces, or that join a word to its endings, set it against their own letters.
          `<head><title>请确认您不是机器人</title></head><body></body>`,
          `<body><h1>ロボットではないことを確認してください</h1></body>`,
          `<body><h1>로봇이 아님을 확인해 주세요</h1></body>`,
          // Capitals, as a heading may be written; in Turkish, with the capital dotted I.
          `<body><h1>ВЫ НЕ РОБОТ?</h1></body>`,
          `<body><h1>ROBOT DEĞİLSİNİZ</h1></body>`,
          // In Turkish capitals, the dotless ı is written I, which reads in lower case as "i".
          `<body><h1>ROBOT OLMADIĞINIZI DOĞRULAYIN</h1></body>`,
          // Inline markup in Chinese or Japanese, which joins no space between its words.
          `<body><h1>请确认您<strong>不是机器人</strong></h1></body>`,
          `<body><h1><em>ロボット</em>ではないことを確認してください</h1></body>`,
          `<body><h1>로봇이 <strong>아님</strong>을 확인해 주세요</h1></body>`,
          // A check whose own form asks for one answer, an arithmetic one, under its heading.
          `<head><title>Проверка безопасности</title></head><body><form><h1>Подтвердите, что вы не робот</h1>` +
          `<label>Сколько будет три плюс пять? <input name="answer"></label><button>Проверить</button></form></body>`,
          // A check's own instruction, which says "if" but asks nothing.
          `<body><h1>Klicken Sie auf Weiter, wenn Sie kein Roboter sind</h1><button>Weiter</button></body>`,
          `<body><h1>Wenn Sie fortfahren möchten, bestätigen Sie bitte, dass Sie kein Roboter sind</h1></body>`,
          // "Si", a pronoun in Italian, before the claim.
          `<body><h1>Si prega di confermare di non essere un robot</h1></body>`,
          // A quotation elsewhere in the heading leaves the claim outside it.
          `<body><h1>«Безопасность»: проверяем, что вы не робот</h1></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isTrue(signals.namesACheck, page)
        assert.isFalse(signals.namesARefusal, page)
      }
    }))

  it.effect("reads no check in another language in words that only name a robot, speak in the first person, or say so outside a title or a heading or inside a quotation", () =>
    Effect.gen(function*() {
      for (
        const page of [
          // A robot vacuum's help, which says "no robot found" of the device, as English leaves "no robot" out.
          `<head><title>Робот не найден</title></head><body><h1>Робот не найден</h1></body>`,
          `<body><h1>Kein Roboter gefunden?</h1><p>Halten Sie die WLAN-Taste drei Sekunden lang gedrückt.</p></body>`,
          `<body><h1>Aucun robot trouvé</h1></body>`,
          `<body><h1>No se encontró ningún robot</h1></body>`,
          `<body><h1>未找到机器人</h1></body>`,
          // A word that only holds the phrase: "вы не роботизированный", "Sie kein Roboterarm sind".
          `<body><h1>Вы не роботизированный склад</h1></body>`,
          `<body><h1>Dass Sie kein Roboterarm sind</h1></body>`,
          // A product page that names robots, and denies none.
          `<body><h1>Робот-пылесос</h1><p>Робот убирает квартиру за час.</p></body>`,
          // The first person, which names a series and its episodes, a song, or a form's own checkbox.
          `<head><title>Я не робот — 1 серия</title></head><body><h1>Я не робот</h1><p>Сериал, 2022.</p></body>`,
          `<body><h1>Ich bin kein Roboter</h1></body>`,
          `<body><h1>Je ne suis pas un robot</h1></body>`,
          `<body><h1>No soy un robot</h1></body>`,
          `<body><h1>ROBOT DEĞİLİM</h1></body>`,
          `<body><h1>我不是机器人</h1></body>`,
          `<body><h1>ロボットではありません</h1></body>`,
          `<body><h1>로봇이 아닙니다</h1></body>`,
          // A form's own checkbox, labeled so, on a short contact page; and its verification step, kept hidden.
          `<head><title>Kontakt</title></head><body><h1>Kontakt</h1><form><input type="email" name="email">` +
          `<textarea name="message"></textarea><label><input type="checkbox"> Ich bin kein Roboter</label>` +
          `<section style="display:none"><h2>Ich bin kein Roboter</h2></section><button>Senden</button></form></body>`,
          // A help page's sentence on a device that is not a robot.
          `<head><title>Устройства</title></head><body><h1>Устройства</h1>` +
          `<p>Если вы не робот-пылесос, удалите устройство из списка.</p></body>`,
          // Searches that found nothing for the words, which they quote in their title or their heading.
          `<head><title>Поиск: «вы не робот»</title></head><body><h1>По запросу «Вы не робот» ничего не найдено</h1></body>`,
          `<body><h1>По запросу <q>вы не робот</q> ничего не найдено</h1></body>`,
          `<body><h1>0 результатов для ‘вы не робот’</h1></body>`,
          `<body><h1>Keine Ergebnisse für „dass Sie kein Roboter sind“</h1></body>`,
          `<body><h1>Résultats pour "vous n'êtes pas un robot"</h1></body>`,
          // A quotation whose words hold a typographic apostrophe, which does not close it.
          `<body><h1>Aucun résultat pour ‘l’aide pour vérifier que vous n’êtes pas un robot’</h1></body>`,
          `<body><h1>Aucun résultat pour ‘l’<em>aide</em> pour vérifier que vous n’êtes pas un robot’</h1></body>`,
          // A query the visitor quoted, which the search quotes again.
          `<body><h1>Нет результатов по запросу ""Проверяем, что вы не робот""</h1></body>`,
          // A contact form's own verification step, headed in the second person, shown or kept hidden by a style.
          `<head><title>Kontakt</title></head><body><h1>Kontakt</h1><form><input type="email" name="email">` +
          `<textarea name="message"></textarea><h2>Bitte bestätigen Sie, dass Sie kein Roboter sind</h2>` +
          `<input type="checkbox"><button>Senden</button></form></body>`,
          `<head><title>Kontakt</title></head><body><h1>Kontakt</h1><form><input type="email" name="email">` +
          `<textarea name="message"></textarea><section style="display:none">` +
          `<h2>Bitte bestätigen Sie, dass Sie kein Roboter sind</h2></section><button>Senden</button></form></body>`,
          // A help page's heading that asks what to do if the visitor is not a robot.
          `<body><h1>Что делать, если вы не робот?</h1><p>Обновите страницу.</p></body>`,
          `<body><h1>Was tun, wenn Sie kein Roboter sind?</h1></body>`,
          `<body><h1>Que faire si vous n’êtes pas un robot ?</h1></body>`,
          `<body><h1>如果您不是机器人，该怎么办？</h1></body>`,
          // A heading kept hidden until it is needed.
          `<body><h1 hidden>Проверяем, что вы не робот</h1><p>Добро пожаловать.</p></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).namesACheck, page)
      }
    }))

  it.effect("notices a page that says, in another language than English, that it is checking its visitor's browser, wherever it says so", () =>
    Effect.gen(function*() {
      for (
        const page of [
          // A check that says so in a paragraph of its own under a title that says nothing, as it draws a spinner.
          `<head><title>...</title></head><body><div><p>Проверяем браузер</p><div class="spinner"></div></div></body>`,
          `<head><title>Доступ ограничен</title></head><body><h1>Нужна небольшая проверка браузера</h1></body>`,
          `<body><p>Проверка вашего браузера перед переходом на сайт.</p></body>`,
          `<body><p>Перевіряємо ваш браузер</p></body>`,
          `<body><p>Перевірка браузера</p></body>`,
          `<body><p>Ihr Browser wird überprüft.</p></body>`,
          `<body><p>Überprüfung Ihres Browsers</p></body>`,
          `<body><p>Wir überprüfen Ihren Browser, bevor Sie fortfahren.</p></body>`,
          `<body><p>Vérification de votre navigateur</p></body>`,
          `<body><p>Nous vérifions votre navigateur.</p></body>`,
          `<body><p>Verificando tu navegador</p></body>`,
          `<body><p>Comprobando el navegador antes de continuar.</p></body>`,
          `<body><p>Verificación del navegador</p></body>`,
          `<body><p>Verificando seu navegador</p></body>`,
          `<body><p>A verificar o seu navegador</p></body>`,
          `<body><p>Verificação do navegador</p></body>`,
          `<body><p>Verifica del browser</p></body>`,
          `<body><p>Stiamo verificando il tuo browser.</p></body>`,
          `<body><p>Sprawdzanie przeglądarki</p></body>`,
          `<body><p>Sprawdzamy twoją przeglądarkę.</p></body>`,
          `<body><p>Tarayıcınız kontrol ediliyor</p></body>`,
          // In Turkish capitals, the dotless ı is written I, which reads in lower case as "i".
          `<body><p>TARAYICINIZ KONTROL EDİLİYOR</p></body>`,
          `<body><p>正在检查您的浏览器</p></body>`,
          `<body><p>正在檢查您的瀏覽器</p></body>`,
          `<body><p>ブラウザを確認しています</p></body>`,
          `<body><p>브라우저를 확인하는 중입니다</p></body>`,
          // Inline markup in Chinese, which joins no space between its words.
          `<body><p>正在检查<strong>您的浏览器</strong></p></body>`,
          // A line break between Chinese words, which a reader reads through as no space.
          `<body><h1>正在检查<br>您的浏览器</h1></body>`,
          // A heading broken in two lines, as a check draws it.
          `<body><h1>Проверяем<br>браузер</h1></body>`,
          // Beside a quotation elsewhere on the page.
          `<body><h1>«Безопасность»</h1><p>Проверяем браузер</p></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isTrue(signals.namesACheck, page)
        assert.isFalse(signals.namesARefusal, page)
      }
      // Words that ask the visitor to check or update their browser, or say it is not supported, name no check.
      for (
        const page of [
          `<body><p>Проверьте настройки браузера.</p></body>`,
          `<body><p>Ваш браузер устарел. Обновите браузер.</p></body>`,
          `<body><p>Überprüfen Sie Ihren Browser.</p></body>`,
          `<body><p>Vérifiez votre navigateur.</p></body>`,
          `<body><p>Comprueba tu navegador.</p></body>`,
          `<body><p>Verifica il tuo browser.</p></body>`,
          `<body><p>请检查您的浏览器设置。</p></body>`,
          `<body><p>ブラウザを確認してください。</p></body>`,
          `<body><p>브라우저를 확인해 주세요.</p></body>`,
          // A help page's heading on how to check a browser.
          `<body><h1>브라우저를 확인하는 방법</h1></body>`,
          // Searches that found nothing for those words, which they quote.
          `<body><h1>По запросу «проверка браузера» ничего не найдено</h1></body>`,
          `<body><p>Aucun résultat pour <q>vérification du navigateur</q></p></body>`,
          `<body><h1>По запросу 'проверка браузера' ничего не найдено</h1></body>`,
          // Words a reader does not see: in a dialog left closed, in a hidden element, or folded in a closed
          // <details>, beside the results a search shows.
          `<body><h1>Ничего не найдено</h1><dialog><p>Проверяем браузер</p></dialog></body>`,
          `<body><h1>Ничего не найдено</h1><div hidden><p>Проверяем браузер</p></div></body>`,
          `<body><h1>Ничего не найдено</h1><details><summary>Справка</summary><p>Проверяем браузер</p></details></body>`,
          // A quotation broken across two lines.
          `<body><p>Справка: «Проверка браузера<br>перед входом на сайт»</p></body>`,
          // A short help page that quotes such a check in a block quotation.
          `<head><title>Справка</title></head><body><h1>Что это за страница?</h1>` +
          `<blockquote><p>Проверяем браузер</p></blockquote><p>Подождите несколько секунд.</p></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).namesACheck, page)
      }
    }))

  it.effect("notices a page that says a service powers and protects it, which is no check in so many words", () =>
    Effect.gen(function*() {
      const signals = yield* inspect(`<body><div hidden></div><p>Powered and protected by Example Shield</p></body>`)
      assert.deepInclude(signals, { namesAProtection: true, namesACheck: false, namesARefusal: false })
      assert.isFalse((yield* inspect(`<body><p>Protected by a powered lock.</p></body>`)).namesAProtection)
    }))

  it.effect("notices a page that says the site took its visitor for a bot, in its title or its text", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<body><p>Something about your browser made us think you were a bot.</p></body>`,
          `<head><title>We think you're a robot</title></head><body><p>Sorry.</p></body>`,
          `<body><p>Our system thinks that you are a bot.</p></body>`,
          // A conditional in a sentence before it does not reach it, nor one in the title.
          `<body><p>If you see this page often, tell us. Something made us think you were a bot.</p></body>`,
          `<head><title>When you visit our store</title></head><body><h1>We think you are a bot</h1></body>`,
          // Drawn: in a drawing's own text, or beside a frame whose fallback says nothing.
          `<body><svg><text x="0" y="20">We think you are a bot.</text></svg></body>`,
          `<body><iframe src="/check">Your browser shows no frames.</iframe><p>We think you are a bot.</p></body>`,
          // The page's own title, wherever it sits: in a video's fallback, or in a drawing's description, which holds
          // HTML's elements.
          `<body><video src="/intro.mp4"><title>We think you are a bot.</title></video><p>Sorry.</p></body>`,
          `<body><svg><desc><title>We think you are a bot.</title></desc></svg><p>Sorry.</p></body>`,
          // A formula's element of a fallback's name is no fallback.
          `<body><math><video>We think you are a bot.</video></math></body>`,
          // Text a drawing defines in its `<defs>` and draws with a `<use>`. No `<use>` is followed: each is read
          // in the `<defs>`, however the `<use>` names it, and these guard that a notice so drawn stays read.
          `<body><svg><defs><text id="notice" y="20">We think you are a bot.</text></defs><use href="#notice"/></svg></body>`,
          `<body><svg><defs><g id="notice"><text y="20">We think you are a bot.</text></g></defs><use xlink:href="#notice"/></svg></body>`,
          `<body><svg><defs><text id="notice" y="20">We think you are a bot.</text></defs><use href="#%6Eotice"/></svg></body>`,
          // Through a `<use>` that a used element holds.
          `<body><svg><defs><text id="notice" y="20">We think you are a bot.</text><g id="banner"><use href="#notice"/></g></defs><use href="#banner"/></svg></body>`,
          // Limits: a drawing's `<defs>` is read whether or not a `<use>` draws it, and so is the text a `<use>`
          // under `hidden` names, which is read where it sits.
          `<body><svg><defs><text y="20">We think you are a bot.</text></defs></svg></body>`,
          `<body><svg><defs><text id="notice" y="20">We think you are a bot.</text></defs><g hidden><use href="#notice"/></g></svg></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isTrue(signals.suspectsABot, page)
        assert.isFalse(signals.namesACheck, page)
        assert.isFalse(signals.namesARefusal, page)
      }
      // Not what a site might think or would do if it did, a denial, text the page hides, or what it does not show.
      for (
        const page of [
          `<body><p>You are not a bot, we think.</p></body>`,
          `<body><p>Some think you were a botanist.</p></body>`,
          `<body><p>If the site thinks you are a bot, contact support.</p></body>`,
          `<body><p>If we think you are a bot, we may ask you to sign in again.</p></body>`,
          `<body><p>When our system thinks you're a robot, it shows a check.</p></body>`,
          `<body><p>If, for example, we think you are a bot, we may ask you to sign in again.</p></body>`,
          `<body><p>If your browser made us think you were a bot, clear its cookies.</p></body>`,
          `<body><p>What does the message \u201cWe think you are a bot\u201d mean?</p></body>`,
          `<body><p>What does the message 'We think you are a bot' mean?</p></body>`,
          `<body><p>What does the message \u201cSomething about your browser made us think you were a bot\u201d mean?</p></body>`,
          `<body><p>If, e.g., we think you are a bot, we may ask you to sign in again.</p></body>`,
          `<body><p>We don't think you're a bot.</p></body>`,
          `<body><p>Your orders</p><p hidden>Our system thinks you are a bot.</p></body>`,
          `<body><div hidden><section><p>We think you are a bot.</p></section></div></body>`,
          `<body><p>Welcome.</p><script>var text = "made us think you were a bot"</script></body>`,
          // Text a browser never draws: the fallback a frame, a page of frames, a plugin, a video or a sound holds, and
          // a drawing's or a formula's names, descriptions, metadata, definitions and annotations.
          `<body><p>Welcome.</p><iframe src="/help">We think you are a bot.</iframe></body>`,
          `<body><p>Welcome.</p><noframes>We think you are a bot.</noframes></body>`,
          `<body><p>Welcome.</p><noembed>We think you are a bot.</noembed></body>`,
          `<body><p>Welcome.</p><video src="/intro.mp4">We think you are a bot.</video></body>`,
          `<body><p>Welcome.</p><audio src="/intro.mp3">We think you are a bot.</audio></body>`,
          `<body><p>Welcome.</p><svg><desc>We think you are a bot.</desc></svg></body>`,
          `<body><p>Welcome.</p><svg><title>We think you are a bot.</title></svg></body>`,
          `<body><p>Welcome.</p><svg><metadata>We think you are a bot.</metadata></svg></body>`,
          `<body><p>Welcome.</p><math><annotation>We think you are a bot.</annotation></math></body>`,
          // Text the `hidden` attribute hides from the root down, and a title it hides.
          `<html hidden><body><p>We think you are a bot.</p></body></html>`,
          `<head><title hidden>We think you are a bot.</title></head><body><p>Sorry.</p></body>`,
          `<body><div hidden><title>We think you are a bot.</title></div><p>Sorry.</p></body>`,
          // The page's second title is no title.
          `<head><title>Opening hours</title></head><body><title>We think you are a bot.</title><p>Sorry.</p></body>`,
          // What `hidden` holds stays out, also where a `<use>` draws it: a limit, as a browser draws it there.
          `<body><div hidden><svg><text id="notice" y="20">We think you are a bot.</text></svg></div><svg><use href="#notice"/></svg></body>`,
          `<body><svg><defs><g id="notice"><text hidden y="20">We think you are a bot.</text></g></defs><use href="#notice"/></svg></body>`,
          // What a used element holds and a browser does not draw, what a browser that runs scripts never builds,
          // and a fallback a `<use>` names, which it cannot draw.
          `<body><svg><defs><g id="notice"><circle r="4"/><desc>We think you are a bot.</desc></g></defs><use href="#notice"/></svg></body>`,
          `<body><p hidden>We think you are a bot.</p><noscript><svg><text id="notice" y="20">We think you are a bot.</text></svg></noscript><svg><use href="#notice"/></svg></body>`,
          `<body><svg><use href="#notice"/></svg><video><p id="notice">We think you are a bot.</p></video></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).suspectsABot, page)
      }
    }))

  it.effect("notices a page that states it was refused with 403 and names no other status", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<body><p>\n  STATUS: 403\n</p></body>`,
          `<body><p>Error 403</p><p>Sorry about that.</p></body>`,
          `<body><div>HTTP 403</div></body>`,
          `<body><p>Error code: 403</p></body>`,
          `<body><p>403 Forbidden</p></body>`,
          `<body><p>HTTP403</p></body>`,
          // Beside a long notice of its own, and numbers that are none from 100 to 599: shorter, longer, or past the
          // range; and in full-width digits.
          `<body><p>Status: 403</p><p>We keep your settings for a year.</p><p>Save 20% on 2 items</p></body>`,
          `<body><p>Status: 403</p><p>\u00a9 2026 The Shop</p><p>Order 10450</p><p>Over 900 shops</p></body>`,
          `<body><p>Status: \uff14\uff10\uff13</p></body>`,
          // Where the `hidden` attribute hides another status.
          `<body><p>Status: 403</p><p hidden>404 Not Found</p></body>`,
          // In the title alone, of a page whose body is empty.
          `<head><title>Error 403</title></head><body></body>`
        ]
      ) {
        assert.isTrue((yield* inspect(page)).statesItIsForbidden, page)
      }
      for (
        const page of [
          // A page about statuses names 403 again, or others beside it, in a sentence or alone.
          `<body><p>403 Forbidden</p><p>A server answers 403 when it refuses a request.</p></body>`,
          `<body><dl><dt>403 Forbidden</dt><dd>Refused.</dd><dt>404 Not Found</dt><dd>Nothing here.</dd></dl></body>`,
          `<body><p>Status: 403</p><p>A page that is not there answers 404.</p></body>`,
          `<body><p>Status: 403</p><p>Status: 403</p></body>`,
          // Or names it in a heading, as an article does its subject.
          ...["h1", "h2", "h3", "h4", "h5", "h6"].map((heading) =>
            `<body><${heading}>403 Forbidden</${heading}><p>A server sends this response.</p></body>`
          ),
          `<body><h1><span>403 Forbidden</span></h1></body>`,
          `<body><div role="heading" aria-level="1">403 Forbidden</div><p>A server sends this response.</p></body>`,
          `<body><div role="Heading">403 Forbidden</div></body>`,
          `<body><div role="presentation heading">403 Forbidden</div></body>`,
          // A title that names another number of the kind, or 403 beside the statement, which counts it twice.
          `<head><title>HTTP 401 and 403</title></head><body><pre>403 Forbidden</pre></body>`,
          `<head><title>Error 403</title></head><body><p>Status: 403</p></body>`,
          // A refusal beside another number of the kind, which is missed.
          `<body><p>Status: 403</p><p>We keep your choice for 180 days.</p></body>`,
          `<body><p>Status: 403</p><p>More than 1,250 visitors chose these settings.</p></body>`,
          // Not alone in its node, not its status, hidden, or not shown.
          `<body><p>The server answered with error 403.</p></body>`,
          `<body><p>403</p></body>`,
          `<body><p>Error 404</p></body>`,
          `<body><p>Welcome.</p><p hidden>Error 403</p></body>`,
          `<body><p>Welcome.</p><script>var text = "Error 403"</script></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).statesItIsForbidden, page)
      }
    }))

  it.effect("notices a page that says an error happened, in its title or text it does not hide", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<body><h1>Oops! Something went wrong</h1><p>Please contact your administrator with the code: 0.4f2a</p></body>`,
          `<body><p>Application error: a client-side exception has occurred.</p></body>`,
          // Hidden text that splits a phrase is not read, as the page does not show it.
          `<body><p>Something <span hidden>new</span> went wrong.</p></body>`,
          `<head><title>Something went wrong</title></head><body><p>Try again later.</p></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isTrue(signals.namesAnError, page)
        assert.isFalse(signals.namesARefusal, page)
        assert.isFalse(signals.namesACheck, page)
      }
      // Errors mentioned that did not happen, a part that could not load, a message the page hides, or what it does not show.
      for (
        const page of [
          `<body><p>No errors occurred in the last 24 hours.</p></body>`,
          `<body><p>No application error occurred in the last 24 hours.</p></body>`,
          `<body><p>A required part of this site couldn't load.</p></body>`,
          `<body><p>Checking.</p><p hidden>Something went wrong. Reload the page.</p></body>`,
          `<body><p>Nothing is wrong.</p><script>var text = "Something went wrong"</script></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).namesAnError, page)
      }
    }))

  it.effect("notices a page that has a form, but not one in a template it does not show", () =>
    Effect.gen(function*() {
      assert.isTrue((yield* inspect(`<body><form><input name="q"></form></body>`)).form)
      assert.isFalse((yield* inspect(`<body><p>Hello.</p><template><form></form></template></body>`)).form)
      assert.isFalse((yield* inspect(`<body><p>Hello.</p><input name="q"></body>`)).form)
    }))

  it.effect("reads neither in what the page does not show, nor in words that only contain the phrases", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<body><p>Welcome.</p><script>var text = "Access denied"</script></body>`,
          `<body><p>Welcome.</p><noscript>Checking your browser.</noscript></body>`,
          `<body><p>The forbiddenness of the fruit.</p><p>A humane society.</p></body>`,
          `<body><p>Our robot vacuum is not a toy.</p></body>`
        ]
      ) {
        const signals = yield* inspect(page)
        assert.isFalse(signals.namesACheck, page)
        assert.isFalse(signals.namesARefusal, page)
      }
    }))

  it.effect("notices a body that draws nothing but one frame, whatever fallback, script or wrapper it holds", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<body style="margin: 0"><iframe src="/frame" width="100%" height="100%"></iframe></body>`,
          `<body><iframe src="/frame">The request failed. Incident 4412</iframe></body>`,
          `<head><title>Shop</title></head><body><div class="wrap"> <iframe src="/frame"></iframe> </div>` +
          `<script>track()</script><noscript>Turn on JavaScript.</noscript><input type="hidden" name="id"></body>`,
          // A frame a script wrote, as the browser's HTML holds it.
          `<body><script>document.write("<iframe src='/frame'></iframe>")</script><iframe src="/frame"></iframe></body>`
        ]
      ) {
        assert.isTrue((yield* inspect(page)).onlyAFrame, page)
      }
    }))

  it.effect("reads a body with anything else drawn, or with no frame or two, as more than a frame", () =>
    Effect.gen(function*() {
      for (
        const page of [
          `<body><p>Rivers run to the sea.</p><iframe src="/map"></iframe></body>`,
          `<body><img src="/logo.png" alt=""><iframe src="/frame"></iframe></body>`,
          `<body><svg width="20" height="20"><circle r="5"></circle></svg><iframe src="/frame"></iframe></body>`,
          `<body><iframe src="/frame"></iframe><button></button></body>`,
          `<body><input name="q"><iframe src="/frame"></iframe></body>`,
          `<body><iframe src="/one"></iframe><iframe src="/two"></iframe></body>`,
          `<body><embed src="/a"></body>`,
          `<body></body>`,
          `<frameset><frame src="/one"></frameset>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).onlyAFrame, page)
      }
    }))

  it.effect("notices a page that shows little but its frame: an app not yet drawn, an empty search, a sign-in", () =>
    Effect.gen(function*() {
      for (
        const page of [
          framed(`<div id="app"></div>`),
          framed(`<main><p>Loading</p></main>`),
          framed(`<main><h1>Search</h1><p>No results for "kettle".</p></main>`),
          framed(`<main><form><input name="user"><input type="password"><button>Sign in</button></form></main>`),
          // At the bounds: 200 characters beside the frame, 1,500 in all.
          framed(`<main><p>${"a".repeat(200)}</p></main>`),
          `<body><header>${"b".repeat(1_300)}</header><p>${"a".repeat(200)}</p></body>`,
          // What a reader is not shown counts for neither bound.
          framed(`<main><div hidden><p>${paragraph}</p></div><p style="display: none">${paragraph}</p></main>`),
          framed(`<main></main><script>const text = ${JSON.stringify(paragraph)}</script><style>p {}</style>`),
          `<body></body>`
        ]
      ) {
        assert.isTrue((yield* inspect(page)).frameOnly, page)
      }
    }))

  it.effect("reads no text a browser draws nowhere for either bound: a <noscript> where scripts ran, a drawing's names, a fallback", () =>
    Effect.gen(function*() {
      const fallback = framed(`<div id="app"></div><noscript><p>${paragraph}</p></noscript>`)
      assert.isTrue((yield* inspect(fallback, "headless")).frameOnly)
      // In `http` Mode no script ran, and the Formats keep what `<noscript>` holds, so the page shows it.
      assert.isFalse((yield* inspect(fallback, "http")).frameOnly)
      for (
        const page of [
          framed(`<main><svg><title>${paragraph}</title><desc>${paragraph}</desc><circle r="5"></circle></svg></main>`),
          framed(`<main><video src="/clip.mp4">${paragraph}</video><iframe src="/frame">${paragraph}</iframe></main>`),
          framed(`<main><math><annotation>${paragraph}</annotation><mi>x</mi></math></main>`)
        ]
      ) {
        assert.isTrue((yield* inspect(page)).frameOnly, page)
      }
    }))

  it.effect("reads a header whose heading a reader is not shown as part of the frame: a closed dialog's, a <noscript>'s where scripts ran", () =>
    Effect.gen(function*() {
      assert.isTrue((yield* inspect(shellWithLongMenu(`<dialog><h1>Country and language</h1></dialog>`))).frameOnly)
      const noscript = shellWithLongMenu(`<noscript><h1>Turn on JavaScript to see the store.</h1></noscript>`)
      assert.isTrue((yield* inspect(noscript, "headless")).frameOnly)
      // In `http` Mode no script ran, so a reader is shown the heading, and the header holds the page's content.
      assert.isFalse((yield* inspect(noscript, "http")).frameOnly)
    }))

  it.effect("reads a page hidden whole by its body or its root, as an app's until it starts, as showing nothing", () =>
    Effect.gen(function*() {
      const page = framed(`<main><p>${paragraph}</p></main>`)
      assert.isFalse((yield* inspect(page)).frameOnly)
      for (const body of [`<body style="display: none">`, `<body hidden>`]) {
        assert.isTrue((yield* inspect(page.replace("<body>", body))).frameOnly, body)
      }
      for (const root of [`<html style="display: none">`, `<html hidden>`]) {
        assert.isTrue((yield* inspect(`${root}${page}</html>`)).frameOnly, root)
      }
    }))

  it.effect("reads a <canvas>'s fallback as unseen where scripts ran, and as shown where they did not", () =>
    Effect.gen(function*() {
      const page = framed(`<main><canvas width="800" height="600"><p>${paragraph}</p></canvas></main>`)
      assert.isTrue((yield* inspect(page, "headless")).frameOnly)
      assert.isFalse((yield* inspect(page, "http")).frameOnly)
      // A browser's DOM, read as `http` Mode reads a document, where the page's scripts ran.
      assert.isTrue((yield* inspect(page, "http", { scriptsRan: true })).frameOnly)
      const noscript = framed(`<main><noscript><p>${paragraph}</p></noscript></main>`)
      assert.isTrue((yield* inspect(noscript, "http", { scriptsRan: true })).frameOnly)
    }))

  it.effect("reads an empty search's suggestions, a <datalist>'s, as never drawn in place", () =>
    Effect.gen(function*() {
      const places = Array.from({ length: 24 }, (_, index) => `<option>Harbor town ${index}</option>`).join("")
      const page = framed(
        `<main><form><input name="to" list="places"><datalist id="places">${places}</datalist>`
          + `<button>Search</button></form></main>`
      )
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(page, mode)).frameOnly, mode)
      }
    }))

  it.effect("reads the options a collapsed <select> keeps until it is opened as never drawn, but the one it shows", () =>
    Effect.gen(function*() {
      const places = Array.from({ length: 24 }, (_, index) => `<option>Harbor town ${index}</option>`).join("")
      for (const mode of ["headless", "http"] as const) {
        assert.isTrue((yield* inspect(townSearch(`<option selected>Choose a town</option>${places}`), mode)).frameOnly)
        // The one it shows is the last chosen, or the first a reader may choose: here, a long one.
        const shown = `<option disabled>Choose</option><option>${"a".repeat(201)}</option>`
        assert.isFalse((yield* inspect(townSearch(`${shown}${places}`), mode)).frameOnly, mode)
        // Not one inside a disabled group, which a reader may not choose either.
        const inDisabledGroup = `<optgroup label="Closed" disabled><option>${"a".repeat(201)}</option></optgroup>`
        assert.isTrue((yield* inspect(townSearch(`${inDisabledGroup}${places}`), mode)).frameOnly, mode)
        // The one it shows is shown by its label, where it has one, in place of its text.
        const labelled = `<option selected label="${"a".repeat(201)}">A</option>`
        assert.isFalse((yield* inspect(townSearch(`${labelled}${places}`), mode)).frameOnly, mode)
        // A list box shows its options in place.
        const listBox = framed(`<main><select multiple>${places}</select></main>`)
        assert.isFalse((yield* inspect(listBox, mode)).frameOnly, mode)
      }
    }))

  it.effect("reads what a modal dialog's page marks hidden behind it as shown", () =>
    Effect.gen(function*() {
      // An article a newsletter's modal dialog covers, which the page marks hidden while it is open, is still the
      // page's content, as the main content reads it.
      const behindModal = framed(
        `<main aria-hidden="true"><article><h2>Rivers</h2><p>${paragraph}</p></article></main>`
          + `<div role="dialog" aria-modal="true"><p>Subscribe</p><button>Close</button></div>`
      )
      assert.isFalse((yield* inspect(behindModal)).frameOnly)
    }))

  it.effect("counts the text a drawing draws as shown", () =>
    Effect.gen(function*() {
      assert.isFalse(
        (yield* inspect(framed(`<main><svg><text x="0" y="20">${paragraph}</text></svg></main>`))).frameOnly
      )
    }))

  it.effect("counts each bound in Unicode code points, so a character outside the Basic Multilingual Plane is one", () =>
    Effect.gen(function*() {
      assert.isTrue((yield* inspect(framed(`<main><p>${"😀".repeat(200)}</p></main>`))).frameOnly)
      assert.isFalse((yield* inspect(framed(`<main><p>${"😀".repeat(201)}</p></main>`))).frameOnly)
    }))

  it.effect("reads a page that shows more than 200 characters beside its frame, or 1,500 in all, as more than its frame", () =>
    Effect.gen(function*() {
      for (
        const page of [
          framed(`<main><p>${"a".repeat(201)}</p></main>`),
          `<body><header>${"b".repeat(1_301)}</header><p>${"a".repeat(200)}</p></body>`,
          framed(`<article><h1>Rivers of Europe</h1><p>${paragraph}</p></article>`),
          // A header that holds the page's main heading holds its content, and is no part of its frame.
          `<body><header><h1>Rivers of Europe</h1><p>${paragraph}</p></header></body>`,
          // A menu inside a section is the section's own, and no part of the page's frame.
          `<body><section><nav>${paragraph}</nav></section></body>`
        ]
      ) {
        assert.isFalse((yield* inspect(page)).frameOnly, page)
      }
    }))
})

describe("refreshDelayOf, as the HTML standard reads a refresh", () => {
  it.prop(
    "reads the whole seconds before any fraction, separator or URL",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
      Schema.Literals(["", " ", "\t\n "]),
      Schema.Literals(["", ";url=/x", ", URL='https://example.com/'", ".5", ".", "; garbage", " url=/x", ".5.5;x"])
    ],
    ([seconds, space, rest]) => {
      assert.strictEqual(refreshDelayOf(`${space}${seconds}${rest}`), seconds)
    }
  )

  it.prop(
    "reads no refresh when the seconds run into anything but a separator, as a browser does",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
      Schema.Literals(["x", "e3", ".5.5abc", "s", "-1", "/"])
    ],
    ([seconds, rest]) => {
      assert.strictEqual(refreshDelayOf(`${seconds}${rest}`), undefined)
    }
  )

  it("reads a delay without digits but with a point as zero, and anything else as no delay", () => {
    assert.strictEqual(refreshDelayOf(".5; url=/x"), 0)
    assert.strictEqual(refreshDelayOf(""), undefined)
    assert.strictEqual(refreshDelayOf("url=/x"), undefined)
    assert.strictEqual(refreshDelayOf("-1"), undefined)
  })
})
