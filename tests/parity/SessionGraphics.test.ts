// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, type Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { linuxSessionsFor, windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { evaluate, makeWindowsSession, openPage, openWindowsSession } from "./GraphicsPages.ts"
import { launch } from "./Launch.ts"
import { crossSite, serveBlankPage } from "./Server.ts"
import { buildPersonaSkip, personasHere, withoutPersonas } from "./Skips.ts"
import { markProcesses, traceDuring } from "./Trace.ts"

// A Session presents its Persona's GPU in WebGL while the work runs on the
// host. These cases check what the acceptance tests do not: how the host's
// smaller capacity shows, state that only the presented extensions have, and
// that contexts outside a Session keep the host's values.

const Identity = Schema.Struct({
  vendor: Schema.String,
  renderer: Schema.String,
  maxTextureSize: Schema.Finite,
  translated: Schema.String
})

const readIdentity = `(() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const debug = gl.getExtension("WEBGL_debug_renderer_info");
  const shader = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(shader, "void main(){gl_Position=vec4(0.);}");
  gl.compileShader(shader);
  return {
    vendor: gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
    renderer: gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    translated: gl.getExtension("WEBGL_debug_shaders").getTranslatedShaderSource(shader)
  };
})()`

const Translations = Schema.Struct({
  uncompiled: Schema.String,
  compiled: Schema.String,
  sourceReplaced: Schema.String,
  recompiled: Schema.String
})

// WEBGL_debug_shaders gives the translation made at the last compile.
const readTranslations = `(() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const debug = gl.getExtension("WEBGL_debug_shaders");
  const shader = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(shader, "void main(){gl_Position=vec4(0.);}");
  const uncompiled = debug.getTranslatedShaderSource(shader);
  gl.compileShader(shader);
  const compiled = debug.getTranslatedShaderSource(shader);
  gl.shaderSource(shader, "void main(){gl_Position=vec4(0.5);}");
  const sourceReplaced = debug.getTranslatedShaderSource(shader);
  gl.compileShader(shader);
  return { uncompiled, compiled, sourceReplaced, recompiled: debug.getTranslatedShaderSource(shader) };
})()`

const Link = Schema.Struct({
  compiled: Schema.String,
  linked: Schema.String
})

// Links a program in a new context and reads its vertex shader's HLSL before
// and after the link. A program unique to the run is linked from source the
// first time, and found in the program cache after that, as in Chrome.
const linkProgram = (constant: string) =>
  `(() => {
  const gl = document.createElement("canvas").getContext("webgl");
  const debug = gl.getExtension("WEBGL_debug_shaders");
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, "attribute vec4 a;varying vec2 uv;void main(){uv=a.xy*${constant};gl_Position=a;}");
  const fragment = compile(gl.FRAGMENT_SHADER, "precision mediump float;varying vec2 uv;void main(){gl_FragColor=vec4(uv,0.,1.);}");
  const compiled = debug.getTranslatedShaderSource(vertex);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  return { compiled, linked: debug.getTranslatedShaderSource(vertex) };
})()`

const uniqueProgram = () => linkProgram((1 + Math.random()).toFixed(6))

/** A Session's settings with another GPU. */
const withGpu = (
  session: BrowserContext.SessionSettings,
  gpu: BrowserContext.SessionSettings["persona"]["graphics"]["gpu"]
): BrowserContext.SessionSettings => ({
  ...session,
  persona: { ...session.persona, graphics: { ...session.persona.graphics, gpu } }
})

// The ASTC profiles a WebGL 2 context offers, or null without ASTC.
const readAstcProfiles = `(() => {
  const astc = document.createElement("canvas").getContext("webgl2").getExtension("WEBGL_compressed_texture_astc");
  return astc ? astc.getSupportedProfiles() : null;
})()`
const AstcProfiles = Schema.NullOr(Schema.Array(Schema.String))

