// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { createServer } from "node:http"
import { join } from "node:path"
import { gpuFeatureStatus, gpuProcessId } from "./GpuProcess.ts"
import { closeBrowser, launch, type Launched, launchScreen } from "./Launch.ts"
import { reportOf } from "./Report.ts"
import { listen } from "./Server.ts"
import { traceDuring } from "./Trace.ts"

// Kinds of content a page draws, each a box with CSS features of its own.
// Where the GPU process draws pages, it compiles the pipelines a kind needs
// the first time it draws that kind, and its main thread waits for them: on
// an Apple silicon Mac, 125 to 360 ms, where a kind already compiled costs a
// few. Some kinds need only pipelines that others, or any page, need too.
const box = "width:300px;height:200px;"
const fill = "background:#4a7;"
const kinds: ReadonlyArray<readonly [name: string, style: string]> = [
  ["solid rounded", `${box}${fill}border-radius:40px`],
  ["linear gradient", `${box}background:linear-gradient(33deg,#a33,#3a3,#33a)`],
  ["radial gradient", `${box}background:radial-gradient(circle,#fc0,#0cf,#f0c)`],
  ["conic gradient", `${box}background:conic-gradient(from 10deg,#fc0,#0cf,#f0c,#fc0)`],
  ["repeating gradient", `${box}background:repeating-linear-gradient(45deg,#333333 0 8px,#ddd 8px 16px)`],
  ["blur filter", `${box}${fill}filter:blur(3px)`],
  ["drop shadow filter", `${box}${fill}filter:drop-shadow(8px 8px 6px #000)`],
  ["color matrix filter", `${box}${fill}filter:sepia(0.7) hue-rotate(40deg) saturate(1.7)`],
  ["box shadow", `${box}${fill}box-shadow:0 0 24px 6px #222222`],
  ["inset shadow", `${box}${fill}box-shadow:inset 0 0 24px 6px #222222`],
  ["clip path", `${box}${fill}clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%)`],
  ["mask", `${box}${fill}mask-image:linear-gradient(90deg,#000,transparent)`],
  ["3d transform", `${box}${fill}transform:perspective(400px) rotateY(35deg)`],
  ["rotate and skew", `${box}${fill}transform:rotate(7deg) skewX(9deg)`],
  ["opacity", `${box}${fill}opacity:0.5`],
  ["backdrop blur", `${box}background:rgba(255,255,255,0.3);backdrop-filter:blur(6px)`],
  ["dashed border", `${box}border:6px dashed #36c`],
  ["text shadow", `${box}font:bold 40px sans-serif;color:#c33;text-shadow:2px 2px 4px #000`],
  ...[
    "multiply",
    "screen",
    "overlay",
    "darken",
    "color-dodge",
    "color-burn",
    "hard-light",
    "soft-light",
    "difference",
    "exclusion",
    "hue",
    "saturation",
    "color",
    "luminosity"
  ].map((mode) => [`blend ${mode}`, `${box}${fill}mix-blend-mode:${mode}`] as const)
]

// A blend, and a backdrop filter, need something under them to draw over: a
// solid fill, which every page's own drawing has compiled already, so that
// what a Session draws under its blends warms none of the kinds another
// Session reads.
const under = "position:absolute;left:20px;top:20px;width:300px;height:200px;background:#c33"

/** The markup that shows the kind at `index`. */
const contentOf = (index: number): string => {
  const [name, style] = kinds[index] ?? ["", ""]
  return name.startsWith("blend ") || name === "backdrop blur"
    ? `<div style="position:relative;width:340px;height:240px"><div style="${under}"></div>` +
      `<div style="position:absolute;left:40px;top:40px;${style}">Xrio</div></div>`
    : `<div style="${style}">Xrio</div>`
}

// How long the drawing page shows each kind, and how long the reading page
// reads after showing one: both well past a compile's 360 ms, since the
// compile starts with the kind's first frame. Each page shows a kind for at
// least `shownFrames` frames too, so that a kind whose first frame comes late
// is still drawn before it goes: the callback of a frame's second successor
// runs after that frame was drawn.
const shownFor = 300
const readFor = 400
const shownFrames = 3

