// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { linuxSessionsFor, windowsSession } from "../persona/Sessions.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

const generics = ["serif", "sans-serif", "monospace", "system-ui"] as const
type Generic = (typeof generics)[number]
// The acceptance tests' sample, and FingerprintJS's, which has ligatures.
const samples = { probe: "mmmmmmmmmmlli WwQ@#0123456789", ligatures: "mmMwWLliI0fiflO&1" }
const styles = { regular: "", bold: "bold ", italic: "italic " }
type Measured = Record<string, Record<Generic, number>>

/**
 * The widths Google Chrome 154.0.8037.98 gives the samples on Windows 11 26H2
 * (build 26300) with ClearType on and no language pack, measured headless in
 * a new profile at a device pixel ratio of 1: each sample at 48 pixels in
 * each generic family and style, by measureText() in a canvas and by
 * getBoundingClientRect() of a span. The keys are the style and the sample.
 */
const windows: { canvas: Measured; element: Measured } = {
  canvas: {
    "regular probe": { serif: 848.203125, "sans-serif": 904.8515625, monospace: 765.328125, "system-ui": 910.125 },
    "regular ligatures": { serif: 447.9375, "sans-serif": 432.0234375, monospace: 448.640625, "system-ui": 443.578125 },
    "bold probe": { serif: 880.5, "sans-serif": 940.5703125, monospace: 765.328125, "system-ui": 967.078125 },
    "bold ligatures": { serif: 469.265625, "sans-serif": 461.34375, monospace: 448.640625, "system-ui": 484.125 },
    "italic probe": { serif: 813.46875, "sans-serif": 904.8515625, monospace: 765.328125, "system-ui": 910.8046875 },
    "italic ligatures": {
      serif: 424.0078125,
      "sans-serif": 432.0234375,
      monospace: 448.640625,
      "system-ui": 438.796875
    }
  },
  element: {
    "regular probe": { serif: 847.34375, "sans-serif": 904.859375, monospace: 765.328125, "system-ui": 910.125 },
    "regular ligatures": { serif: 447.9375, "sans-serif": 432.03125, monospace: 448.640625, "system-ui": 443.578125 },
    "bold probe": { serif: 879.640625, "sans-serif": 940.578125, monospace: 765.328125, "system-ui": 967.078125 },
    "bold ligatures": { serif: 469.265625, "sans-serif": 461.34375, monospace: 448.640625, "system-ui": 484.125 },
    "italic probe": { serif: 813.46875, "sans-serif": 904.859375, monospace: 765.328125, "system-ui": 910.8125 },
    "italic ligatures": { serif: 424.015625, "sans-serif": 432.03125, monospace: 448.640625, "system-ui": 438.796875 }
  }
}

/**
 * The widths a Session gives where no open font gives Windows': Segoe UI has
 * italic faces that Selawik, the open font with its regular metrics, lacks,
 * so its italic is the regular face slanted, as wide as the regular; and
 * Selawik's bold draws the ligature sample 0.234375 pixels narrower than
 * Segoe UI's. The same in a canvas and an element.
 */
const standIn: Record<string, number> = {
  "italic probe system-ui": 910.125,
  "italic ligatures system-ui": 443.578125,
  "bold ligatures system-ui": 483.890625
}

/**
 * Faces local() finds, with the font that finds the same face by family and
 * style. On the same Windows device each pair measured the same, Consolas'
 * two at 765.328125 pixels.
 */
const localFaces = {
  Consolas: "48px Consolas",
  "Consolas Bold": "bold 48px Consolas",
  "Georgia Bold": "bold 48px Georgia",
  "Verdana Bold": "bold 48px Verdana",
  "Arial Bold": "bold 48px Arial",
  "Segoe UI Semibold": "600 48px \"Segoe UI\"",
  "Bahnschrift Light": "300 48px Bahnschrift"
}
const consolas = 765.328125
/**
 * Consolas named with a weight or width Chrome on Windows strips, measured
 * there as Consolas' 765.328125 pixels.
 */
const suffixed = ["Consolas Regular", "Consolas Light", "Consolas Condensed"]
/**
 * Bitmap fonts' names Chrome on Windows replaces with a TrueType font's, and
 * so finds as that family; with a weight after them, it found nothing, on the
 * same Windows device.
 */
const bitmapFonts = { "MS Sans Serif": "Microsoft Sans Serif", "ms serif": "Times New Roman" }
const notFound = ["MS Serif Bold", "MS Sans Serif Bold"]
/** Names local() found on the same Windows device in other cases. */
const otherCases = ["aRIAL bLACK", "ARIAL-BLACK", "CONSOLAS BOLD", "ARIAL BLACK NORMAL", "arial black обычный"]
/**
 * Family names in other languages, each measured on the same Windows device
 * as wide as its English name.
 */
