// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-ai/driver"
import { Effect, Option, Schema } from "effect"
import { createServer } from "node:http"
import { gpuFeatureStatus, gpuProcessId } from "./GpuProcess.ts"
import { closeBrowser, launch, type Launched, launchScreen } from "./Launch.ts"
import { reportOf } from "./Report.ts"
import { hostedWindows } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { differBeyond } from "./Timings.ts"
import { traceDuring } from "./Trace.ts"

// On an Apple silicon Mac, Graphite draws a path by tessellation, which
// multisamples. Where its pass draws over what the target already holds, as
// a canvas's draws do, Graphite asks Dawn to load the multisampled attachment
// from the target (`LoadOp::ExpandResolveTexture`), and Dawn's Metal backend
// does it with a pipeline of its own, compiled the first time a pass of the
// same color format, depth-stencil format and sample count needs it, and kept
// for the whole device, which every Session's drawing shares. A page chooses
// the color format through its canvas: 8-bit by default, half float with
// `colorType: 'float16'`.
const keys = ["unorm8", "float16"] as const
type Key = (typeof keys)[number]

const isKey = (value: string): value is Key => keys.some((key) => key === value)

// The page's side: a canvas of the key's format, and a star with a curve, a
// path rather than a rect or a round rect, so that Graphite draws it by
// tessellation.
const canvasScript = `
const settings = { unorm8: {}, float16: { colorType: 'float16' } };
const makeCanvas = (key) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 400;
  document.body.append(canvas);
  const context = canvas.getContext('2d', settings[key]);
  const attributes = context?.getContextAttributes?.() ?? {};
  const chosen = attributes.colorType ?? 'unorm8';
  return { canvas, context, supported: context !== null && chosen === key };
};
const drawStar = (context, turn) => {
  context.fillStyle = ['#36c', '#c63', '#3c6'][turn % 3];
  context.beginPath();
  for (let i = 0; i < 10; i++) {
    const radius = i % 2 === 0 ? 180 : 70;
    const angle = (i / 10) * 2 * Math.PI + turn * 0.2;
    const x = 200 + radius * Math.cos(angle);
    const y = 200 + radius * Math.sin(angle);
    if (i === 0) context.moveTo(x, y);
    else if (i === 5) context.bezierCurveTo(260, 60, 140, 340, x, y);
    else context.lineTo(x, y);
  }
  context.closePath();
  context.fill();
};`

// How long a page shows each draw, and how long the reading page reads after
// one. A pass is encoded on the GPU process's main thread once the frame that
// holds it is drawn, and a compile there holds that thread and the page's next
// frames. A page shows each draw for at least `shownFrames` frames, since the
// callback of a frame's second successor runs after that frame was drawn, and
// for `shownFor` ms; the reading page reads for 400 ms, past the compile's
// 100 ms or so.
const shownFor = 300
const readFor = 400
const shownFrames = 3

// A WebGL pixel read under this is quiet: on an Apple silicon Mac and on Linux,
// quiet reads take under 4 ms.
const quietBound = 20

const prelude = `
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
${canvasScript}`

/** A page that draws a star twice on a canvas of each key in `drawn`, showing each draw. */
const drawingPage = (drawn: ReadonlyArray<Key>) =>
  `<!doctype html>
<body style="background:#fff"><p>Xrio</p><script>
${prelude}
setInterval(() => { if (document.visibilityState !== 'visible') finish({ drawn: [], error: 'the page was hidden' }); }, 200);
const show = async () => {
  const started = performance.now();
  for (let frames = 0; frames < ${shownFrames} || performance.now() - started < ${shownFor}; frames++) {
    await frame();
  }
};
(async () => {
  for (let i = 0; i < 5; i++) await frame();
  const drawn = [];
  for (const key of ${JSON.stringify(drawn)}) {
    const { context, supported } = makeCanvas(key);
    if (supported) {
      drawStar(context, 0);
      await show();
      drawStar(context, 1);
      await show();
    }
    drawn.push({ key, supported });
  }
  finish({ drawn, error: '' });
})().catch((error) => finish({ drawn: [], error: String(error) }));
</script>`

/**
 * A page that, once its own first drawing has settled, ten quiet reads in a
 * row after its first second, draws a star on a new canvas of each key and
 * takes the longest WebGL pixel read and the longest gap between frames while
 * it shows: a read waits while the GPU process's main thread compiles, and so
 * does the next frame.
 */