// A WebGL pixel read under this is quiet: on an Apple silicon Mac and on Linux,
// quiet reads take under 4 ms.
const quietBound = 20

/**
 * A page that shows the kinds at `shown`, each alone in turn, then reports.
 * Its Session's GPU work then holds whatever those kinds needed compiled.
 */
const drawingPage = (shown: ReadonlyArray<number>) =>
  `<!doctype html>
<body style="background:#fff"><p>Xrio</p><script>
const contents = ${JSON.stringify(shown.map(contentOf))};
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
let finished = false;
const finish = (reading) => {
  if (finished) return;
  finished = true;
  const report = document.createElement('pre');
  report.id = 'report';
  report.setAttribute('data-reading', JSON.stringify(reading));
  document.body.append(report);
};
const hidden = () => finish({ shown: 0, error: 'the page was hidden' });
setInterval(() => { if (document.visibilityState !== 'visible') hidden(); }, 200);
(async () => {
  for (let i = 0; i < 5; i++) await frame();
  for (const html of contents) {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    document.body.append(holder);
    const started = performance.now();
    for (let frames = 0; frames < ${shownFrames} || performance.now() - started < ${shownFor}; frames++) {
      await frame();
    }
    holder.remove();
    await frame();
  }
  finish({ shown: contents.length, error: '' });
})();
</script>`

/**
 * A page that shows the kinds at `shown`, each alone in turn, and for each
 * takes the longest WebGL pixel read and the longest gap between frames
 * while it shows: a read waits while the GPU process's main thread compiles,
 * and so does the next frame. It starts once its own first drawing has
 * settled, ten quiet reads in a row after its first second, so that what it
 * times is the kinds alone.
 */
const readingPage = (shown: ReadonlyArray<number>) =>
  `<!doctype html>
<body style="background:#fff"><p>Xrio</p><script>
const contents = ${JSON.stringify(shown.map((index) => [kinds[index]?.[0], contentOf(index)]))};
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
let finished = false;
const finish = (reading) => {
  if (finished) return;
  finished = true;
  const report = document.createElement('pre');
  report.id = 'report';
  report.setAttribute('data-reading', JSON.stringify(reading));
  document.body.append(report);
};
const hidden = () => finish({ settled: false, quiet: -1, reads: [], error: 'the page was hidden' });
setInterval(() => { if (document.visibilityState !== 'visible') hidden(); }, 200);
(async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 8;
  document.body.append(canvas);
  const gl = canvas.getContext('webgl2');
  if (gl === null) return finish({ settled: false, quiet: -1, reads: [], error: 'no WebGL 2 context' });
  const pixels = new Uint8Array(4);
  const read = () => {
    const started = performance.now();
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return performance.now() - started;
  };
  gl.clearColor(0.2, 0.4, 0.6, 1);
  const loaded = performance.now();
  let quiet = [];
  while (quiet.length < 10 && performance.now() - loaded < 10000) {
    await frame();
    const time = read();
    if (performance.now() - loaded < 1000) continue;
    quiet = time < ${quietBound} ? [...quiet, time] : [];
  }
  const reads = [];
  for (const [name, html] of contents) {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    let previous = performance.now();
    const started = previous;
    document.body.append(holder);
    let longestRead = 0;
    let longestGap = 0;
    for (let frames = 0; frames < ${shownFrames} || performance.now() - started < ${readFor}; frames++) {
      await frame();
      longestGap = Math.max(longestGap, performance.now() - previous);
      longestRead = Math.max(longestRead, read());
      previous = performance.now();
    }
    holder.remove();
    await frame();
    reads.push({ name, read: longestRead, gap: longestGap });
  }
  finish({ settled: quiet.length === 10, quiet: quiet.length > 0 ? Math.max(...quiet) : -1, reads, error: '' });
})().catch((error) => finish({ settled: false, quiet: -1, reads: [], error: String(error) }));
</script>`

