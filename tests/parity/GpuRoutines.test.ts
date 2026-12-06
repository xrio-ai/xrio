// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { gpuAttributes } from "./GpuProcess.ts"
import { browserEventBound, closeBrowser, launch, type Launched } from "./Launch.ts"
import { reportOf } from "./Report.ts"
import { crossSite } from "./Server.ts"
import { withoutSwiftShader } from "./Skips.ts"
import { markProcesses, traceDuring } from "./Trace.ts"

class GpuRoutinesTestError extends Schema.TaggedError<GpuRoutinesTestError>()("GpuRoutinesTestError", {
  message: Schema.String
}) {}

// The device under WebGL compiles a routine the first time work uses a state,
// such as a sampler's filtering or a draw's cull mode, and keeps it for later
// work. Each page first does its kind of work with base states, so that what
// stays to time is the routines its chosen states need. It then times that
// work, up to a read of its result, with the states `states` names, and again
// with the same states, when the routines are warm.
const page = `<!doctype html>
<body><script>
performance.mark('xrio-gpu-routines');
const parameters = new URL(location.href).searchParams;
const kind = parameters.get('kind');
const states = parameters.get('states').split(',').map(Number);
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 8;
document.body.append(canvas);
const gl = canvas.getContext('webgl2');
const pixels = new Uint8Array(4);
const time = work => {
  const started = performance.now();
  work();
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return performance.now() - started;
};
const use = (vertex, fragment) => {
  const program = gl.createProgram();
  [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].forEach(([type, source]) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, '#version 300 es\\nprecision highp float;\\n' + source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  });
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  return program;
};
// Each kind's work with a list of states: the base states first, so that only
// the chosen states' routines are left to compile.
const kinds = {
  // Sixteen units sample one texture, each through a sampler of its own, so
  // that one draw needs a sampling routine for each sampler state: a state
  // is a minification and magnification filter and three wrap modes.
  sampling() {
    const units = 16;
    const program = use('in vec2 p; void main() { gl_Position = vec4(p, 0, 1); }',
      Array.from({ length: units }, (_, unit) => 'uniform sampler2D t' + unit + ';').join('') +
      'out vec4 color; void main() { vec2 c = gl_FragCoord.xy / 8.0; color = ' +
      Array.from({ length: units }, (_, unit) => 'texture(t' + unit + ', c)').join(' + ') + '; }');
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64).fill(8));
    gl.generateMipmap(gl.TEXTURE_2D);
    for (let unit = 0; unit < units; unit++) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(gl.getUniformLocation(program, 't' + unit), unit);
    }
    const minFilters = [gl.NEAREST, gl.LINEAR, gl.NEAREST_MIPMAP_NEAREST, gl.LINEAR_MIPMAP_NEAREST,
      gl.NEAREST_MIPMAP_LINEAR, gl.LINEAR_MIPMAP_LINEAR];
    const wraps = [gl.CLAMP_TO_EDGE, gl.REPEAT, gl.MIRRORED_REPEAT];
    const sampler = state => {
      const made = gl.createSampler();
      gl.samplerParameteri(made, gl.TEXTURE_MIN_FILTER, minFilters[state % 6]);
      gl.samplerParameteri(made, gl.TEXTURE_MAG_FILTER, [gl.NEAREST, gl.LINEAR][Math.floor(state / 6) % 2]);
      gl.samplerParameteri(made, gl.TEXTURE_WRAP_S, wraps[Math.floor(state / 12) % 3]);
      gl.samplerParameteri(made, gl.TEXTURE_WRAP_T, wraps[Math.floor(state / 36) % 3]);
      gl.samplerParameteri(made, gl.TEXTURE_WRAP_R, wraps[Math.floor(state / 108) % 3]);
      return made;
    };
    return list => {
      list.forEach((state, unit) => gl.bindSampler(unit, sampler(state)));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
  },
  // A cull mode and, with no depth buffer, a depth bias change only the
  // routine that sets up each primitive. States 0 to 15 draw triangles by cull
  // mode and depth bias; 16 to 19 lines and 20 to 23 points by cull mode.
  // Each state is a draw of its own, and on a busy host each draw waits for
  // the device's threads, warm or not. The routine sets up every interpolated
  // vector the fragment shader reads, so the fifteen that WebGL 2 guarantees
  // every device, all read, make it take several times as long to compile as
  // none would, and the compiles, not the waits, set a cold page's time.
  setup() {
    const vectors = Array.from({ length: 15 }, (_, index) => index);
    use('in vec2 p;' + vectors.map(index => 'out vec4 v' + index + ';').join('') +
      ' void main() { gl_Position = vec4(p, 0, 1); gl_PointSize = 4.0;' +
      vectors.map(index => 'v' + index + ' = vec4(p, ' + index + ', 1);').join('') + ' }',
      vectors.map(index => 'in vec4 v' + index + ';').join('') + 'out vec4 color; void main() { color = vec4(0.5)' +
      vectors.map(index => ' + v' + index).join('') + '; }');
    const culls = [null, gl.FRONT, gl.BACK, gl.FRONT_AND_BACK];
    const draw = state => {
      const cull = culls[state < 16 ? state % 4 : (state - 16) % 4];
      const bias = state < 16 ? Math.floor(state / 4) : 0;
      if (cull === null) gl.disable(gl.CULL_FACE); else { gl.enable(gl.CULL_FACE); gl.cullFace(cull); }
      if (bias === 0) gl.disable(gl.POLYGON_OFFSET_FILL); else {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(bias & 2 ? 1 : 0, bias & 1 ? 1 : 0);
      }
      gl.drawArrays(state < 16 ? gl.TRIANGLES : state < 20 ? gl.LINES : gl.POINTS, 0, 3);
    };
    [0, 16, 20].forEach(draw);
    return list => list.forEach(draw);
  },
  // generateMipmap blits each level from the one above, with a routine for
  // each format and target: state 13 * target + format.
  blit() {
    gl.getExtension('EXT_color_buffer_float');
    const formats = [gl.RGBA8, gl.R8, gl.RG8, gl.RGB8, gl.SRGB8_ALPHA8, gl.RGB565, gl.RGBA4, gl.RGB5_A1,
      gl.RGB10_A2, gl.R16F, gl.RG16F, gl.RGBA16F, gl.R11F_G11F_B10F];
    const targets = [gl.TEXTURE_2D, gl.TEXTURE_3D, gl.TEXTURE_2D_ARRAY, gl.TEXTURE_CUBE_MAP];
    // Made before any timing, so that only the blits are timed.
    const textures = new Map([0, ...states].map(state => {
      const target = targets[Math.floor(state / formats.length)];
      const texture = gl.createTexture();
      gl.bindTexture(target, texture);
      if (target === gl.TEXTURE_2D || target === gl.TEXTURE_CUBE_MAP) {
        gl.texStorage2D(target, 4, formats[state % formats.length], 8, 8);
      } else {
        gl.texStorage3D(target, 4, formats[state % formats.length], 8, 8, 8);
      }
      return [state, [target, texture]];
    }));
    return list => {
      list.forEach(state => {
        const [target, texture] = textures.get(state);
        gl.bindTexture(target, texture);
        gl.generateMipmap(target);
      });
      gl.finish();
    };
  }
};
const work = kinds[kind]();
const base = time(() => work([0]));
const chosen = time(() => work(states));
// Warm work costs a few tenths of a millisecond, so on a busy host what each
// time holds is mostly waiting, which only ever adds: its fastest of three is
// the closest to its own cost.
const again = Math.min(...[0, 1, 2].map(() => time(() => work(states))));
const report = document.createElement('pre');
report.id = 'report';
report.setAttribute('data-reading', JSON.stringify({ base, chosen, again, error: gl.getError() }));
document.body.append(report);
</script>`