const readingPage = `<!doctype html>
<body style="background:#fff"><p>Xrio</p><script>
${prelude}
const failed = (error) => finish({ settled: false, reads: [], error });
setInterval(() => { if (document.visibilityState !== 'visible') failed('the page was hidden'); }, 200);
(async () => {
  const target = document.createElement('canvas');
  target.width = target.height = 8;
  document.body.append(target);
  const gl = target.getContext('webgl2');
  if (gl === null) return failed('no WebGL 2 context');
  const pixels = new Uint8Array(4);
  const read = () => {
    const started = performance.now();
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return performance.now() - started;
  };
  gl.clearColor(0.2, 0.4, 0.6, 1);
  const settle = async (minimum) => {
    const started = performance.now();
    let quiet = 0;
    while (quiet < 10 && performance.now() - started < 10000) {
      await frame();
      const time = read();
      if (performance.now() - started < minimum) continue;
      quiet = time < ${quietBound} ? quiet + 1 : 0;
    }
    return quiet === 10;
  };
  let settled = await settle(1000);
  const reads = [];
  for (const key of ${JSON.stringify(keys)}) {
    const { context, supported } = makeCanvas(key);
    if (!supported) {
      reads.push({ key, supported, read: -1, gap: -1 });
      continue;
    }
    await frame();
    let previous = performance.now();
    const started = previous;
    drawStar(context, 1);
    let longestRead = 0;
    let longestGap = 0;
    for (let frames = 0; frames < ${shownFrames} || performance.now() - started < ${readFor}; frames++) {
      await frame();
      longestGap = Math.max(longestGap, performance.now() - previous);
      longestRead = Math.max(longestRead, read());
      previous = performance.now();
    }
    reads.push({ key, supported, read: longestRead, gap: longestGap });
    settled = (await settle(${shownFor})) && settled;
  }
  finish({ settled, reads, error: '' });
})().catch((error) => failed(String(error)));
</script>`