// Compiles a shader, deletes it, and reads the translation of the next shader
// made, before it compiles.
const readAfterDelete = `(() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const debug = gl.getExtension("WEBGL_debug_shaders");
  const compiled = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(compiled, "void main(){gl_Position=vec4(0.);}");
  gl.compileShader(compiled);
  if (debug.getTranslatedShaderSource(compiled) === "") return "the first shader has no translation";
  gl.deleteShader(compiled);
  const next = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(next, "void main(){gl_Position=vec4(1.);}");
  return debug.getTranslatedShaderSource(next);
})()`

/** The ID of the renderer process that runs `page`, from a user timing mark the page makes while traced. */
const rendererProcess = Effect.fn("SessionGraphics.rendererProcess")(function*(
  connection: Connection.Connection,
  page: Page.Page
) {
  const { events } = yield* traceDuring(
    connection,
    ["blink.user_timing"],
    evaluate(page, `(performance.mark("xrio-renderer-process"), true)`, Schema.Boolean)
  )
  const processes = markProcesses(events, "xrio-renderer-process")
  assert.lengthOf(processes, 1, "one renderer process runs the page")
  return processes[0]
})

const Samples = Schema.Struct({
  maxSamples: Schema.Finite,
  storageError: Schema.Finite,
  colorSamples: Schema.Finite,
  complete: Schema.Boolean,
  samples: Schema.Finite,
  pixel: Schema.Array(Schema.Finite),
  mixedIncomplete: Schema.Boolean,
  tooManyError: Schema.Finite,
  reusedSamples: Schema.Finite,
  norm16Samples: Schema.NullOr(Schema.Array(Schema.Finite)),
  norm16Error: Schema.Finite,
  refusedError: Schema.Finite,
  refusedSamples: Schema.Finite,
  keptError: Schema.Finite,
  keptSamples: Schema.Finite,
  hostRefusedSamples: Schema.Finite
})

// An 8-sample color renderbuffer, a resolve of it, and a 4-sample depth
// renderbuffer beside it, for a Persona whose maximum is 8. Then a deleted
// renderbuffer's name, which the host hands out again, and the sample counts
// of a format only a presented extension adds. Then storage that both GPUs
// refuse, which changes nothing, and storage only the host refuses, for a
// size beyond its own limit, which the Persona's GPU grants.
const readSamples = `(() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const renderbuffer = (samples, format, width = 4, height = 4) => {
    const created = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, created);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, width, height);
    return created;
  };
  const boundSamples = () => gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_SAMPLES);
  const color = renderbuffer(8, gl.RGBA8);
  const storageError = gl.getError();
  const colorSamples = gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_SAMPLES);
  const multisampled = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, multisampled);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
  const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  const samples = gl.getParameter(gl.SAMPLES);
  gl.clearColor(0, 1, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
  const resolved = gl.createFramebuffer();
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multisampled);
  gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, resolved);
  const pixel = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  gl.bindFramebuffer(gl.FRAMEBUFFER, multisampled);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, renderbuffer(4, gl.DEPTH_COMPONENT24));
  const mixedIncomplete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_INCOMPLETE_MULTISAMPLE;
  gl.getError();
  renderbuffer(16, gl.RGBA8);
  const tooManyError = gl.getError();
  gl.deleteRenderbuffer(renderbuffer(8, gl.RGBA8));
  gl.bindRenderbuffer(gl.RENDERBUFFER, gl.createRenderbuffer());
  const reusedSamples = boundSamples();
  gl.getError();
  const norm16 = gl.getExtension("EXT_texture_norm16");
  const norm16Samples = norm16 && Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER, norm16.R16_EXT, gl.SAMPLES));
  const norm16Error = gl.getError();
  renderbuffer(4, gl.RGBA8, 16385, 4);
  const refusedError = gl.getError();
  const refusedSamples = boundSamples();
  renderbuffer(8, gl.RGBA8);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 16385, 4);
  const keptError = gl.getError();
  const keptSamples = boundSamples();
  renderbuffer(4, gl.RGBA8, 16384, 1);
  gl.getError();
  const hostRefusedSamples = boundSamples();
  return {
    maxSamples: gl.getParameter(gl.MAX_SAMPLES), storageError, colorSamples, complete, samples,
    pixel: Array.from(pixel), mixedIncomplete, tooManyError, reusedSamples, norm16Samples, norm16Error,
    refusedError, refusedSamples, keptError, keptSamples, hostRefusedSamples
  };
})()`

