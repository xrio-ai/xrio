// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Option, Schema } from "effect"
import { randomInt } from "node:crypto"
import { createServer } from "node:http"
import { join } from "node:path"
import { output } from "../leaks/Command.ts"
import { macBrowser } from "../leaks/MacBrowser.ts"
import { gpuAttributes } from "./GpuProcess.ts"
import { browserEventBound, closeBrowser, launch, type Launched } from "./Launch.ts"
import { reportOf } from "./Report.ts"
import { hostedWindows } from "./Scheduling.ts"
import { crossSite } from "./Server.ts"
import { withoutDirect3D11, withoutMetal, withoutSwiftShader } from "./Skips.ts"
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
  },
  // copyTexImage2D from the RGBA8 default framebuffer into a format that
  // CopySubresourceRegion cannot take, which ANGLE's Direct3D 11 backend
  // draws with a shader of its blitter for that pair of formats. State 0,
  // RGBA8 into RGBA8, is a plain copy.
  copy() {
    const formats = [gl.RGBA8, gl.R8, gl.RG8, gl.ALPHA, gl.RGB8, gl.LUMINANCE, gl.LUMINANCE_ALPHA];
    return list => list.forEach(state => {
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.copyTexImage2D(gl.TEXTURE_2D, 0, formats[state], 0, 0, 8, 8, 0);
    });
  },
  // A masked clear of 1 to 8 RGBA8 targets at once, which ANGLE's Direct3D 11
  // backend draws with its clearer's shader for that count. State 0 is an
  // unmasked clear of one target, which Direct3D clears itself.
  clear() {
    return list => {
      list.forEach(state => {
        const count = Math.max(state, 1);
        const framebuffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        const buffers = Array.from({ length: count }, (_, index) => {
          const texture = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, texture, 0);
          return gl.COLOR_ATTACHMENT0 + index;
        });
        gl.drawBuffers(buffers);
        gl.colorMask(true, true, true, state === 0);
        gl.clearColor(0.2, 0.4, 0.6, 0.8);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.colorMask(true, true, true, true);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    };
  },
  // Blits between framebuffers: 0 resolves a multisampled color buffer,
  // which Direct3D resolves itself; 1 a multisampled depth buffer, 2 a
  // multisampled stencil buffer and 4 both, which ANGLE's Direct3D 11 backend
  // resolves with its blitter's shaders; 3 stretches color with a linear
  // filter.
  resolve() {
    const buffer = (format, samples, size) => {
      const made = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, made);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, size, size);
      return made;
    };
    const framebuffer = (attachment, renderbuffer) => {
      const made = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, made);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, renderbuffer);
      return made;
    };
    const shapes = [
      [gl.COLOR_ATTACHMENT0, gl.RGBA8, gl.COLOR_BUFFER_BIT, 4, 4],
      [gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24, gl.DEPTH_BUFFER_BIT, 4, 4],
      [gl.DEPTH_STENCIL_ATTACHMENT, gl.DEPTH24_STENCIL8, gl.STENCIL_BUFFER_BIT, 4, 4],
      [gl.COLOR_ATTACHMENT0, gl.RGBA8, gl.COLOR_BUFFER_BIT, 0, 8],
      [gl.DEPTH_STENCIL_ATTACHMENT, gl.DEPTH24_STENCIL8, gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT, 4, 4]
    ];
    return list => {
      list.forEach(state => {
        const [attachment, format, bits, samples, size] = shapes[state];
        const read = framebuffer(attachment, buffer(format, samples, 4));
        gl.clearDepth(0.5);
        gl.clearStencil(3);
        gl.clear(bits);
        const draw = framebuffer(attachment, buffer(format, 0, size));
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
        gl.blitFramebuffer(0, 0, 4, 4, 0, 0, size, size, bits, state === 3 ? gl.LINEAR : gl.NEAREST);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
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

// ANGLE on Metal compiles each shader's Metal source into a library, the
// costliest step of a link there, and keeps the libraries it compiled. The
// page first links and draws with a small shader, so that what stays to time
// is the library of a fragment shader whose constants `seed` draws, a source
// no device has compiled before when the seed is new. It then times the same
// source's link again, a new program each time, when its library is warm.
// With `settle`, the page links only once two frames have drawn and a second
// has passed, when the browser's own drawing of the page has ended. It marks
// where each timed span starts and ends, so that a trace shows what the GPU
// process ran meanwhile.
const metalPage = `<!doctype html>
<body><script>
performance.mark('xrio-gpu-routines');
const parameters = new URL(location.href).searchParams;
const seed = Number(parameters.get('seed'));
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
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
const draw = fragment => {
  const program = gl.createProgram();
  [[gl.VERTEX_SHADER, 'in vec2 p; void main() { gl_Position = vec4(p, 0, 1); }'],
    [gl.FRAGMENT_SHADER, fragment]].forEach(([type, source]) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, '#version 300 es\\nprecision highp float;\\n' + source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  });
  gl.bindAttribLocation(program, 0, 'p');
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.uniform1f(gl.getUniformLocation(program, 'u'), 1);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
};
// Three hundred steps, each a function of the last with two constants of
// its own, which the compiler cannot fold since the first depends on a
// uniform: tens of milliseconds of Metal's compiler for a new seed.
const shader = from => {
  let state = from >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (0.5 + state / 4294967296).toFixed(6);
  };
  const steps = Array.from({ length: 300 }, (_, index) =>
    'x = ' + ['sin', 'cos', 'fract', 'sqrt'][index % 4] + '(abs(x * ' + next() + ' + ' + next() + '));');
  return 'uniform float u; out vec4 color; void main() { float x = gl_FragCoord.x * u; ' +
    steps.join(' ') + ' color = vec4(x); }';
};
const run = () => {
  const base = time(() => draw('uniform float u; out vec4 color; void main() { color = vec4(u); }'));
  performance.mark('xrio-chosen-start');
  const chosen = time(() => draw(shader(seed)));
  performance.mark('xrio-chosen-end');
  performance.mark('xrio-again-start');
  const again = Math.min(...[0, 1, 2].map(() => time(() => draw(shader(seed)))));
  performance.mark('xrio-again-end');
  const report = document.createElement('pre');
  report.id = 'report';
  report.setAttribute('data-reading', JSON.stringify({ base, chosen, again, error: gl.getError() }));
  document.body.append(report);
};
if (parameters.has('settle')) {
  requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(run, 1000)));
} else {
  run();
}
</script>`

// On Metal, Xrio Browser gives the compiler the macro XRIO_LIBRARY_CACHE with
// every shader library, a number that differs by Session. A page's shader
// asks for it both ways it could be read: its preprocessor's #ifdef, and a
// variable of its own of that name, which keeps the page's value only while
// the macro cannot replace it. Green with full alpha where neither reaches it.
const markerPage = `<!doctype html>
<body><script>
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 1;
document.body.append(canvas);
const gl = canvas.getContext('webgl2');
const program = gl.createProgram();
[[gl.VERTEX_SHADER, 'in vec2 p; void main() { gl_Position = vec4(p, 0, 1); }'],
  [gl.FRAGMENT_SHADER, 'out vec4 color; float XRIO_LIBRARY_CACHE = 0.25; void main() {\\n' +
    '#ifdef XRIO_LIBRARY_CACHE\\n color = vec4(1, 0, 0, 1);\\n' +
    '#else\\n color = vec4(0, 1, 0, XRIO_LIBRARY_CACHE * 4.0);\\n#endif\\n}']].forEach(([type, source]) => {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, '#version 300 es\\nprecision highp float;\\n' + source);
  gl.compileShader(shader);
  gl.attachShader(program, shader);
});
gl.bindAttribLocation(program, 0, 'p');
gl.linkProgram(program);
gl.useProgram(program);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
gl.drawArrays(gl.TRIANGLES, 0, 3);
const pixel = new Uint8Array(4);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
const report = document.createElement('pre');
report.id = 'report';
report.setAttribute('data-reading', JSON.stringify({
  linked: gl.getProgramParameter(program, gl.LINK_STATUS),
  pixel: Array.from(pixel),
  error: gl.getError()
}));
document.body.append(report);
</script>`

const MarkerReading = Schema.Struct({
  linked: Schema.Boolean,
  pixel: Schema.Array(Schema.Int),
  error: Schema.Int
})

const serve = Effect.fn("GpuRoutines.serve")(function*() {
  const server = createServer((request, response) => {
    if (request.url === "/blank") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>")
      return
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      .end(
        request.url?.startsWith("/metal") === true
          ? metalPage
          : request.url?.startsWith("/marker") === true
          ? markerPage
          : page
      )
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

/**
 * A page's times for its kind of work with `states`, the renderers that ran
 * it, and the events of a trace of user timing and `categories` while it ran.
 */
const measure = Effect.fn("GpuRoutines.measure")(
  function*(connection: Connection.Connection, opened: Page.Page, url: string, categories: ReadonlyArray<string> = []) {
    const { result: reading, events } = yield* traceDuring(
      connection,
      ["blink.user_timing", ...categories],
      Effect.gen(function*() {
        yield* Page.navigate(opened, url, { maxWait: "30 seconds", until: "load" })
        // Each measure navigates a page just opened, which has no report of
        // its own before the fixture writes one.
        return yield* reportOf(opened, Reading, { attribute: "data-reading" })
      })
    )
    assert.strictEqual(reading.error, 0, "the fixture's WebGL ran without an error")
    return { ...reading, rendererPids: markProcesses(events, "xrio-gpu-routines"), events }
  }
)

type Measured = Effect.Success<ReturnType<typeof measure>>

/**
 * The PID of the browser's one GPU process. A trial reads it before and after
 * its pages, since a GPU process started again in between would compile
 * anew, and so read a Session's shared work as new, and a sibling's as warm,
 * whatever it shares.
 */
const gpuProcess = Effect.fn("GpuRoutines.gpuProcess")(function*(connection: Connection.Connection) {
  const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
  const pids = processInfo.flatMap((process) => process.type === "GPU" ? [process.id] : [])
  assert.lengthOf(pids, 1, "the browser runs one GPU process")
  return pids[0] ?? 0
})

/**
 * `first` and `second`'s results, run one after the other in an order that
 * alternates by `trial`, so that neither gains from what the other leaves warm
 * in the process.
 */
const alternating = <A, B, E, R>(trial: number, first: Effect.Effect<A, E, R>, second: Effect.Effect<B, E, R>) =>
  trial % 2 === 0
    ? Effect.all([first, second])
    : Effect.map(Effect.all([second, first]), ([secondResult, firstResult]) => [firstResult, secondResult] as const)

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

/** `trial`'s results in `count` browsers, each started for it and closed after it. */
const inTrials = Effect.fn("GpuRoutines.inTrials")(
  function*<A, E, R>(trial: (connection: Launched, index: number) => Effect.Effect<A, E, R>, count: number = trials) {
    return yield* Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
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

/**
 * The GL the browser's GPU process runs, read once for the file from a
 * browser started and closed for the question: headless on Linux it is
 * SwiftShader, whose routines the first cases time, and on macOS ANGLE runs
 * on Metal, whose shader libraries the last case times.
 */
const glRenderer = Effect.runSync(Effect.cached(Effect.scoped(Effect.gen(function*() {
  const connection = yield* launch()
  const attributes = yield* gpuAttributes(connection)
  yield* closeBrowser(connection)
  return attributes.glRenderer
}))))

const onSwiftShader = Effect.map(glRenderer, (renderer) => renderer.includes("SwiftShader"))

const onMetal = Effect.map(glRenderer, (renderer) => renderer.includes("Metal"))

const onDirect3D11 = Effect.map(glRenderer, (renderer) => renderer.includes("Direct3D11"))

/** The fixture page at `origin`, doing `kind`'s work with `states`. */
const pageUrl = (origin: string, kind: string, states: ReadonlyArray<number>) =>
  `${origin}?kind=${kind}&states=${states.join(",")}`

/** The Metal fixture page at `origin`, linking the shader `seed` draws. */
const metalUrl = (origin: string, seed: number) => `${origin}metal?seed=${seed}`

/**
 * Three seeds no device has compiled before: one for a shader a page links
 * first, one for a shader new to every page and one for a trial's settled
 * link, drawn apart so that none meet.
 */
const metalSeeds = () => {
  const held = randomInt(2 ** 31)
  const fresh = held + 1 + randomInt(2 ** 30)
  return { held, fresh, settled: fresh + 1 + randomInt(2 ** 29) }
}

/**
 * The time of a new shader's link in a page of a Session of its own that
 * links once the browser has drawn it: the baseline of a trial's links on
 * Metal, which the browser's own drawing does not reach.
 */
const settledLink = Effect.fn("GpuRoutines.settledLink")(
  function*(connection: Connection.Connection, base: string, seed: number) {
    const opened = yield* Page.open(yield* BrowserContext.make(connection))
    return yield* metalLink(
      yield* measure(connection, opened, `${metalUrl(base, seed)}&settle`, drawingCategories),
      "chosen"
    )
  }
)

/** The build `launch` starts, which `XRIO_BROWSER_PATH` names. */
const buildUnderTest = Effect.suspend(() => {
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  return executablePath === undefined
    ? Effect.fail(new GpuRoutinesTestError({ message: "Name the build under test in XRIO_BROWSER_PATH" }))
    : Effect.succeed(executablePath)
})

/**
 * Each file of Metal's shader cache that macOS keeps for the build at
 * `executablePath`, with its size and when it was last written: what lies
 * under `com.apple.metal` in the per-user cache folder of the build's bundle
 * and of each of its helpers, whose identifiers begin with the bundle's.
 * Sorted, so that two readings compare as they are.
 */
const metalCacheOf = Effect.fn("GpuRoutines.metalCacheOf")(function*(executablePath: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const { bundleIdentifier } = yield* macBrowser(yield* fileSystem.realPath(executablePath))
  const cacheFolder = (yield* output("getconf", ["DARWIN_USER_CACHE_DIR"])).trim()
  const files: Array<string> = []
  for (const bundle of yield* fileSystem.readDirectory(cacheFolder)) {
    if (bundle !== bundleIdentifier && !bundle.startsWith(`${bundleIdentifier}.`)) continue
    const metal = join(cacheFolder, bundle, "com.apple.metal")
    if (!(yield* fileSystem.exists(metal))) continue
    for (const file of yield* fileSystem.readDirectory(metal, { recursive: true })) {
      const info = yield* fileSystem.stat(join(metal, file))
      if (info.type !== "File") continue
      const written = Option.match(info.mtime, { onNone: () => "unknown", onSome: (date) => date.toISOString() })
      files.push(`${bundle}/com.apple.metal/${file}, ${info.size} bytes, written ${written}`)
    }
  }
  return files.toSorted()
})

/** The pages of one trial: the work another Session's live context holds, and new work. */
interface TrialPages {
  readonly held: (origin: string) => string
  readonly fresh: (origin: string) => string
}

// The routines one page's chosen states need cost several milliseconds to
// compile on the CI runners, against a few tenths of one for warm work; a
// third of the cold time tells the two apart with room for a loaded runner.
const warmShare = 1 / 3

// ANGLE's Direct3D 11 backend over WARP, the hosted Windows runner's only
// device, makes a copy or resolve shader in about 2 to 6 ms, against about 1
// for the same work warm, so a third of the cold time cannot tell them apart
// there: a warm copy read up to 0.33 of a new one. Half does. Before each
// Session's cache partition kept these shaders, another Session's copies
// read 0.22 of new work and its resolves 0.19, the medians of five trials;
// with partitions they read 0.96 and 0.77, while a warm copy read at most
// 0.33, and another renderer of the same Session 0.30 for copies and 0.09
// for resolves. A single trial's resolves scatter, from 0.05 to 0.78 before
// partitions, so these cases take the median of five trials.
const direct3D11Share = 1 / 2
const direct3D11Trials = 5

// On Metal the system's shader cache is denied, and a Session's cache
// partition keeps the libraries, functions and pipeline states its contexts
// compile: on the build Mac a warm link cost under a tenth of a new one. The
// browser's own drawing compiles its pipelines on the GPU process's main
// thread as it first draws each kind of content, which that cache would
// otherwise serve, and a link that comes meanwhile waits behind it: about
// 145 ms more, now and then, on any kind of link, or less when the link comes
// as a compile ends. So each link's page marks it, a trace of the GPU
// process's drawing runs beside it, and a link the drawing ran beside for
// more than 5 ms is left out: a warm link of another partition, 46 to 52 ms
// where Metal finds a library its process compiled, then stays under 0.9
// times a new one, 75 to 85 ms, and a new or settled link read is at most
// 5 ms longer, which moves the warm bounds by a quarter of that. A wait the
// trace does not show still lengthens a link: each trial ends with a settled
// link, a new shader's, linked once the browser has drawn its page, whose
// least time read is its case's baseline, and a link more than 1.5 times that
// is left out too. A case runs trials until it has read three links of each
// kind, at most twelve, and one whose new or shared links all wait so fails
// rather than read them against each other. Each kind is then read by its
// least value, its own cost: a shared link costs no less than a new one,
// within a tenth, where the fast new links spread by 3%, and a warm link less
// than a quarter of one.
const metalNewMargin = 0.9
const metalWarmShare = 1 / 4
const metalDrawingAtMost = 5
const metalSlowShare = 1.5
const metalLinksRead = 3
const metalTrialsAtMost = 12

// The browser's own drawing on the GPU process's main thread: the raster
// decoder's commands, which draw pages' content, and the display
// compositor's frames. In a trace of a link that read 219.1 ms, a flush of
// the raster decoder ran 140.8 ms before the link's own work began.
const drawingCategories = ["gpu", "viz"]
const isDrawing = (name: string) =>
  name.startsWith("RasterDecoderImpl::") || name.startsWith("SkiaOutputSurfaceImplOnGpu::")

/** A page's user timing mark, at its time in the trace's clock, in microseconds. */
const TimingMark = Schema.Struct({ cat: Schema.Literal("blink.user_timing"), name: Schema.String, ts: Schema.Number })

/** A task in a trace, which Chrome's JSON writes as one complete event, its time and duration in microseconds. */
const Task = Schema.Struct({ ph: Schema.Literal("X"), name: Schema.String, ts: Schema.Number, dur: Schema.Number })

/**
 * How long, in milliseconds, the browser's own drawing ran between the page's
 * marks `${span}-start` and `${span}-end` in `events`, counting time that
 * nested or overlapping tasks share once; undefined when either mark is
 * missing.
 */
const drawingDuring = (events: ReadonlyArray<unknown>, span: string): number | undefined => {
  const marks = new Map<string, number>()
  const tasks: Array<readonly [number, number]> = []
  for (const event of events) {
    const mark = Schema.decodeUnknownOption(TimingMark)(event)
    if (Option.isSome(mark)) marks.set(mark.value.name, mark.value.ts)
    const task = Schema.decodeUnknownOption(Task)(event)
    if (Option.isSome(task) && isDrawing(task.value.name)) {
      tasks.push([task.value.ts, task.value.ts + task.value.dur])
    }
  }
  const start = marks.get(`${span}-start`)
  const end = marks.get(`${span}-end`)
  if (start === undefined || end === undefined) return undefined
  let covered = 0
  let reached = start
  for (const [from, to] of tasks.toSorted(([a], [b]) => a - b)) {
    const begin = Math.max(from, reached)
    const finish = Math.min(to, end)
    if (finish > begin) {
      covered += finish - begin
      reached = finish
    }
  }
  return covered / 1000
}

/** A link on Metal: its time, and how long the browser's own drawing ran beside it, in milliseconds. */
type MetalLink = Readonly<{ time: number; drawing: number }>

/**
 * The page's timed link in `reading`, its chosen one or the least of its warm
 * ones again, with the drawing its trace shows beside it.
 */
const metalLink = Effect.fn("GpuRoutines.metalLink")(function*(reading: Measured, which: "chosen" | "again") {
  const drawing = drawingDuring(reading.events, `xrio-${which}`)
  if (drawing === undefined) {
    return yield* new GpuRoutinesTestError({ message: `The trace has no marks of the page's ${which} link` })
  }
  return { time: reading[which], drawing }
})

/** Whether `link` was read, and the browser's drawing ran beside it for at most 5 ms. */
const drawnLittle = (link: MetalLink | undefined): link is MetalLink =>
  link !== undefined && link.drawing <= metalDrawingAtMost

/** One trial's links on Metal, by kind of link: "new" is a new shader's, and "settled" the baseline's. */
type MetalLinks = Readonly<{ settled: MetalLink } & Record<string, MetalLink>>

/**
 * Each kind's times in `rows` that waited on no drawing: of links the
 * browser's drawing ran beside for at most 5 ms, those at most 1.5 times the
 * least settled one.
 */
const readUndelayed = (rows: ReadonlyArray<MetalLinks>): Readonly<Record<string, ReadonlyArray<number>>> => {
  const bound = metalSlowShare *
    Math.min(...rows.flatMap((row) => drawnLittle(row.settled) ? [row.settled.time] : []))
  return Object.fromEntries(
    Object.keys(rows[0] ?? {}).map((kind) => [
      kind,
      rows.flatMap((row) => {
        const link = row[kind]
        return drawnLittle(link) && link.time <= bound ? [link.time] : []
      })
    ])
  )
}

/**
 * The links `trial` gives, run once a trial, until three links of each kind
 * are read that waited on no drawing; fails, with every trial's links, where
 * twelve trials have not read them.
 */
const metalTrials = Effect.fn("GpuRoutines.metalTrials")(
  function*<E, R>(trial: (index: number) => Effect.Effect<MetalLinks, E, R>) {
    const rows: Array<MetalLinks> = []
    while (rows.length < metalTrialsAtMost) {
      rows.push(yield* trial(rows.length))
      const read = readUndelayed(rows)
      if (Object.values(read).every((times) => times.length >= metalLinksRead)) {
        return { read, times: JSON.stringify(rows) }
      }
    }
    return yield* new GpuRoutinesTestError({
      message:
        `${metalTrialsAtMost} trials read fewer than ${metalLinksRead} links of each kind that waited on no drawing: ${
          JSON.stringify(rows)
        }`
    })
  }
)

/** The GPU process's release of an ended Session's shader entries, and of its cache partition, if any. */
const PartitionRelease = Schema.Struct({
  cat: Schema.Literal("gpu"),
  name: Schema.Literal("BrowserContextShaders::Release"),
  args: Schema.Struct({ partition: Schema.Int })
})

/** ANGLE's Metal backend's release of a cache partition, and whether that forgot the partition. */
const MetalPartitionRelease = Schema.Struct({
  cat: Schema.Literal("gpu.angle"),
  name: Schema.Literal("DisplayMtl::releaseHeldCachePartition"),
  args: Schema.Struct({ partition: Schema.Int, forgotten: Schema.Boolean })
})

/** ANGLE's Direct3D 11 backend's release of a cache partition, and whether that forgot the partition. */
const Direct3D11PartitionRelease = Schema.Struct({
  cat: Schema.Literal("gpu.angle"),
  name: Schema.Literal("Renderer11::releaseHeldCachePartition"),
  args: Schema.Struct({ partition: Schema.Int, forgotten: Schema.Boolean })
})

/** An event ANGLE traces in `gpu.angle`, by its name alone. */
const AngleEvent = Schema.Struct({ cat: Schema.Literal("gpu.angle"), name: Schema.String })

/** The names of `events` that ANGLE traced in `gpu.angle`. */
const angleEventNames = (events: ReadonlyArray<unknown>): ReadonlyArray<string> =>
  events.flatMap((event) => {
    const decoded = Schema.decodeUnknownOption(AngleEvent)(event)
    return Option.isSome(decoded) ? [decoded.value.name] : []
  })

// What ANGLE's Direct3D 11 backend traces the first time a blitter or a
// clearer is used, as it makes the states and buffers its shaders draw with.
const blitterSetUp = "Blit11::initResources"
const clearerSetUp = "Clear11::ensureResourcesInitialized"

/** The arguments of each of `events` that `schema` decodes. */
const decodedEvents = <A extends { readonly args: unknown }>(
  schema: Schema.Codec<A, unknown>,
  events: ReadonlyArray<unknown>
): ReadonlyArray<A["args"]> =>
  events.flatMap((event) => {
    const decoded = Schema.decodeUnknownOption(schema)(event)
    return Option.isSome(decoded) ? [decoded.value.args] : []
  })

/** A kind's own cost: the least of its times read. */
const least = (times: ReadonlyArray<number> | undefined): number => Math.min(...(times ?? []))

/** A link of `time` milliseconds that the browser's drawing did not run beside. */
const undrawn = (time: number): MetalLink => ({ time, drawing: 0 })

/** A trace's user timing mark `name` of a page, at `ts` microseconds. */
const traceMark = (name: string, ts: number) => ({ cat: "blink.user_timing", name, ph: "R", pid: 2, ts })

/** A trace's task `name` in the GPU process, from `ts` for `dur` microseconds. */
const traceTask = (name: string, ts: number, dur: number) => ({ cat: "gpu", name, ph: "X", pid: 1, ts, dur })

/** Holds that `metalTrials`, given `rows` a trial at a time over and over, fails for want of links read. */
const failsForWantOfLinks = Effect.fn("GpuRoutines.failsForWantOfLinks")(function*(rows: ReadonlyArray<MetalLinks>) {
  const error = yield* Effect.flip(metalTrials((trial) => Effect.fromNullishOr(rows[trial % rows.length])))
  assert.include(error.message, `${metalTrialsAtMost} trials read fewer than ${metalLinksRead} links`)
})

/**
 * One trial in `connection`'s browser, its pages served from `base`: a
 * Session's live context does work, another Session does the same work and a
 * third new work, and another renderer of the first Session does the first's
 * work, each page traced in `categories` beside user timing.
 */
const sessionsTrial = Effect.fn("GpuRoutines.sessionsTrial")(
  function*(
    connection: Launched,
    base: string,
    trial: number,
    pages: TrialPages,
    categories: ReadonlyArray<string> = []
  ) {
    const { held, fresh } = pages
    const gpu = yield* gpuProcess(connection)
    const session = yield* BrowserContext.make(connection)
    // The holder's page stays open, so its context lives on.
    const holder = yield* measure(connection, yield* Page.open(session), held(base), categories)
    const other = yield* Page.open(yield* BrowserContext.make(connection))
    const control = yield* Page.open(yield* BrowserContext.make(connection))
    const [shared, unused] = yield* alternating(
      trial,
      measure(connection, other, held(base), categories),
      measure(connection, control, fresh(base), categories)
    )
    // Another renderer of the holder's Session: its page is on another
    // site.
    const sibling = yield* measure(connection, yield* Page.open(session), held(crossSite(base)), categories)
    for (const reading of [holder, shared, unused, sibling]) {
      assert.lengthOf(reading.rendererPids, 1, "each page marks the renderer that ran it")
    }
    assert.notStrictEqual(
      sibling.rendererPids[0],
      holder.rendererPids[0],
      "the other site's page runs in another renderer"
    )
    assert.strictEqual(yield* gpuProcess(connection), gpu, "one GPU process ran the whole trial")
    return { holder, shared, unused, sibling }
  }
)

/** The readings of `trials` browsers, each running `sessionsTrial` with its pages from `pagesOf`. */
const acrossSessions = Effect.fn("GpuRoutines.acrossSessions")(
  function*(pagesOf: Effect.Effect<TrialPages>, count: number = trials) {
    const base = yield* serve()
    return yield* inTrials(
      (connection, trial) => Effect.flatMap(pagesOf, (pages) => sessionsTrial(connection, base, trial, pages)),
      count
    )
  }
)

type SessionsReadings = Effect.Success<ReturnType<typeof acrossSessions>>

/** The readings' times, a trial to a row: the holder's, the shared, the new, the sibling's and the new again. */
const timesOf = (results: SessionsReadings) =>
  JSON.stringify(
    results.map((result) => [
      result.holder.chosen,
      result.shared.chosen,
      result.unused.chosen,
      result.sibling.chosen,
      result.unused.again
    ])
  )

/**
 * Holds that `work` another Session's live context used costs a Session more
 * than `share` of new work, the median of `count` trials, and that another
 * renderer of the holder's Session finds it, its share of new work below
 * `share` in the trial where it is smallest.
 */
const unsharedAcrossSessions = Effect.fn("GpuRoutines.unsharedAcrossSessions")(
  function*(work: string, pagesOf: Effect.Effect<TrialPages>, share: number = warmShare, count: number = trials) {
    const results = yield* acrossSessions(pagesOf, count)
    const warm = fastest(results.map((result) => result.unused.again / result.unused.chosen))
    const shared = median(results.map((result) => result.shared.chosen / result.unused.chosen))
    const sibling = fastest(results.map((result) => result.sibling.chosen / result.unused.chosen))
    const times = timesOf(results)
    assert.isBelow(warm, share, `new ${work} compile, and are warm the second time: ${times}`)
    assert.isAbove(
      shared,
      share,
      `another Session's live context leaves a Session more than ${share.toFixed(2)} of new work to do: ${times}`
    )
    assert.isBelow(sibling, share, `another renderer of the Session finds its ${work}: ${times}`)
  }
)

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

// The work ANGLE's Direct3D 11 backend does with its blitter's shaders, which
// a Session's cache partition keeps.
const direct3D11Cases = [
  { kind: "copy", work: "copies", held: [1, 2, 3], fresh: [4, 5, 6] },
  { kind: "resolve", work: "resolves", held: [1, 3], fresh: [2, 4] }
] as const

layer(NodeServices.layer, { excludeTestServices: true })("GPU routines", (it) => {
  for (const { kind, work, held, fresh } of cases) {
    it.effect(
      `${work} another Session's live context used cost a Session what new ones do, and its renderers share them`,
      (test) =>
        Effect.gen(function*() {
          test.skip(!(yield* onSwiftShader), withoutSwiftShader)
          yield* unsharedAcrossSessions(
            work,
            Effect.succeed({
              held: (origin) => pageUrl(origin, kind, held),
              fresh: (origin) => pageUrl(origin, kind, fresh)
            })
          )
        }),
      120_000
    )
  }

  // On a hosted Windows runner, WARP's new work read 3.8 to 46 ms across one
  // case's trials while another Session's read 3.4 ms in each, so the median
  // share moved with the noise, by turns for copies and resolves.
  for (const { kind, work, held, fresh } of direct3D11Cases) {
    it.effect.skipIf(hostedWindows)(
      `${work} another Session's live context used on Direct3D 11 cost a Session over half of what new ones do, and its renderers share them`,
      (test) =>
        Effect.gen(function*() {
          test.skip(!(yield* onDirect3D11), withoutDirect3D11)
          yield* unsharedAcrossSessions(
            work,
            Effect.succeed({
              held: (origin) => pageUrl(origin, kind, held),
              fresh: (origin) => pageUrl(origin, kind, fresh)
            }),
            direct3D11Share,
            direct3D11Trials
          )
        }),
      300_000
    )
  }

  it.effect(
    "each Session sets up a Direct3D 11 blitter and clearer of its own, which its other renderers share",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onDirect3D11), withoutDirect3D11)
        const base = yield* serve()
        const connection = yield* launch()
        const gpu = yield* gpuProcess(connection)
        // What ANGLE traced while a page of `session` at `origin` did `kind`'s
        // work, in a page left open, so that its context lives on.
        const setUp = (session: BrowserContext.BrowserContext, origin: string, kind: string, states: Array<number>) =>
          Effect.gen(function*() {
            const reading = yield* measure(connection, yield* Page.open(session), pageUrl(origin, kind, states), [
              "gpu.angle"
            ])
            return angleEventNames(reading.events)
          })
        const holder = yield* BrowserContext.make(connection)
        const held = [
          ...(yield* setUp(holder, base, "copy", [1, 2, 3])),
          ...(yield* setUp(holder, base, "clear", [2, 3]))
        ]
        const second = yield* BrowserContext.make(connection)
        const other = [
          ...(yield* setUp(second, base, "copy", [1, 2, 3])),
          ...(yield* setUp(second, base, "clear", [2, 3]))
        ]
        // Another renderer of the holder's Session: its pages are on another
        // site.
        const sibling = [
          ...(yield* setUp(holder, crossSite(base), "copy", [1, 2, 3])),
          ...(yield* setUp(holder, crossSite(base), "clear", [2, 3]))
        ]
        assert.strictEqual(yield* gpuProcess(connection), gpu, "one GPU process ran the whole case")
        yield* closeBrowser(connection)
        const traced = JSON.stringify({ held, other, sibling })
        assert.include(held, blitterSetUp, `the first Session's copies set up a blitter: ${traced}`)
        assert.include(held, clearerSetUp, `the first Session's clears set up a clearer: ${traced}`)
        assert.include(other, blitterSetUp, `another Session's copies set up a blitter of its own: ${traced}`)
        assert.include(other, clearerSetUp, `another Session's clears set up a clearer of its own: ${traced}`)
        assert.notInclude(sibling, blitterSetUp, `another renderer of the first Session finds its blitter: ${traced}`)
        assert.notInclude(sibling, clearerSetUp, `another renderer of the first Session finds its clearer: ${traced}`)
      }),
    120_000
  )

  it.effect(
    "lets a Session's Direct3D 11 cache partition go once the Session ends",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onDirect3D11), withoutDirect3D11)
        const base = yield* serve()
        const connection = yield* launch()
        const gpu = yield* gpuProcess(connection)
        const session = yield* BrowserContext.make(connection)
        const copied = yield* measure(connection, yield* Page.open(session), pageUrl(base, "copy", [1, 2, 3]))
        const { events } = yield* traceDuring(
          connection,
          ["gpu", "gpu.angle"],
          Effect.gen(function*() {
            yield* connection.send("Target.disposeBrowserContext", { browserContextId: session.id })
            yield* untilRenderersEnd(connection, copied.rendererPids)
            // The GPU process releases the partition on its main thread once
            // both the Session's channel and the Session have ended there.
            yield* Effect.sleep("2 seconds")
          })
        )
        assert.strictEqual(yield* gpuProcess(connection), gpu, "the GPU process lives on")
        yield* closeBrowser(connection)
        const released = decodedEvents(PartitionRelease, events).filter((args) => args.partition > 0)
        assert.lengthOf(
          released,
          1,
          `the GPU process releases the ended Session's partition: ${JSON.stringify(events)}`
        )
        assert.deepInclude(
          decodedEvents(Direct3D11PartitionRelease, events),
          { partition: released[0]?.partition ?? 0, forgotten: true },
          `ANGLE forgets the partition, which no context names by then: ${JSON.stringify(events)}`
        )
      }),
    60_000
  )

  it.effect(
    "shader libraries another Session's live context compiled on Metal cost a Session what new ones do, and its renderers share them",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onMetal), withoutMetal)
        const base = yield* serve()
        const { read, times } = yield* metalTrials((trial) =>
          Effect.gen(function*() {
            const connection = yield* launch()
            // Two seeds new to the machine in each trial, since the system
            // may keep what Metal compiled beyond the browser's run.
            const { held, fresh, settled } = metalSeeds()
            const result = yield* sessionsTrial(connection, base, trial, {
              held: (origin) => metalUrl(origin, held),
              fresh: (origin) => metalUrl(origin, fresh)
            }, drawingCategories)
            const settledOne = yield* settledLink(connection, base, settled)
            yield* closeBrowser(connection)
            return {
              shared: yield* metalLink(result.shared, "chosen"),
              new: yield* metalLink(result.unused, "chosen"),
              sibling: yield* metalLink(result.sibling, "chosen"),
              again: yield* metalLink(result.unused, "again"),
              settled: settledOne
            }
          })
        )
        const fresh = least(read["new"])
        assert.isBelow(
          least(read["again"]),
          metalWarmShare * fresh,
          `new shader libraries compile, and are warm the second time: ${times}`
        )
        assert.isAtLeast(
          least(read["shared"]),
          metalNewMargin * fresh,
          `another Session's live context leaves a Session nothing to save: ${times}`
        )
        assert.isBelow(
          least(read["sibling"]),
          metalWarmShare * fresh,
          `another renderer of the Session finds its shader libraries: ${times}`
        )
      }),
    180_000
  )

  it.effect(
    "shader libraries an earlier launch compiled on Metal cost a later launch's Session what new ones do",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onMetal), withoutMetal)
        const base = yield* serve()
        const { read, times } = yield* metalTrials((trial) =>
          Effect.gen(function*() {
            const { held, fresh, settled } = metalSeeds()
            // Each launch has a user data directory of its own, as each of
            // the Engine's launches has; the test's scope removes them.
            const earlier = yield* launch()
            yield* measure(earlier, yield* Page.open(yield* BrowserContext.make(earlier)), metalUrl(base, held))
            yield* closeBrowser(earlier)
            const later = yield* launch()
            const kept = yield* Page.open(yield* BrowserContext.make(later))
            const control = yield* Page.open(yield* BrowserContext.make(later))
            const [shared, unused] = yield* alternating(
              trial,
              measure(later, kept, metalUrl(base, held), drawingCategories),
              measure(later, control, metalUrl(base, fresh), drawingCategories)
            )
            const settledOne = yield* settledLink(later, base, settled)
            yield* closeBrowser(later)
            return {
              shared: yield* metalLink(shared, "chosen"),
              new: yield* metalLink(unused, "chosen"),
              again: yield* metalLink(unused, "again"),
              settled: settledOne
            }
          })
        )
        const fresh = least(read["new"])
        assert.isBelow(
          least(read["again"]),
          metalWarmShare * fresh,
          `new shader libraries compile, and are warm the second time: ${times}`
        )
        assert.isAtLeast(
          least(read["shared"]),
          metalNewMargin * fresh,
          `an earlier launch leaves a later launch's Session nothing to save: ${times}`
        )
      }),
    180_000
  )

  it.effect(
    "a Session's shader reads XRIO_LIBRARY_CACHE as a page wrote it: undefined, and its own variable of that name its own",
    () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const connection = yield* launch()
        const opened = yield* Page.open(yield* BrowserContext.make(connection))
        yield* Page.navigate(opened, `${base}marker`, { maxWait: "30 seconds", until: "load" })
        const reading = yield* reportOf(opened, MarkerReading, { attribute: "data-reading" })
        yield* closeBrowser(connection)
        assert.deepStrictEqual(
          reading,
          { linked: true, pixel: [0, 255, 0, 255], error: 0 },
          "the shader linked and drew green with full alpha"
        )
      }),
    60_000
  )

  it.effect(
    "a Session's shaders on Metal leave nothing in the system's shader cache",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onMetal), withoutMetal)
        const executablePath = yield* buildUnderTest
        const base = yield* serve()
        const before = yield* metalCacheOf(executablePath)
        const connection = yield* launch()
        // A shader no device has compiled before, linked and drawn, which
        // Metal would keep if the GPU process could write its cache. The
        // reading after the browser has closed holds what its processes
        // wrote as they ended too.
        const linked = yield* measure(
          connection,
          yield* Page.open(yield* BrowserContext.make(connection)),
          metalUrl(base, metalSeeds().held)
        )
        yield* closeBrowser(connection)
        const after = yield* metalCacheOf(executablePath)
        assert.deepStrictEqual(
          after,
          before,
          `the build's shader cache changed while a page linked a new shader in ${linked.chosen} ms`
        )
      }),
    120_000
  )

  it.effect(
    "keeps a Session's shaders between its pages on Metal, as Chrome keeps a profile's",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onMetal), withoutMetal)
        const base = yield* serve()
        const { read, times } = yield* metalTrials(() =>
          Effect.gen(function*() {
            const connection = yield* launch()
            const { held, fresh, settled } = metalSeeds()
            const session = yield* BrowserContext.make(connection)
            const first = yield* Effect.scoped(
              Effect.flatMap(Page.open(session), (opened) => measure(connection, opened, metalUrl(base, held)))
            )
            assert.lengthOf(first.rendererPids, 1)
            // The Session's only page has closed. Another Session's page takes the
            // spare renderer Chrome keeps for the last BrowserContext that navigated,
            // so none of this Session's renderers, and none of its contexts, remains.
            yield* Page.navigate(yield* Page.open(yield* BrowserContext.make(connection)), `${base}blank`, {
              maxWait: browserEventBound,
              until: "load"
            })
            yield* untilRenderersEnd(connection, first.rendererPids)
            const later = yield* measure(
              connection,
              yield* Page.open(session),
              metalUrl(base, held),
              drawingCategories
            )
            const unused = yield* measure(
              connection,
              yield* Page.open(session),
              metalUrl(base, fresh),
              drawingCategories
            )
            const settledOne = yield* settledLink(connection, base, settled)
            yield* closeBrowser(connection)
            return {
              later: yield* metalLink(later, "chosen"),
              new: yield* metalLink(unused, "chosen"),
              again: yield* metalLink(unused, "again"),
              settled: settledOne
            }
          })
        )
        const fresh = least(read["new"])
        assert.isBelow(
          least(read["again"]),
          metalWarmShare * fresh,
          `new shader libraries compile, and are warm the second time: ${times}`
        )
        assert.isBelow(
          least(read["later"]),
          metalWarmShare * fresh,
          `a later page of the Session finds its shader libraries, functions and pipelines: ${times}`
        )
      }),
    180_000
  )

  it.effect(
    "lets a Session's Metal cache partition go once the Session ends",
    (test) =>
      Effect.gen(function*() {
        test.skip(!(yield* onMetal), withoutMetal)
        const base = yield* serve()
        const connection = yield* launch()
        const gpu = yield* gpuProcess(connection)
        const session = yield* BrowserContext.make(connection)
        const linked = yield* measure(connection, yield* Page.open(session), metalUrl(base, metalSeeds().held))
        const { events } = yield* traceDuring(
          connection,
          ["gpu", "gpu.angle"],
          Effect.gen(function*() {
            yield* connection.send("Target.disposeBrowserContext", { browserContextId: session.id })
            yield* untilRenderersEnd(connection, linked.rendererPids)
            // The GPU process releases the partition on its main thread once
            // both the Session's channel and the Session have ended there.
            yield* Effect.sleep("2 seconds")
          })
        )
        assert.strictEqual(yield* gpuProcess(connection), gpu, "the GPU process lives on")
        yield* closeBrowser(connection)
        const released = decodedEvents(PartitionRelease, events).filter((args) => args.partition > 0)
        assert.lengthOf(
          released,
          1,
          `the GPU process releases the ended Session's partition: ${JSON.stringify(events)}`
        )
        assert.deepInclude(
          decodedEvents(MetalPartitionRelease, events),
          { partition: released[0]?.partition ?? 0, forgotten: true },
          `ANGLE forgets the partition, which no context names by then: ${JSON.stringify(events)}`
        )
      }),
    60_000
  )

  it.effect(
    "reads none of a Metal case's links that all wait on the browser's own drawing, and fails it",
    () =>
      Effect.gen(function*() {
        // Every new and shared link waits on drawing the trace does not show,
        // and the shared ones read about a tenth below the new ones, which
        // alone would pass the isolation bound; the settled links are not
        // slow.
        const rows = [
          { new: undrawn(219), shared: undrawn(199), again: undrawn(6), sibling: undrawn(7), settled: undrawn(75) },
          { new: undrawn(220), shared: undrawn(198), again: undrawn(6), sibling: undrawn(7), settled: undrawn(76) },
          { new: undrawn(224), shared: undrawn(199), again: undrawn(6), sibling: undrawn(7), settled: undrawn(74) }
        ]
        assert.deepStrictEqual(readUndelayed(rows), {
          new: [],
          shared: [],
          again: [6, 6, 6],
          sibling: [7, 7, 7],
          settled: [75, 76, 74]
        })
        yield* failsForWantOfLinks(rows)
      })
  )

  it.effect(
    "reads none of a Metal case's warm links that waited partly on the browser's own drawing, and fails it",
    () =>
      Effect.gen(function*() {
        // Warm shared links that the browser's drawing held up: by time
        // alone, each set passes every assertion of the same-launch case.
        const sharedWaited = [
          // Settled links slower than the new ones, and shared links of 46 ms
          // that waited out over 100 ms of a drawing task.
          [
            { new: 74, shared: [151, 105], settled: 108 },
            { new: 78, shared: [155, 109], settled: 112 },
            { new: 80, shared: [158.4, 112.4], settled: 116 }
          ],
          // Shared links of 46 ms that came with 30 ms left in a drawing task.
          [
            { new: 79, shared: [76, 30], settled: 75 },
            { new: 80, shared: [77, 30], settled: 76 },
            { new: 81, shared: [78, 30], settled: 74 }
          ]
        ] as const
        for (const waited of sharedWaited) {
          const rows = waited.map(({ new: fresh, shared: [time, drawing], settled }) => ({
            new: undrawn(fresh),
            shared: { time, drawing },
            again: undrawn(6),
            sibling: undrawn(7),
            settled: undrawn(settled)
          }))
          const byTimeAlone = readUndelayed(rows.map((row) => ({ ...row, shared: undrawn(row.shared.time) })))
          assert.isAtLeast(least(byTimeAlone["shared"]), metalNewMargin * least(byTimeAlone["new"]))
          assert.deepStrictEqual(readUndelayed(rows)["shared"], [])
          yield* failsForWantOfLinks(rows)
        }
      })
  )

  it.effect("reads how long the browser's own drawing ran beside a page's link from a trace", () =>
    Effect.sync(() => {
      const events = [
        traceMark("xrio-chosen-start", 10_000),
        // Ends 1 ms into the link.
        traceTask("SkiaOutputSurfaceImplOnGpu::SwapBuffers", 8_000, 3_000),
        // The link's own work, which is not drawing.
        traceTask("GLES2DecoderPassthroughImpl::DoLinkProgram", 12_000, 30_000),
        // 30 ms of the link, with a task nested in it counted once.
        traceTask("RasterDecoderImpl::DoEndRasterCHROMIUM", 60_000, 40_000),
        traceTask("RasterDecoderImpl::DoEndRasterCHROMIUM::Flush", 60_100, 39_000),
        traceMark("xrio-chosen-end", 90_000),
        // After the link.
        traceTask("RasterDecoderImpl::DoRasterCHROMIUM", 95_000, 5_000)
      ]
      assert.strictEqual(drawingDuring(events, "xrio-chosen"), 31)
      assert.isUndefined(drawingDuring(events, "xrio-again"))
      assert.strictEqual(
        drawingDuring([traceMark("xrio-again-start", 0), traceMark("xrio-again-end", 5_000)], "xrio-again"),
        0
      )
    }))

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
