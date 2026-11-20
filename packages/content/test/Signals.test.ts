// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Content from "../src/Content.ts"
import { refreshDelayOf } from "../src/Signals.ts"
import * as Pages from "./Pages.ts"

const inspect = (html: string) =>
  Effect.gen(function*() {
    const content = yield* Content.Content
    return yield* content.inspect({ html, url: "https://example.com/page" })
  }).pipe(Effect.provide(Content.layer))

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
        captcha: false,
        refreshAfter: undefined,
        passwordField: false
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

  it.effect("sees an article as many words, and an empty shell as none", () =>
    Effect.gen(function*() {
      assert.isAbove((yield* inspect(Pages.article)).words, 150)
      assert.strictEqual((yield* inspect(`<body><div id="app"></div><script>start()</script></body>`)).words, 0)
    }))

  it.effect("notices an element named for a CAPTCHA, by id, class, name or frame address", () =>
    Effect.gen(function*() {
      for (
        const marker of [
          `<div id="captcha-box"></div>`,
          `<div class="g-xcaptcha"></div>`,
          `<input name="captcha_answer">`,
          `<iframe src="https://challenges.example/xcaptcha/frame"></iframe>`,
          `<div><span><iframe src="/captcha/frame"></iframe></span></div>`
        ]
      ) {
        assert.isTrue((yield* inspect(`<body><p>Prove you are a person.</p>${marker}</body>`)).captcha, marker)
      }
      assert.isFalse((yield* inspect(`<body><p>Captcha is a word in the text only.</p></body>`)).captcha)
      // A hidden form field is never something a person solves.
      assert.isFalse((yield* inspect(`<body><form><input type="hidden" name="captcha_token"></form></body>`)).captcha)
    }))

  it.effect("never takes the page's own address for a CAPTCHA", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      for (const url of ["https://nocaptcha.example.com/", "https://example.com/what-is-a-captcha/"]) {
        const signals = yield* content.inspect({ html: `<p>Hello</p><img class="hero" src="hero.jpg">`, url })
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