/**
 * A page that copies a canvas into a WebGL texture, timing each copy to the
 * end of a pixel read, and reads each copy's first texel back: a plain copy,
 * then, where `converts`, one that converts the canvas to Display P3. Where
 * the GPU process draws the canvas, as on macOS, WebGL makes such copies on a
 * GL context of its own, which links a program for each conversion the first
 * time: on an Apple silicon Mac, a conversion to Display P3 first costs 150 ms
 * or more, and a few once compiled. On Linux the canvas is drawn in software,
 * and WebGL takes its pixels on its own context.
 */
const copyingPage = (converts: boolean) =>
  `<!doctype html>
<body style="background:#fff"><p>Xrio</p><script>
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
let finished = false;
const finish = (reading) => {
  if (finished) return;
  finished = true;
  const report = document.createElement('pre');
  report.id = 'report';
  report.setAttribute('data-reading', JSON.stringify(reading));
  document.body.append(report);
};
const failed = (error) => finish({ plain: -1, converted: -1, copies: [], error });
setInterval(() => { if (document.visibilityState !== 'visible') failed('the page was hidden'); }, 200);
(async () => {
  const source = document.createElement('canvas');
  source.width = source.height = 256;
  const context = source.getContext('2d');
  const gradient = context.createLinearGradient(0, 0, 256, 256);
  gradient.addColorStop(0, 'rgba(200,40,40,0.6)');
  gradient.addColorStop(1, 'rgba(40,40,200,0.9)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 256, 256);
  const target = document.createElement('canvas');
  target.width = target.height = 8;
  document.body.append(target);
  const gl = target.getContext('webgl2');
  if (gl === null) return failed('no WebGL 2 context');
  const pixels = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  const framebuffer = gl.createFramebuffer();
  // Times a copy, then reads its first texel back through a framebuffer, the
  // source's top left corner, so that a copy that failed or drew nothing is
  // seen.
  const copy = (space) => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.unpackColorSpace = space;
    const started = performance.now();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    sync();
    const time = performance.now() - started;
    const error = gl.getError();
    const texel = new Uint8Array(4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, texel);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteTexture(texture);
    return { space, time, error: error || gl.getError(), texel: [...texel] };
  };
  for (let i = 0; i < 20; i++) {
    await frame();
    sync();
  }
  const plain = copy('srgb');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const converted = ${converts} ? copy('display-p3') : undefined;
  finish({
    plain: plain.time,
    converted: converted?.time ?? -1,
    copies: converted === undefined ? [plain] : [plain, converted],
    error: ''
  });
})().catch((error) => failed(String(error)));
</script>`

/** Indexes of `kinds` read from a query's `show`, such as `0,5,9`. */
const shownIn = (url: URL): ReadonlyArray<number> =>
  (url.searchParams.get("show") ?? "").split(",").filter((index) => index !== "").map(Number)

/**
 * Serves the drawing page at `draw`, the reading page at `read`, the copying
 * page at `copy`, converting where `convert` is `1`, and an empty page
 * elsewhere, on 127.0.0.1.
 */