const localized = {
  "微软雅黑": "Microsoft YaHei",
  "宋体": "SimSun",
  "ＭＳ ゴシック": "MS Gothic",
  "游ゴシック": "Yu Gothic",
  "맑은 고딕": "Malgun Gothic"
}

/**
 * Each generic family's font ascent and descent in a canvas and the height of
 * a span of `Hxg`, at 48 pixels, regular and bold alike, on the same Windows
 * device.
 */
const windowsHeights: Record<Generic, [number, number, number]> = {
  serif: [43, 10, 55],
  "sans-serif": [43, 10, 55],
  monospace: [44, 12, 56],
  "system-ui": [52, 12, 64]
}
/**
 * The Session's own heights where its stand-in's vertical metrics are not
 * Windows': BIZ UDGothic's for Consolas, and Selawik's for Segoe UI.
 */
const standInHeights: Partial<Record<Generic, [number, number, number]>> = {
  monospace: [42, 6, 48],
  "system-ui": [48, 10, 58]
}

/**
 * Text with no family at the default size, and `monospace` at its default
 * size, as a span measured them on the same Windows device: Times New Roman
 * at 16 pixels and Consolas at 13.
 */
const windowsDefaults = { noFamily: ["16px", 282.453125], monospace: ["13px", 207.28125] }

/**
 * Widths at 10 points, 13.333333 pixels, a size off Skia's 1/64-pixel grid,
 * in a canvas. Skia's Fontations backend floors such a size to the grid,
 * which DirectWrite does not, so a Session measures each a little narrower
 * than Windows' 235.5529327392578, 251.28456115722656, 212.53775024414062 and
 * 252.74905395507812; these are the Session's own.
 */
const offGrid: Record<Generic, number> = {
  serif: 235.5200653076172,
  "sans-serif": 251.24961853027344,
  monospace: 212.5081024169922,
  "system-ui": 252.71376037597656
}

const Reading = Schema.Struct({
  canvas: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite)),
  element: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite)),
  heights: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
  defaults: Schema.Record(Schema.String, Schema.Array(Schema.Union([Schema.String, Schema.Finite]))),
  offGrid: Schema.Record(Schema.String, Schema.Finite)
})

const Names = Schema.Struct({
  local: Schema.Record(Schema.String, Schema.Struct({ local: Schema.Finite, family: Schema.Finite })),
  names: Schema.Record(Schema.String, Schema.Finite),
  monospace: Schema.Finite,
  cases: Schema.Record(Schema.String, Schema.Boolean)
})

const Face = Schema.Struct({
  family: Schema.String,
  style: Schema.String,
  fullName: Schema.String,
  postscriptName: Schema.String
})

const serve = Effect.fn("SessionFonts.serve")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(
      `<!doctype html>
<body><script>
window.readFonts = () => {
  const generics = ${JSON.stringify(generics)};
  const samples = ${JSON.stringify(samples)};
  const styles = ${JSON.stringify(styles)};
  const context = document.createElement("canvas").getContext("2d");
  const element = document.createElement("span");
  element.style.cssText = "position: absolute; white-space: nowrap";
  document.body.append(element);
  const result = { canvas: {}, element: {}, heights: {}, defaults: {}, offGrid: {} };
  for (const generic of generics) {
    context.font = "13.333333px " + generic;
    result.offGrid[generic] = context.measureText(samples.probe).width;
  }
  element.textContent = samples.probe;
  for (const [name, family] of [["noFamily", ""], ["monospace", "monospace"]]) {
    element.style.font = "";
    element.style.fontFamily = family;
    result.defaults[name] = [getComputedStyle(element).fontSize, element.getBoundingClientRect().width];
  }
  element.style.fontFamily = "";
  for (const prefix of ["", "bold "]) {
    for (const generic of generics) {
      context.font = prefix + "48px " + generic;
      const metrics = context.measureText("Hxg");
      element.style.font = prefix + "48px " + generic;
      element.textContent = "Hxg";
      result.heights[prefix + generic] = [
        metrics.fontBoundingBoxAscent, metrics.fontBoundingBoxDescent, element.getBoundingClientRect().height
      ];
    }
  }
  for (const [style, prefix] of Object.entries(styles)) {
    for (const [sample, text] of Object.entries(samples)) {
      const key = style + " " + sample;
      result.canvas[key] = {};
      result.element[key] = {};
      for (const generic of generics) {
        context.font = prefix + "48px " + generic;
        result.canvas[key][generic] = context.measureText(text).width;
        element.style.font = prefix + "48px " + generic;
        element.textContent = text;
        result.element[key][generic] = element.getBoundingClientRect().width;
      }
    }
  }
  element.remove();
  return result;
};
window.readNames = async () => {
  const context = document.createElement("canvas").getContext("2d");
  const width = (font) => {
    context.font = font;
    return context.measureText(${JSON.stringify(samples.probe)}).width;
  };
  const local = {};
  for (const [index, [name, font]] of Object.entries(${JSON.stringify(localFaces)}).entries()) {
    const family = "local-" + index;
    const face = new FontFace(family, "local(" + JSON.stringify(name) + ")");
    await face.load();
    document.fonts.add(face);
    local[name] = { local: width("48px " + family), family: width(font) };
  }
  const names = {};
  for (const name of ${
        JSON.stringify([
          ...suffixed,
          ...Object.entries(localized).flat(),
          ...Object.entries(bitmapFonts).flat(),
          ...notFound
        ])
      }) {
    names[name] = width("48px " + JSON.stringify(name) + ", monospace");
  }
  const cases = {};
  for (const name of ${JSON.stringify(otherCases)}) {
    cases[name] = await new FontFace("case", "local(" + JSON.stringify(name) + ")").load().then(() => true, () => false);
  }
  return { local, names, monospace: width("48px monospace"), cases };
};
</script>`
    )
  })
  const port = yield* listen(server)
  return `http://127.0.0.1:${port}/`
})