const serve = Effect.fn("GpuRoutines.serve")(function*() {
  const server = createServer((request, response) => {
    if (request.url === "/blank") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>")
      return
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(page)
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number, GpuRoutinesTestError>((resume) => {
      const onError = (error: Error) => resume(Effect.fail(new GpuRoutinesTestError({ message: error.message })))
      server.once("error", onError)
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError)
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new GpuRoutinesTestError({ message: "The GPU fixture has no port" }))
            : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  return `http://127.0.0.1:${port}/`
})

const Reading = Schema.Struct({
  base: Schema.Number,
  chosen: Schema.Number,
  again: Schema.Number,
  error: Schema.Int
})

/** A page's times for its kind of work with `states`, and the renderers that ran it. */
const measure = Effect.fn("GpuRoutines.measure")(
  function*(connection: Connection.Connection, opened: Page.Page, url: string) {
    const { result: reading, events } = yield* traceDuring(
      connection,
      ["blink.user_timing"],
      Effect.gen(function*() {
        yield* Page.navigate(opened, url, { maxWait: "30 seconds", until: "load" })
        // Each measure navigates a page just opened, which has no report of
        // its own before the fixture writes one.
        return yield* reportOf(opened, Reading, { attribute: "data-reading" })
      })
    )
    assert.strictEqual(reading.error, 0, "the fixture's WebGL ran without an error")
    return { ...reading, rendererPids: markProcesses(events, "xrio-gpu-routines") }
  }
)

/** Waits until none of the renderer processes `pids` remains. */
const untilRenderersEnd = Effect.fn("GpuRoutines.untilRenderersEnd")(
  function*(connection: Connection.Connection, pids: ReadonlyArray<number>) {
    while (true) {
      const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
      if (!processInfo.some((process) => pids.includes(process.id))) return
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout(browserEventBound)
)

const median = (values: ReadonlyArray<number>): number => {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN
}

const fastest = (values: ReadonlyArray<number>): number => Math.min(...values)

// Each trial starts a browser, so that every chosen state is new to its GPU
// process. A trial's readings come from that one browser, seconds apart, so
// each is held against its own trial's cold reading, whatever load the other
// trials had. A busy host only ever adds time: that work is warm is read from
// the trial where its share of the cold time is smallest, which slow warm
// readings cannot decide, and that it is cold from the median share. A page
// that compiled again reads cold too, and one trial's cold readings stay
// close: on a host busy with other browser tests, one was under a third of
// the other in 13 of about 10,000 trials.
const trials = 3

/** `trial`'s results in `trials` browsers, each started for it and closed after it. */
const inTrials = Effect.fn("GpuRoutines.inTrials")(
  function*<A, E, R>(trial: (connection: Launched, index: number) => Effect.Effect<A, E, R>) {
    return yield* Effect.forEach(
      Array.from({ length: trials }, (_, index) => index),
      (index) =>
        Effect.gen(function*() {
          const connection = yield* launch()
          const result = yield* trial(connection, index)
          yield* closeBrowser(connection)
          return result
        })
    )
  }
)

/** The answer of `onSwiftShader`, once it has been read for this file. */
let readOnSwiftShader: boolean | undefined

/**
 * Whether the browser's GPU process runs GL on SwiftShader, whose routines
 * these cases time, read once for the file from a browser started and closed
 * for the question: headless on Linux it does, and on macOS ANGLE runs on
 * Metal.
 */
const onSwiftShader = Effect.suspend(() =>
  readOnSwiftShader !== undefined
    ? Effect.succeed(readOnSwiftShader)
    : Effect.scoped(Effect.gen(function*() {
      const connection = yield* launch()
      const { glRenderer } = yield* gpuAttributes(connection)
      yield* closeBrowser(connection)
      readOnSwiftShader = glRenderer.includes("SwiftShader")
      return readOnSwiftShader
    }))
)

/** The fixture page at `origin`, doing `kind`'s work with `states`. */
const pageUrl = (origin: string, kind: string, states: ReadonlyArray<number>) =>
  `${origin}?kind=${kind}&states=${states.join(",")}`

// The routines one page's chosen states need cost several milliseconds to
// compile on the CI runners, against a few tenths of one for warm work; a
// third of the cold time tells the two apart with room for a loaded runner.
const warmShare = 1 / 3

const cases = [
  {
    kind: "sampling",
    work: "sampler states",
    held: Array.from({ length: 16 }, (_, index) => index + 1),
    fresh: Array.from({ length: 16 }, (_, index) => index + 17)
  },
  {
    kind: "setup",
    work: "cull modes and depth biases",
    held: [1, 2, 3, 5, 6, 7, 17],
    fresh: [9, 10, 11, 13, 14, 15, 21]
  },
  { kind: "blit", work: "mipmap blits", held: [1, 2, 11, 14, 27, 40], fresh: [5, 9, 12, 18, 31, 44] }
] as const

layer(NodeServices.layer, { excludeTestServices: true })("GPU routines", (it) => {
  for (const { kind, work, held, fresh } of cases) {
    it.effect(
      `${work} another Session's live context used cost a Session what new ones do, and its renderers share them`,
      (test) =>
        Effect.gen(function*() {
          test.skip(!(yield* onSwiftShader), withoutSwiftShader)
          const base = yield* serve()
          const results = yield* inTrials((connection, trial) =>
            Effect.gen(function*() {
              const session = yield* BrowserContext.make(connection)
              // The holder's page stays open, so its context lives on.
              const holder = yield* measure(connection, yield* Page.open(session), pageUrl(base, kind, held))
              const other = yield* Page.open(yield* BrowserContext.make(connection))
              const control = yield* Page.open(yield* BrowserContext.make(connection))
              // Which of the two runs first alternates, so that neither gains
              // from what the other leaves warm in the process.
              const [shared, unused] = trial % 2 === 0
                ? [
                  yield* measure(connection, other, pageUrl(base, kind, held)),
                  yield* measure(connection, control, pageUrl(base, kind, fresh))
                ]
                : yield* Effect.gen(function*() {
                  const unusedReading = yield* measure(connection, control, pageUrl(base, kind, fresh))
                  return [yield* measure(connection, other, pageUrl(base, kind, held)), unusedReading] as const
                })
              // Another renderer of the holder's Session: its page is on another
              // site.
              const sibling = yield* measure(
                connection,
                yield* Page.open(session),
                pageUrl(crossSite(base), kind, held)
              )
              assert.notDeepEqual(sibling.rendererPids, holder.rendererPids, "the other site's page has a renderer")
              return { holder, shared, unused, sibling }
            })
          )
          const warm = fastest(results.map((result) => result.unused.again / result.unused.chosen))
          const shared = median(results.map((result) => result.shared.chosen / result.unused.chosen))
          const sibling = fastest(results.map((result) => result.sibling.chosen / result.unused.chosen))
          const times = JSON.stringify(
            results.map((result) => [
              result.holder.chosen,
              result.shared.chosen,
              result.unused.chosen,
              result.sibling.chosen,
              result.unused.again
            ])
          )
          assert.isBelow(warm, warmShare, `new ${work} compile, and are warm the second time: ${times}`)
          assert.isAbove(shared, warmShare, `another Session's live context leaves a Session nothing to save: ${times}`)
          assert.isBelow(sibling, warmShare, `another renderer of the Session finds its routines: ${times}`)
        }),
      120_000
    )
  }

  it.effect(
    "keeps a Session's routines between its pages, as Chrome keeps a profile's",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onSwiftShader), withoutSwiftShader)
        const [{ held, fresh }] = cases
        const base = yield* serve()
        const results = yield* inTrials((connection) =>
          Effect.gen(function*() {
            const session = yield* BrowserContext.make(connection)
            const first = yield* Effect.scoped(
              Effect.flatMap(
                Page.open(session),
                (opened) => measure(connection, opened, pageUrl(base, "sampling", held))
              )
            )
            assert.lengthOf(first.rendererPids, 1)
            // The Session's only page has closed. Another Session's page takes the
            // spare renderer Chrome keeps for the last BrowserContext that navigated,
            // so none of this Session's renderers remains.
            yield* Page.navigate(yield* Page.open(yield* BrowserContext.make(connection)), `${base}blank`, {
              maxWait: browserEventBound,
              until: "load"
            })
            yield* untilRenderersEnd(connection, first.rendererPids)
            const later = yield* measure(connection, yield* Page.open(session), pageUrl(base, "sampling", held))
            const unused = yield* measure(connection, yield* Page.open(session), pageUrl(base, "sampling", fresh))
            return { first, later, unused }
          })
        )
        const times = JSON.stringify(
          results.map((result) => [result.first.chosen, result.later.chosen, result.unused.chosen])
        )
        assert.isBelow(
          fastest(results.map((result) => result.later.chosen / result.unused.chosen)),
          warmShare,
          `a later page of the Session finds them: ${times}`
        )
      }),
    120_000
  )
})