const serve = Effect.fn("RasterPipelines.serve")(function*() {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    const body = url.pathname === "/draw"
      ? drawingPage(shownIn(url))
      : url.pathname === "/read"
      ? readingPage(shownIn(url))
      : url.pathname === "/copy"
      ? copyingPage(url.searchParams.get("convert") === "1")
      : "<!doctype html><body>"
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(body)
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

const Drawn = Schema.Struct({ shown: Schema.Int, error: Schema.String })

const Copy = Schema.Struct({
  space: Schema.String,
  time: Schema.Finite,
  error: Schema.Int,
  texel: Schema.Array(Schema.Int)
})

const Copied = Schema.Struct({
  plain: Schema.Finite,
  converted: Schema.Finite,
  copies: Schema.Array(Copy),
  error: Schema.String
})

/**
 * Asserts that each of a page's `copies` made the texture: no GL error, and
 * the source's top left corner, a translucent red, as its first texel, in
 * whichever color space the copy converted to.
 */
const assertCopied = (copies: ReadonlyArray<typeof Copy.Type>) => {
  for (const { error, space, texel } of copies) {
    const [red = 0, , blue = 0, alpha = 0] = texel
    assert.strictEqual(error, 0, `the ${space} copy recorded no GL error`)
    assert.isTrue(
      alpha >= 140 && alpha <= 166 && red > blue + 50,
      `the ${space} copy holds the source's corner: ${JSON.stringify(texel)}`
    )
  }
}

// What the GPU process records each time a context's program is looked up in
// the program cache its decoder gives it: a hit, 1, or a miss, 0.
const ProgramLookup = Schema.Struct({
  name: Schema.Literal("HistogramSample"),
  args: Schema.Struct({
    chrome_histogram_sample: Schema.Struct({
      name: Schema.Literal("Gpu.PassthroughProgramCacheLoadHitInCache"),
      sample: Schema.Int
    })
  })
})

const KindRead = Schema.Struct({ name: Schema.String, read: Schema.Finite, gap: Schema.Finite })
type KindRead = typeof KindRead.Type

const Read = Schema.Struct({
  settled: Schema.Boolean,
  quiet: Schema.Finite,
  reads: Schema.Array(KindRead),
  error: Schema.String
})

// Each trial launches a browser, so that every kind is new to its GPU
// process. Trials come in pairs: one Session's page draws half the kinds, in
// an order of the pair's own, and in the pair's other trial the other half,
// so that every kind is drawn in half the trials and new in the other half.
// Eight trials give each kind four readings each way, which tells a kind read
// at a few milliseconds from one read at over a hundred without overlap.
const trials = 8

/** The indexes of `kinds` in an order `seed` gives, the same in every run. */
const shuffled = (seed: number): ReadonlyArray<number> => {
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  const order = kinds.map((_, index) => index)
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[order[i], order[j]] = [order[j] ?? 0, order[i] ?? 0]
  }
  return order
}

/** The kinds the first Session draws in trial `trial`. */
const drawnIn = (trial: number): ReadonlyArray<number> => {
  const order = shuffled(0x7a57_0000 + Math.floor(trial / 2))
  const half = order.length / 2
  return trial % 2 === 0 ? order.slice(0, half) : order.slice(half)
}

// The reading page reads the kinds in the order they are listed, in two
// pages so that each reports within the browser's event bound. The order is
// the same in every trial: what the reading Session's own earlier kinds left
// compiled is then the same whether the other Session drew a kind or not.
const readHalves: ReadonlyArray<ReadonlyArray<number>> = [0, 1].map((half) =>
  Array.from({ length: kinds.length / 2 }, (_, index) => half * kinds.length / 2 + index)
)

const navigateOptions = { maxWait: "30 seconds", until: "load" } as const

// Headless on macOS, a window that another window covers is hidden: about a
// second after its page loads, the page stops drawing and gets no more
// frames. Every window opens at the same place, so each Session's window is
// moved to a half of the screen of its own.
const placeWindow = Effect.fn("RasterPipelines.placeWindow")(
  function*(connection: Launched, page: Page.Page, half: 0 | 1) {
    const { windowId } = yield* connection.send("Browser.getWindowForTarget", { targetId: page.targetId })
    yield* connection.send("Browser.setWindowBounds", {
      windowId,
      bounds: {
        left: half * launchScreen.width / 2,
        top: 0,
        width: launchScreen.width / 2 - 60,
        height: launchScreen.height - 80,
        windowState: "normal"
      }
    })
  }
)

/**
 * One trial in `connection`'s browser, its pages served from `base`: a
 * Session's page draws the kinds at `drawn`, then stays open on an empty
 * page, so that its Session and its window live on, and another Session's
 * page reads every kind.
 */
const trial = Effect.fn("RasterPipelines.trial")(
  function*(connection: Launched, base: string, drawn: ReadonlyArray<number>) {
    const gpu = yield* gpuProcessId(connection)
    const drawing = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, drawing, 0)
    yield* Page.navigate(drawing, `${base}draw?show=${drawn.join(",")}`, navigateOptions)
    const { error: drawError, shown } = yield* reportOf(drawing, Drawn, { attribute: "data-reading" })
    assert.strictEqual(drawError, "", "the drawing page stayed visible")
    assert.strictEqual(shown, drawn.length, "the drawing page showed each of its kinds")
    yield* Page.navigate(drawing, `${base}blank`, navigateOptions)
    const reading = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, reading, 1)
    const reads: Array<KindRead> = []
    for (const half of readHalves) {
      yield* Page.navigate(reading, `${base}read?show=${half.join(",")}`, navigateOptions)
      const read = yield* reportOf(reading, Read, { attribute: "data-reading" })
      assert.strictEqual(read.error, "", "the reading page read every kind")
      assert.isTrue(read.settled, `the reading page's own drawing settled: ${JSON.stringify(read)}`)
      reads.push(...read.reads)
    }
    assert.strictEqual(yield* gpuProcessId(connection), gpu, "one GPU process ran the whole trial")
    return { reads, compositing: yield* gpuFeatureStatus(connection, "gpu_compositing") }
  },
  Effect.scoped
)