const read = Effect.fn("SessionFonts.read")(function*(page: Page.Page) {
  const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
    expression: "window.readFonts()",
    returnByValue: true
  })
  assert.isUndefined(exceptionDetails)
  return yield* Schema.decodeUnknownEffect(Reading)(result.value)
})

layer(NodeServices.layer, { excludeTestServices: true })("Session fonts", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  it.effect("refuses a Linux Persona whose font set is not presented, whose system-ui family its set does not match, or with fonts of its own, before allocating a context", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const [wayland] = linuxSessionsFor(product.slice(product.indexOf("/") + 1))
      const { persona } = wayland!
      const cases = [
        {
          name: "a set the browser does not bundle",
          persona: { ...persona, linuxDesktop: { ...persona.linuxDesktop!, fontSet: "fedora-44-workstation" } },
          reason: "linuxDesktop/fontSet: names a font set the browser does not present"
        },
        {
          // Chrome on Linux would name system-ui "sans" for a family fontconfig does not match.
          name: "a system-ui family the set does not have",
          persona: { ...persona, linuxDesktop: { ...persona.linuxDesktop!, systemUiFamily: "Cantarell" } },
          reason:
            "linuxDesktop/systemUiFamily: Chrome on Linux names system-ui only by a family its desktop's font set matches"
        },
        {
          name: "a font pack",
          persona: { ...persona, fonts: { packs: ["japanese"], extraFamilies: [] } },
          reason: "fonts: a Linux Persona's fonts are its desktop's font set alone"
        },
        {
          name: "an extra family",
          persona: { ...persona, fonts: { packs: [], extraFamilies: ["Bookman Old Style"] } },
          reason: "fonts: a Linux Persona's fonts are its desktop's font set alone"
        }
      ] satisfies ReadonlyArray<{ name: string; persona: BrowserContext.SessionSettings["persona"]; reason: string }>
      for (const { name, persona: refused, reason } of cases) {
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* BrowserContext.make(connection, { session: { ...wayland!, persona: refused } }).pipe(
          Effect.scoped,
          Effect.flip
        )
        assert.strictEqual(error.message, reason, name)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before, name)
      }
    }).pipe(Effect.scoped))

  it.effect("a Windows Session measures the generic families as Chrome on Windows", () =>
    Effect.gen(function*() {
      const url = yield* serve()
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const page = yield* Page.open(
        yield* BrowserContext.make(connection, { session: windowsSession(product.replace(/^[^/]*\//, "")) })
      )
      yield* Page.navigate(page, url, { maxWait: browserEventBound })
      const session = yield* read(page)
      for (const where of ["canvas", "element"] as const) {
        for (const [key, expected] of Object.entries(windows[where])) {
          for (const generic of generics) {
            assert.strictEqual(
              session[where][key]?.[generic],
              standIn[`${key} ${generic}`] ?? expected[generic],
              `${where} ${key} ${generic}`
            )
          }
        }
      }
      for (const prefix of ["", "bold "]) {
        for (const generic of generics) {
          assert.deepStrictEqual(
            session.heights[prefix + generic],
            standInHeights[generic] ?? windowsHeights[generic],
            `height ${prefix}${generic}`
          )
        }
      }

      assert.deepStrictEqual(session.defaults, windowsDefaults)
      for (const generic of generics) {
        assert.strictEqual(session.offGrid[generic], offGrid[generic], `13.333333px ${generic}`)
      }

      // The host has no font with Consolas' advance, so a regular profile's
      // monospace text cannot measure as Windows'.
      const regular = yield* Page.open(yield* BrowserContext.make(connection))
      yield* Page.navigate(regular, url, { maxWait: browserEventBound })
      const host = yield* read(regular)
      assert.notStrictEqual(host.canvas["regular probe"]?.monospace, windows.canvas["regular probe"]?.monospace)
    }))

  it.effect("a Windows Session finds local() faces and other names of a family as Chrome on Windows", () =>
    Effect.gen(function*() {
      const url = yield* serve()
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const page = yield* Page.open(
        yield* BrowserContext.make(connection, { session: windowsSession(product.replace(/^[^/]*\//, "")) })
      )
      yield* Page.navigate(page, url, { maxWait: browserEventBound })
      const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
        expression: "window.readNames()",
        awaitPromise: true,
        returnByValue: true
      })
      assert.isUndefined(exceptionDetails)
      const session = yield* Schema.decodeUnknownEffect(Names)(result.value)

      // A local() face draws as the face its family and style find, a
      // variable stand-in's at the face's weight, and Consolas' at its
      // advance.
      for (const name of Object.keys(localFaces)) {
        assert.strictEqual(session.local[name]?.local, session.local[name]?.family, name)
      }
      assert.strictEqual(session.local["Consolas"]?.local, consolas)
      assert.strictEqual(session.local["Consolas Bold"]?.local, consolas)
      for (const name of suffixed) {
        assert.strictEqual(session.names[name], consolas, name)
      }
      for (const [name, english] of Object.entries(localized)) {
        assert.strictEqual(session.names[name], session.names[english], name)
        assert.notStrictEqual(session.names[name], session.monospace, name)
      }
      for (const [name, truetype] of Object.entries(bitmapFonts)) {
        assert.strictEqual(session.names[name], session.names[truetype], name)
        assert.notStrictEqual(session.names[truetype], session.monospace, truetype)
      }
      for (const name of notFound) {
        assert.strictEqual(session.names[name], session.monospace, name)
      }
      for (const name of otherCases) {
        assert.isTrue(session.cases[name], name)
      }
    }))

  it.effect("queryLocalFonts() lists a Windows Session's faces as Chrome on Windows lists them", () =>
    Effect.gen(function*() {
      const url = yield* serve()
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const list = Effect.fn("SessionFonts.list")(function*(context: BrowserContext.BrowserContext) {
        // Headless Chrome denies the prompt, so the permission is granted
        // as a user who allowed it would have.
        yield* connection.send("Browser.grantPermissions", {
          origin: new URL(url).origin,
          permissions: ["localFonts"],
          browserContextId: context.id
        })
        const page = yield* Page.open(context)
        yield* Page.navigate(page, url, { maxWait: browserEventBound })
        const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
          expression: `queryLocalFonts().then((fonts) => fonts.map(
            ({ family, style, fullName, postscriptName }) => ({ family, style, fullName, postscriptName })))`,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true
        })
        assert.isUndefined(exceptionDetails)
        return yield* Schema.decodeUnknownEffect(Schema.Array(Face))(result.value)
      })
      const session = yield* list(
        yield* BrowserContext.make(connection, { session: windowsSession(product.replace(/^[^/]*\//, "")) })
      )
      // Windows 11 26H2 with no language pack lists 252 faces, as Chrome
      // listed them on the device measured, sorted by PostScript name.
      assert.strictEqual(session.length, 252)
      const names = session.map(({ postscriptName }) => postscriptName)
      assert.deepEqual(names, names.toSorted())
      assert.deepInclude(session, {
        family: "Arial",
        style: "Bold Italic",
        fullName: "Arial Bold Italic",
        postscriptName: "Arial-BoldItalicMT"
      })
      assert.deepInclude(session, {
        family: "Segoe UI Variable Display",
        style: "Display Semilight",
        fullName: "Segoe UI Variable Display Semilight",
        postscriptName: "Segoe-UI-Variable-Display-Semilight"
      })

      // A regular profile lists the host's faces, none of them Windows'.
      const host = yield* list(yield* BrowserContext.make(connection))
      assert.isAbove(host.length, 0)
      assert.notInclude(host.map(({ postscriptName }) => postscriptName), "Arial-BoldItalicMT")
    }))
})