/** Serves the drawing page at `draw?keys=...`, the reading page at `read`, and an empty page elsewhere. */
const serve = Effect.fn("ExpandResolve.serve")(function*() {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    const drawn = (url.searchParams.get("keys") ?? "").split(",").filter(isKey)
    const body = url.pathname === "/draw"
      ? drawingPage(drawn)
      : url.pathname === "/read"
      ? readingPage
      : "<!doctype html><body>"
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(body)
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

const Drawn = Schema.Struct({
  drawn: Schema.Array(Schema.Struct({ key: Schema.String, supported: Schema.Boolean })),
  error: Schema.String
})

const KeyRead = Schema.Struct({
  key: Schema.String,
  supported: Schema.Boolean,
  read: Schema.Finite,
  gap: Schema.Finite
})
type KeyRead = typeof KeyRead.Type

const Read = Schema.Struct({ settled: Schema.Boolean, reads: Schema.Array(KeyRead), error: Schema.String })

const navigateOptions = { maxWait: "30 seconds", until: "load" } as const

// Headless on macOS, a window that another window covers is hidden and its
// page gets no more frames, so each Session's window gets a half of the
// screen of its own.
const placeWindow = Effect.fn("ExpandResolve.placeWindow")(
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

/** Has `page`, at the screen's `half`, draw over canvases of `drawn`, and returns what it drew. */
const drawOn = Effect.fn("ExpandResolve.drawOn")(
  function*(connection: Launched, base: string, drawn: ReadonlyArray<Key>, half: 0 | 1) {
    const page = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, page, half)
    yield* Page.navigate(page, `${base}draw?keys=${drawn.join(",")}`, navigateOptions)
    const report = yield* reportOf(page, Drawn, { attribute: "data-reading" })
    assert.strictEqual(report.error, "", "the drawing page stayed visible")
    // Its Session and window live on, on an empty page.
    yield* Page.navigate(page, `${base}blank`, navigateOptions)
    return report.drawn
  }
)

/**
 * One trial: a Session's page draws over a canvas of `drawn`, and another
 * Session's page then reads its first draw over a canvas of each key.
 */
const trial = Effect.fn("ExpandResolve.trial")(
  function*(connection: Launched, base: string, drawn: Key) {
    const gpu = yield* gpuProcessId(connection)
    const shown = yield* drawOn(connection, base, [drawn], 0)
    const reading = yield* Page.open(yield* BrowserContext.make(connection))
    yield* placeWindow(connection, reading, 1)
    yield* Page.navigate(reading, `${base}read`, navigateOptions)
    const read = yield* reportOf(reading, Read, { attribute: "data-reading" })
    assert.strictEqual(read.error, "", "the reading page read every key")
    assert.isTrue(read.settled, `the reading page's own drawing settled: ${JSON.stringify(read)}`)
    assert.strictEqual(yield* gpuProcessId(connection), gpu, "one GPU process ran the whole trial")
    return {
      drewOver: shown.some(({ supported }) => supported) ? Option.some(drawn) : Option.none<Key>(),
      reads: read.reads,
      compositing: yield* gpuFeatureStatus(connection, "gpu_compositing"),
      graphite: yield* gpuFeatureStatus(connection, "skia_graphite")
    }
  },
  Effect.scoped
)

// Each trial launches a browser, so that nothing is compiled in its GPU
// process but what the launch itself compiles. The first Session draws over
// a canvas of one key, alternating from trial to trial, so that each key gets
// six readings after another Session drew over a canvas of it and six where
// none had.
const trials = 12
const readingsEachWay = trials / 2

// As RasterPipelines: the two groups differ where their medians lie more
// than this apart, or a reading of either lies more than this outside the
// other's range. Before the pipelines were compiled at start, a float16
// canvas's first draw read 44 to 74 ms after another Session's and 85 to 123
// where none had.
const noiseBound = 40

// Dawn traces each function its Metal backend makes, with the label of its
// shader module. Graphite labels every module it compiles; Dawn's own
// pipelines label none, so on Graphite's device an unlabeled function is one
// of Dawn's own.
const CreateFunction = Schema.Struct({
  name: Schema.Literal("metal::ShaderModule::CreateFunction"),
  ph: Schema.String,
  args: Schema.optional(Schema.Struct({ label: Schema.optional(Schema.String) }))
})

/** The labels of the functions Dawn's Metal backend began making in `events`. */
const functionLabels = (events: ReadonlyArray<unknown>): ReadonlyArray<string> =>
  events.flatMap((event) => {
    const made = Schema.decodeUnknownOption(CreateFunction)(event)
    return Option.isSome(made) && (made.value.ph === "X" || made.value.ph === "B")
      ? [made.value.args?.label ?? ""]
      : []
  })

const isDawns = (label: string) => label === "" || label === "None"

layer(NodeServices.layer, { excludeTestServices: true })("Expand-resolve pipelines", (it) => {
  // As RasterPipelines' kinds case, which a hosted Windows runner skips for
  // its noise.
  it.effect.skipIf(hostedWindows)(
    "a canvas's first path costs a Session's page what it does where no page drew over a canvas of its format",
    () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const byKey = new Map(
          keys.map((key) => [key, { afterOther: [] as Array<KeyRead>, fresh: [] as Array<KeyRead> }])
        )
        const statuses = new Set<string>()
        const graphite = new Set<string>()
        for (let index = 0; index < trials; index++) {
          const connection = yield* launch()
          const result = yield* trial(connection, base, keys[index % 2] ?? "unorm8")
          yield* closeBrowser(connection)
          statuses.add(result.compositing)
          graphite.add(result.graphite)
          for (const read of result.reads) {
            const readings = isKey(read.key) ? byKey.get(read.key) : undefined
            if (readings === undefined || !read.supported) continue
            if (Option.getOrUndefined(result.drewOver) === read.key) readings.afterOther.push(read)
            else readings.fresh.push(read)
          }
        }
        const table = JSON.stringify([...byKey].map(([key, { afterOther, fresh }]) => ({
          key,
          afterOther: afterOther.map(({ gap, read }) => [read, gap]),
          fresh: fresh.map(({ gap, read }) => [read, gap])
        })))
        yield* Effect.logInfo(`[first read, frame gap] in ms by key: ${table}`)
        assert.strictEqual(statuses.size, 1, `every launch composited alike: ${[...statuses].join(", ")}`)
        // Every system's canvases take both formats, so every key reads each
        // way, and none passes unread.
        for (const [key, { afterOther, fresh }] of byKey) {
          assert.lengthOf(afterOther, readingsEachWay, `${key} was read after another Session drew over it: ${table}`)
          assert.lengthOf(fresh, readingsEachWay, `${key} was read where no page had drawn over it: ${table}`)
        }
        // On macOS the GPU process composites pages and draws canvases with
        // Graphite over Dawn, whose pipelines the case times.
        if (process.platform === "darwin") {
          const [status = ""] = statuses
          assert.isTrue(status.startsWith("enabled"), `on macOS, the GPU process composites pages: ${status}`)
          assert.deepStrictEqual([...graphite], ["enabled_on"], "on macOS, every launch draws with Graphite")
        }
        const apart = [...byKey].filter(([, { afterOther, fresh }]) =>
          differBeyond(noiseBound, afterOther.map(({ read }) => read), fresh.map(({ read }) => read)) ||
          differBeyond(noiseBound, afterOther.map(({ gap }) => gap), fresh.map(({ gap }) => gap))
        )
        assert.deepStrictEqual(
          apart.map(([key]) => key),
          [],
          `keys read otherwise after another Session drew over a canvas of theirs than new, as [first read, frame gap] in ms: ${table}`
        )
      }),
    600_000
  )

  // Only macOS draws pages with Graphite over Dawn's Metal backend.
  it.effect.skipIf(process.platform !== "darwin")(
    "makes none of Dawn's own pipelines for Sessions' paths over canvases of either format",
    () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const connection = yield* launch()
        const labels = yield* traceDuring(
          connection,
          ["gpu.dawn"],
          Effect.gen(function*() {
            yield* drawOn(connection, base, keys, 0)
            yield* drawOn(connection, base, keys.toReversed(), 1)
          }).pipe(Effect.scoped)
        ).pipe(Effect.map(({ events }) => functionLabels(events)))
        yield* closeBrowser(connection)
        // The Sessions' own pipelines are compiled for them, so a trace that
        // reads none would not see Dawn's either.
        assert.isAbove(
          labels.filter((label) => !isDawns(label)).length,
          0,
          "the trace read the Sessions' own functions"
        )
        assert.deepStrictEqual(labels.filter(isDawns), [], "Dawn made functions of its own while Sessions drew")
      }),
    120_000
  )
})