/**
 * One copying trial in `connection`'s browser, its pages served from `base`:
 * a Session's page copies a canvas into WebGL, converting it to Display P3
 * where `converts`, then stays open on an empty page; another Session's page
 * then times its own first conversion. Returns that time, and how often the
 * second page's programs were found in, or missing from, the program cache.
 */
const copyTrial = Effect.fn("RasterPipelines.copyTrial")(
  function*(connection: Launched, base: string, converts: boolean) {
    const gpu = yield* gpuProcessId(connection)
    const copying = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, copying, 0)
    yield* Page.navigate(copying, `${base}copy?convert=${converts ? 1 : 0}`, navigateOptions)
    const made = yield* reportOf(copying, Copied, { attribute: "data-reading" })
    assert.strictEqual(made.error, "", "the copying page made its copies")
    assertCopied(made.copies)
    yield* Page.navigate(copying, `${base}blank`, navigateOptions)
    const reading = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, reading, 1)
    const { events, result: read } = yield* traceDuring(
      connection,
      ["disabled-by-default-histogram_samples"],
      Page.navigate(reading, `${base}copy?convert=1`, navigateOptions).pipe(
        Effect.andThen(reportOf(reading, Copied, { attribute: "data-reading" }))
      )
    )
    assert.strictEqual(read.error, "", "the reading page made its copies")
    assertCopied(read.copies)
    assert.strictEqual(yield* gpuProcessId(connection), gpu, "one GPU process ran the whole trial")
    const lookups = events.flatMap((event) => {
      const lookup = Schema.decodeUnknownOption(ProgramLookup)(event)
      return Option.isSome(lookup) ? [lookup.value.args.chrome_histogram_sample.sample] : []
    })
    return {
      converted: read.converted,
      hits: lookups.filter((sample) => sample === 1).length,
      misses: lookups.filter((sample) => sample === 0).length
    }
  },
  Effect.scoped
)

// Where Chrome keeps what Graphite's Dawn device compiles, for later GPU
// processes and later launches.
const graphiteDawnCache = "GraphiteDawnCache"

// A crash is a sanitizer's report in an ASan build, which the ASan run would
// count against the browser.
const crashesProcesses = process.env["XRIO_BROWSER_VARIANT"] !== "asan"

/**
 * Has a page of a new Session of `connection`'s browser, served from `base`,
 * show every kind, so that the GPU process compiles what each needs.
 */
const drawEveryKind = Effect.fn("RasterPipelines.drawEveryKind")(
  function*(connection: Launched, base: string) {
    const drawing = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, drawing, 0)
    yield* Page.navigate(drawing, `${base}draw?show=${kinds.map((_, index) => index).join(",")}`, navigateOptions)
    const { error, shown } = yield* reportOf(drawing, Drawn, { attribute: "data-reading" })
    assert.strictEqual(error, "", "the drawing page stayed visible")
    assert.strictEqual(shown, kinds.length, "the drawing page showed each kind")
    return drawing
  }
)