const Errors = Schema.Array(Schema.Finite)

// A new WebGL 1 context's errors, whose drawing buffer is multisampled, then
// those of storage beyond the host's limit but within the Persona's, which
// only the host refuses: a Session's presentation must add none to the
// host's own.
const readWebGl1Storage = `(() => {
  const gl = document.createElement("canvas").getContext("webgl");
  const created = gl.getError();
  gl.bindRenderbuffer(gl.RENDERBUFFER, gl.createRenderbuffer());
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA4, 16384, 1);
  return [created, gl.getError(), gl.getError()];
})()`

const Allocation = Schema.Struct({
  maxTextureSize: Schema.Finite,
  beyondError: Schema.Finite,
  smallError: Schema.Finite,
  smallLost: Schema.Boolean,
  lost: Schema.Boolean,
  lostError: Schema.Finite
})

// A texture wider than the Persona's maximum, then one wider than the host's
// but too small for a GPU to run out of memory on, then one as large as the
// host's largest image. The GPU process loses the context as it does when a
// GPU runs out of memory, which the page learns on its next round trip, as a
// lost-context event and error.
const readAllocation = (lossDeadline: number) =>
  `(async () => {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2");
  const lost = new Promise((resolve) => canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    resolve(true);
  }));
  const lostWithin = (deadline) => Promise.race([lost, new Promise((resolve) => setTimeout(() => resolve(false), deadline))]);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 16385, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const beyondError = gl.getError();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 16384, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const smallError = gl.getError();
  const smallLost = await lostWithin(500);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 16384, 4096, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.getError();
  return {
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE), beyondError, smallError, smallLost,
    lost: (await lostWithin(${lossDeadline})) && gl.isContextLost(), lostError: gl.getError()
  };
})()`

const Completion = Schema.Struct({
  shader: Schema.Boolean,
  program: Schema.Boolean,
  linked: Schema.Boolean,
  error: Schema.Finite
})

const readCompletion = `(async () => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, "void main(){gl_Position=vec4(0.);}");
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, "precision mediump float;void main(){gl_FragColor=vec4(1.);}"));
  gl.linkProgram(program);
  // A page polls until the link completes, as with any GPU's parallel compile.
  for (let attempt = 0; attempt < 100 && !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    shader: gl.getShaderParameter(vertex, parallel.COMPLETION_STATUS_KHR),
    program: gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR),
    linked: gl.getProgramParameter(program, gl.LINK_STATUS),
    error: gl.getError()
  };
})()`

const Timer = Schema.Struct({ available: Schema.Boolean, elapsed: Schema.Finite, error: Schema.Finite })

const readTimer = `(async () => {
  const gl = document.createElement("canvas").getContext("webgl2");
  const timer = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  const query = gl.createQuery();
  gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.endQuery(timer.TIME_ELAPSED_EXT);
  for (let attempt = 0; attempt < 100 && !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    available: gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE),
    elapsed: gl.getQueryParameter(query, gl.QUERY_RESULT),
    error: gl.getError()
  };
})()`

const State = Schema.Struct({
  caveatContext: Schema.Boolean,
  initialProvokingVertex: Schema.Finite,
  provokingVertex: Schema.Finite,
  viewport: Schema.Array(Schema.Finite),
  error: Schema.Finite,
  lost: Schema.Boolean
})

// What a page reads without drawing: whether a context that must not have a
// major performance caveat is given, the provoking vertex, which only the
// presented extension has, and a viewport larger than the host allows.
const readState = `(() => {
  const caveatContext = document.createElement("canvas")
    .getContext("webgl2", { failIfMajorPerformanceCaveat: true }) !== null;
  const gl = document.createElement("canvas").getContext("webgl2");
  const provoking = gl.getExtension("WEBGL_provoking_vertex");
  const initialProvokingVertex = gl.getParameter(provoking.PROVOKING_VERTEX_WEBGL);
  provoking.provokingVertexWEBGL(provoking.FIRST_VERTEX_CONVENTION_WEBGL);
  const provokingVertex = gl.getParameter(provoking.PROVOKING_VERTEX_WEBGL);
  gl.viewport(0, 0, 16384, 16384);
  return {
    caveatContext, initialProvokingVertex, provokingVertex,
    viewport: Array.from(gl.getParameter(gl.VIEWPORT)), error: gl.getError(), lost: gl.isContextLost()
  };
})()`

const Canvas = Schema.NullOr(Schema.Struct({ width: Schema.Finite, height: Schema.Finite, lost: Schema.Boolean }))

// A canvas wider than the host's largest image.
const readCanvas = `(() => {
  const canvas = document.createElement("canvas");
  canvas.width = 10000;
  canvas.height = 16;
  const gl = canvas.getContext("webgl", { antialias: false });
  return gl && { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight, lost: gl.isContextLost() };
})()`

// The constants a page reads, from the WebGL 2 specification and its
// extensions.
const gl = {
  NO_ERROR: 0,
  INVALID_VALUE: 0x0501,
  INVALID_OPERATION: 0x0502,
  CONTEXT_LOST_WEBGL: 0x9242,
  FIRST_VERTEX_CONVENTION_WEBGL: 0x8e4d,
  LAST_VERTEX_CONVENTION_WEBGL: 0x8e4e
} as const