/**
 * Crashes the GPU process of `connection`'s browser from `page`, and waits
 * for the browser to start another.
 */
const restartGpuProcess = Effect.fn("RasterPipelines.restartGpuProcess")(
  function*(connection: Launched, page: Page.Page) {
    const gpu = yield* gpuProcessId(connection)
    // Chromium handles the debug URL, without navigating, only as if typed
    // in the address bar.
    yield* Effect.ignore(page.send("Page.navigate", { url: "chrome://gpucrash/", transitionType: "address_bar" }))
    const gpus = connection.send("SystemInfo.getProcessInfo", {}).pipe(
      Effect.map(({ processInfo }) => processInfo.flatMap((process) => process.type === "GPU" ? [process.id] : []))
    )
    yield* gpus.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("100 millis"),
        until: (ids) => ids.length === 1 && ids[0] !== gpu
      }),
      Effect.timeout("20 seconds")
    )
  }
)

const median = (values: ReadonlyArray<number>): number => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length / 2
  return Number.isInteger(middle)
    ? ((sorted[middle - 1] ?? Number.NaN) + (sorted[middle] ?? Number.NaN)) / 2
    : sorted[Math.floor(middle)] ?? Number.NaN
}

// The readings of a kind, or of a conversion, taken each way: in half the
// trials each.
const readingsEachWay = trials / 2

// A kind reads warm after another Session drew it where the median of those
// readings is more than `noiseBound` under the median of the readings where no
// page had. On an Apple silicon Mac a compile costs 125 ms or more, and with
// each Session's pipelines kept apart the two medians of a WebGL conversion
// stayed within 17 ms of each other.
const noiseBound = 40
const warmerAfterOther = (afterOther: ReadonlyArray<number>, fresh: ReadonlyArray<number>): boolean =>
  median(fresh) - median(afterOther) > noiseBound

// Where the GPU process composites pages, a third of the kinds read over
// 50 ms where no page had drawn them, so that the case is seen to time the
// compile: on an Apple silicon Mac over twenty of them read over 120 ms.
const compiledBound = 50

layer(NodeServices.layer, { excludeTestServices: true })("raster pipelines", (it) => {
  it.effect(
    "kinds of content another Session's page drew first cost a Session's page what new kinds do",
    () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const byKind = new Map(
          kinds.map(([name]) => [name, { afterOther: [] as Array<KindRead>, fresh: [] as Array<KindRead> }])
        )
        const statuses = new Set<string>()
        for (let index = 0; index < trials; index++) {
          const drawnKinds = drawnIn(index)
          const drawn = new Set(drawnKinds.map((kind) => kinds[kind]?.[0]))
          const connection = yield* launch()
          const { reads, compositing } = yield* trial(connection, base, drawnKinds)
          yield* closeBrowser(connection)
          statuses.add(compositing)
          for (const read of reads) {
            const readings = byKind.get(read.name)
            if (readings !== undefined) (drawn.has(read.name) ? readings.afterOther : readings.fresh).push(read)
          }
        }
        const table = JSON.stringify([...byKind].map(([name, { afterOther, fresh }]) => ({
          name,
          afterOther: afterOther.map(({ gap, read }) => [read, gap]),
          fresh: fresh.map(({ gap, read }) => [read, gap])
        })))
        assert.strictEqual(statuses.size, 1, `every launch composited alike: ${[...statuses].join(", ")}`)
        const [status = ""] = statuses
        // On macOS the GPU process composites pages, and draws them with
        // Graphite: a launch that fell back to software would read no compile.
        if (process.platform === "darwin") {
          assert.isTrue(status.startsWith("enabled"), `on macOS, the GPU process composites pages: ${status}`)
        }
        for (const [name, { afterOther, fresh }] of byKind) {
          assert.lengthOf(afterOther, readingsEachWay, `${name} was read after another Session drew it`)
          assert.lengthOf(fresh, readingsEachWay, `${name} was read where no page had drawn it`)
        }
        const warm = [...byKind].filter(([, { afterOther, fresh }]) =>
          warmerAfterOther(afterOther.map(({ read }) => read), fresh.map(({ read }) => read)) ||
          warmerAfterOther(afterOther.map(({ gap }) => gap), fresh.map(({ gap }) => gap))
        )
        assert.deepStrictEqual(
          warm.map(([name]) => name),
          [],
          `kinds another Session drew read warm, as [read, frame gap] in ms: ${table}`
        )
        if (status.startsWith("enabled")) {
          const compiled = [...byKind].filter(([, { fresh }]) => median(fresh.map(({ read }) => read)) > compiledBound)
          assert.isAtLeast(
            compiled.length,
            kinds.length / 3,
            `where the GPU process composites pages, the reads see it compile new kinds: ${table}`
          )
        }
      }),
    900_000
  )

  // Trials alternate: in half, the first Session's page converts a copy to
  // Display P3, and in the other half it makes only a plain copy.
  it.effect(
    "a WebGL copy's conversion another Session's page made first costs a Session's page what a new one does",
    () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const afterOther: Array<number> = []
        const fresh: Array<number> = []
        const lookups: Array<{ hits: number; misses: number }> = []
        for (let index = 0; index < trials; index++) {
          const converts = index % 2 === 0
          const connection = yield* launch()
          const { converted, hits, misses } = yield* copyTrial(connection, base, converts)
          yield* closeBrowser(connection)
          ;(converts ? afterOther : fresh).push(converted)
          lookups.push({ hits, misses })
        }
        const table = JSON.stringify({ afterOther, fresh, lookups })
        assert.lengthOf(afterOther, readingsEachWay)
        assert.lengthOf(fresh, readingsEachWay)
        assert.isFalse(
          warmerAfterOther(afterOther, fresh),
          `a conversion read warm after another Session's page made one, in ms: ${table}`
        )
        // On macOS, where the GPU process draws the canvas and WebGL draws
        // on Metal, a new conversion reads over 50 ms, so that the case is
        // seen to time the compile: on an Apple silicon Mac, 150 to 190 ms.
        // There the copies' context looks its programs up in its Session's
        // own entries, which hold none of the other Session's: each trial's
        // second Session misses, and never finds one.
        if (process.platform === "darwin") {
          assert.isAbove(median(fresh), compiledBound, `on macOS, the reads see the conversion compile: ${table}`)
          assert.isTrue(
            lookups.every(({ hits, misses }) => hits === 0 && misses > 0),
            `on macOS, each second Session's copies find no program another Session's made: ${table}`
          )
        }
      }),
    300_000
  )

  it.effect(
    "keeps nothing a Session's drawing compiles in the user data directory",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const base = yield* serve()
        const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "raster-pipelines-" })
        const connection = yield* launch([], userDataDir)
        yield* drawEveryKind(connection, base).pipe(Effect.scoped)
        yield* closeBrowser(connection)
        assert.isFalse(
          yield* fileSystem.exists(join(userDataDir, graphiteDawnCache)),
          `the browser wrote no ${graphiteDawnCache}`
        )
      }),
    120_000
  )

  // A GPU process started again finds nothing an earlier one compiled: none
  // is kept for it to load.
  it.effect.skipIf(!crashesProcesses)(
    "keeps nothing a Session's drawing compiles in the user data directory across a restart of the GPU process",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const base = yield* serve()
        const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "raster-pipelines-" })
        const connection = yield* launch([], userDataDir)
        yield* Effect.gen(function*() {
          const first = yield* drawEveryKind(connection, base)
          yield* restartGpuProcess(connection, first)
        }).pipe(Effect.scoped)
        yield* drawEveryKind(connection, base).pipe(Effect.scoped)
        yield* closeBrowser(connection)
        assert.isFalse(
          yield* fileSystem.exists(join(userDataDir, graphiteDawnCache)),
          `the browser wrote no ${graphiteDawnCache}`
        )
      }),
    180_000
  )
})