layer(NodeServices.layer, { excludeTestServices: true })("Session graphics", (it) => {
  it.effect("refuses a Linux Persona with a GPU and display server whose WebGL is not presented, or with a WebGPU adapter, before allocating a context", (test) =>
    Effect.gen(function*() {
      const noPersona = yield* buildPersonaSkip
      test.skip(noPersona !== undefined, noPersona)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      const [wayland, x11] = linuxSessionsFor(version)
      const notPresented =
        "graphics/gpu: Chrome on Linux's WebGL is presented for Intel's Gen9 big cores and Gen11, and NVIDIA's Turing to Blackwell under X11, only"
      const cases = [
        {
          name: "an AMD GPU",
          session: withGpu(wayland!, {
            vendorId: 0x1002,
            deviceId: 0x1638,
            description: "AMD Radeon Graphics (radeonsi renoir ACO)"
          }),
          reason: notPresented
        },
        {
          // Gen12, to which Chrome on Linux gives a WebGPU adapter.
          name: "an Intel Gen12 GPU",
          session: withGpu(wayland!, {
            vendorId: 0x8086,
            deviceId: 0x9a49,
            description: "Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2)"
          }),
          reason: notPresented
        },
        {
          // Gen8, which Mesa gives no ASTC, and with it no OpenGL ES 3.2.
          name: "an Intel Gen8 GPU",
          session: withGpu(wayland!, {
            vendorId: 0x8086,
            deviceId: 0x1616,
            description: "Mesa Intel(R) HD Graphics 5500 (BDW GT2)"
          }),
          reason: notPresented
        },
        {
          // Gen7, which Mesa's crocus driver runs at a lower OpenGL version.
          name: "an Intel Gen7 GPU",
          session: withGpu(x11!, {
            vendorId: 0x8086,
            deviceId: 0x0166,
            description: "Mesa Intel(R) HD Graphics 4000 (IVB GT2)"
          }),
          reason: notPresented
        },
        {
          name: "NVIDIA under Wayland",
          session: {
            ...x11!,
            persona: { ...x11!.persona, linuxDesktop: { ...x11!.persona.linuxDesktop!, displayServer: "wayland" } }
          },
          reason: notPresented
        },
        {
          name: "a WebGPU adapter",
          session: {
            ...wayland!,
            persona: {
              ...wayland!.persona,
              graphics: { ...wayland!.persona.graphics, webgpu: windowsSession(version).persona.graphics.webgpu }
            }
          },
          reason: "graphics/webgpu: a WebGPU adapter on Linux cannot be presented"
        }
      ] satisfies ReadonlyArray<{ name: string; session: BrowserContext.SessionSettings; reason: string }>
      for (const { name, session, reason } of cases) {
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* BrowserContext.make(connection, { session }).pipe(Effect.scoped, Effect.flip)
        assert.strictEqual(error.message, reason, name)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before, name)
      }
    }).pipe(Effect.scoped))

  it.effect("a Linux Session on Intel's Gen9 offers ASTC's LDR profile alone, as Mesa gives its big cores", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const [wayland] = linuxSessionsFor(product.slice(product.indexOf("/") + 1))
      const url = yield* serveBlankPage()
      const host = yield* evaluate(yield* openRegularPage(connection, url), readAstcProfiles, AstcProfiles)
      // Only a host with the HDR profile tells the presentation from the host;
      // LinuxGlTest.HidesAstcHdrWhereTheGpuLacksIt covers it everywhere.
      if (!host?.includes("hdr")) test.skip("the host offers no ASTC HDR")
      const profilesOf = (gpu: BrowserContext.SessionSettings["persona"]["graphics"]["gpu"]) =>
        BrowserContext.make(connection, { session: withGpu(wayland!, gpu) }).pipe(
          Effect.flatMap((session) => openPage(session, url)),
          Effect.flatMap((page) => evaluate(page, readAstcProfiles, AstcProfiles))
        )
      // Kaby Lake, a Gen9 big core, whose sampler Mesa gives LDR and not HDR.
      assert.deepStrictEqual(
        yield* profilesOf({
          vendorId: 0x8086,
          deviceId: 0x5917,
          description: "Mesa Intel(R) UHD Graphics 620 (KBL GT2)"
        }),
        ["ldr"]
      )
      // Ice Lake keeps what the host's ANGLE offers.
      assert.deepStrictEqual(yield* profilesOf(wayland!.persona.graphics.gpu), host)
    }).pipe(Effect.scoped))

  it.effect("a Linux Session's shader translations are ANGLE's for its backend, kept from the last compile through a link and gone with the shader", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const [wayland] = linuxSessionsFor(product.slice(product.indexOf("/") + 1))
      const url = yield* serveBlankPage()
      const session = yield* openPage(yield* BrowserContext.make(connection, { session: wayland! }), url)
      // ESSL, as ANGLE's OpenGL ES backend translates, made at the last compile:
      // an ESSL 1.00 shader stays without a #version line, where GLSL 4.50 has one.
      const translations = yield* evaluate(session, readTranslations, Translations)
      assert.strictEqual(translations.uncompiled, "")
      assert.include(translations.compiled, "(gl_Position = vec4(0.0, 0.0, 0.0, 0.0));")
      assert.notInclude(translations.compiled, "#version")
      assert.strictEqual(translations.sourceReplaced, translations.compiled)
      assert.include(translations.recompiled, "(gl_Position = vec4(0.5, 0.5, 0.5, 0.5));")
      // ANGLE's OpenGL backends add nothing at a link, from source or from the cache.
      const program = uniqueProgram()
      for (const link of [yield* evaluate(session, program, Link), yield* evaluate(session, program, Link)]) {
        assert.notStrictEqual(link.compiled, "")
        assert.strictEqual(link.linked, link.compiled)
      }
      // A shader created after one is deleted, under the name it freed, has no translation until it compiles.
      assert.strictEqual(yield* evaluate(session, readAfterDelete, Schema.String), "")
    }).pipe(Effect.scoped))

  it.effect("a Session presents its GPU while a regular page keeps the host's", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url)
      const regular = yield* openRegularPage(connection, url)
      const presented = yield* evaluate(session, readIdentity, Identity)
      assert.strictEqual(presented.vendor, "Google Inc. (Intel)")
      assert.strictEqual(
        presented.renderer,
        "ANGLE (Intel, Intel(R) UHD Graphics (0x00004688) Direct3D11 vs_5_0 ps_5_0, D3D11)"
      )
      assert.strictEqual(presented.maxTextureSize, 16384)
      assert.match(presented.translated, /^\/\/ INITIAL HLSL BEGIN\n[^]*\n\/\/ VERTEX SHADER END\n$/)
      const host = yield* evaluate(regular, readIdentity, Identity)
      assert.notStrictEqual(host.vendor, presented.vendor)
      assert.notStrictEqual(host.renderer, presented.renderer)
      assert.notInclude(host.translated, "HLSL")
    }).pipe(Effect.scoped))

  it.effect("a shader's translation is the one made when it last compiled", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const translations = yield* evaluate(yield* openWindowsSession(connection, url), readTranslations, Translations)
      assert.strictEqual(translations.uncompiled, "")
      assert.include(translations.compiled, "(gl_Position = float4(0.0, 0.0, 0.0, 0.0));")
      assert.strictEqual(translations.sourceReplaced, translations.compiled)
      assert.include(translations.recompiled, "(gl_Position = float4(0.5, 0.5, 0.5, 0.5));")
    }).pipe(Effect.scoped))

  it.effect("a link from source adds the Direct3D link step's HLSL, and a cached program adds none", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url)
      const program = uniqueProgram()
      const first = yield* evaluate(session, program, Link)
      const again = yield* evaluate(session, program, Link)
      assert.notInclude(first.compiled, "COMPILER INPUT HLSL")
      assert.isTrue(first.linked.startsWith(first.compiled.replace(/\n\/\/ VERTEX SHADER END\n$/, "")))
      assert.include(first.linked, "// COMPILER INPUT HLSL BEGIN\n\nstruct VS_OUTPUT\n")
      assert.include(first.linked, "    float2 v0 : TEXCOORD0;\n")
      assert.strictEqual(again.linked, again.compiled)
    }).pipe(Effect.scoped))

  it.effect("a program linked in one renderer of a Session loads from the cache in another, and in no other Session", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* makeWindowsSession(connection)
      const page = yield* openPage(session, url)
      const crossSitePage = yield* openPage(session, crossSite(url))
      const otherSessionPage = yield* openWindowsSession(connection, crossSite(url))
      assert.notStrictEqual(
        yield* rendererProcess(connection, crossSitePage),
        yield* rendererProcess(connection, page),
        "the Session's pages run in renderers of their own"
      )
      const program = uniqueProgram()
      const first = yield* evaluate(page, program, Link)
      const shared = yield* evaluate(crossSitePage, program, Link)
      const isolated = yield* evaluate(otherSessionPage, program, Link)
      assert.include(first.linked, "// COMPILER INPUT HLSL BEGIN")
      assert.strictEqual(shared.linked, shared.compiled)
      assert.include(isolated.linked, "// COMPILER INPUT HLSL BEGIN")
    }).pipe(Effect.scoped))

  it.effect("a multisample renderbuffer reports its samples while it renders with the host's", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url)
      const samples = yield* evaluate(session, readSamples, Samples)
      assert.deepStrictEqual(samples, {
        maxSamples: 8,
        storageError: gl.NO_ERROR,
        colorSamples: 8,
        complete: true,
        samples: 8,
        pixel: [0, 255, 0, 255],
        // The host has one multisample count; the Persona's GPU keeps 8 and 4 apart.
        mixedIncomplete: true,
        tooManyError: gl.INVALID_OPERATION,
        reusedSamples: 0,
        // Direct3D 11 multisamples 16-bit normalized formats as every color
        // format, and the host is never asked about a format it lacks.
        norm16Samples: [8, 4, 2, 1],
        norm16Error: gl.NO_ERROR,
        // Beyond Direct3D 11's 16384, refused on both, so nothing changes.
        refusedError: gl.INVALID_VALUE,
        refusedSamples: 0,
        keptError: gl.INVALID_VALUE,
        keptSamples: 8,
        // Beyond the host's limit only: the Persona's GPU grants it.
        hostRefusedSamples: 4
      })
      const regular = yield* openRegularPage(connection, url)
      const host = yield* evaluate(regular, readSamples, Samples)
      assert.strictEqual(host.storageError, host.maxSamples >= 8 ? gl.NO_ERROR : gl.INVALID_OPERATION)
      assert.deepStrictEqual(
        yield* evaluate(session, readWebGl1Storage, Errors),
        yield* evaluate(regular, readWebGl1Storage, Errors)
      )
    }).pipe(Effect.scoped))

  it.effect("only an image a GPU could run out of memory on fails as out of memory", (test) =>
    Effect.gen(function*() {
      // Past the host's reading, the case opens a Session with a Persona.
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const regular = yield* openRegularPage(connection, url)
      const host = yield* evaluate(regular, readAllocation(500), Allocation)
      if (host.maxTextureSize >= 16384) test.skip("the host already holds the Persona's images")
      // The regular profile, on the same site, keeps WebGL and the host's limit.
      assert.deepStrictEqual(host, {
        maxTextureSize: host.maxTextureSize,
        beyondError: gl.INVALID_VALUE,
        smallError: gl.INVALID_VALUE,
        smallLost: false,
        lost: false,
        lostError: gl.NO_ERROR
      })
      assert.deepStrictEqual(
        yield* evaluate(yield* openWindowsSession(connection, url), readAllocation(10_000), Allocation),
        {
          maxTextureSize: 16384,
          beyondError: gl.INVALID_VALUE,
          // The host's own error, which no lost context follows.
          smallError: gl.INVALID_VALUE,
          smallLost: false,
          lost: true,
          lostError: gl.CONTEXT_LOST_WEBGL
        }
      )
    }).pipe(Effect.scoped))

  it.effect("parallel shader compile reports completion where the host lacks it", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      assert.deepStrictEqual(
        yield* evaluate(yield* openWindowsSession(connection, url), readCompletion, Completion),
        { shader: true, program: true, linked: true, error: gl.NO_ERROR }
      )
    }).pipe(Effect.scoped))

  it.effect("timer queries run, as Chrome approves them for every desktop GPU", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const timer = yield* evaluate(yield* openWindowsSession(connection, url), readTimer, Timer)
      assert.isTrue(timer.available)
      assert.isAtLeast(timer.elapsed, 0)
      assert.strictEqual(timer.error, gl.NO_ERROR)
    }).pipe(Effect.scoped))

  it.effect("state a page reads without drawing keeps the Persona's values", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      assert.deepStrictEqual(yield* evaluate(yield* openWindowsSession(connection, url), readState, State), {
        caveatContext: true,
        initialProvokingVertex: gl.LAST_VERTEX_CONVENTION_WEBGL,
        provokingVertex: gl.FIRST_VERTEX_CONVENTION_WEBGL,
        viewport: [0, 0, 16384, 16384],
        error: gl.NO_ERROR,
        lost: false
      })
    }).pipe(Effect.scoped))

  it.effect("a canvas wider than the host allows gets the drawing buffer the regular profile gets", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const host = yield* evaluate(yield* openRegularPage(connection, url), readCanvas, Canvas)
      // The drawing buffer is as wide as the host can allocate, where a
      // Windows GPU gives the canvas's width.
      assert.deepStrictEqual(
        yield* evaluate(yield* openWindowsSession(connection, url), readCanvas, Canvas),
        host
      )
      assert.isNotNull(host)
    }).pipe(Effect.scoped))
})
