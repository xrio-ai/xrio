// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { graphicsSessionsFor } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { evaluate, openWindowsSession } from "./GraphicsPages.ts"
import { assertUnmarked } from "./IdentityMarker.ts"
import { launch } from "./Launch.ts"
import { serveBlankPage } from "./Server.ts"

// A Session whose Persona has a WebGPU adapter is given the host's, behind the
// Persona's values, while contexts outside a Session keep Chrome's answer. These
// cases check that its canvases draw on the host, that nothing it shows names
// Xrio, devices that request more than the host has, and how the host's
// smaller capacity shows.

const Adapter = Schema.Struct({
  vendor: Schema.NullOr(Schema.String),
  fallbackAvailable: Schema.Boolean,
  preferredCanvasFormat: Schema.String
})

// The default adapter's vendor, and whether a request for a fallback adapter
// gets one. Chrome's only fallback adapters are CPU adapters, which it refuses.
const readAdapter = `(async () => ({
  vendor: (await navigator.gpu.requestAdapter())?.info.vendor ?? null,
  fallbackAvailable: (await navigator.gpu.requestAdapter({ forceFallbackAdapter: true })) !== null,
  preferredCanvasFormat: navigator.gpu.getPreferredCanvasFormat()
}))()`

const HostLimits = Schema.NullOr(Schema.Struct({ maxTextureDimension2D: Schema.Finite, maxBufferSize: Schema.Finite }))

// The limits of the adapter Chrome gives a regular page, if any. Without a
// GPU, Chrome refuses the host's CPU adapter, which Sessions are given.
const readHostLimits = `(async () => {
  const adapter = await navigator.gpu.requestAdapter();
  return adapter && {
    maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
    maxBufferSize: adapter.limits.maxBufferSize
  };
})()`

const Device = Schema.Struct({
  maxBufferSize: Schema.Finite,
  invocations: Schema.Finite,
  shaderF16: Schema.Boolean,
  smallBufferError: Schema.NullOr(Schema.String),
  largeBufferError: Schema.NullOr(Schema.String),
  smallTextureError: Schema.NullOr(Schema.String),
  largeTextureError: Schema.NullOr(Schema.String),
  tooMuch: Schema.String
})

// A device that asks for the Persona's largest buffers, textures and
// workgroups and for shader-f16, which the host's adapter has none of.
const readDevice = `(async () => {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice({
    requiredFeatures: ["shader-f16"],
    requiredLimits: {
      maxBufferSize: 2147483648,
      maxComputeInvocationsPerWorkgroup: 1024,
      maxTextureDimension2D: 16384
    }
  });
  const allocate = async (create) => {
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    create();
    const validation = await device.popErrorScope();
    const outOfMemory = await device.popErrorScope();
    return validation?.constructor.name ?? outOfMemory?.constructor.name ?? null;
  };
  const buffer = (size) => () => device.createBuffer({ size, usage: GPUBufferUsage.STORAGE });
  const texture = (width, height) => () =>
    device.createTexture({ size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING });
  const tooMuch = await adapter.requestDevice({ requiredLimits: { maxBufferSize: 4294967296 } })
    .then(() => "granted", (error) => error.name + ": " + error.message);
  return {
    maxBufferSize: device.limits.maxBufferSize,
    invocations: device.limits.maxComputeInvocationsPerWorkgroup,
    shaderF16: device.features.has("shader-f16"),
    smallBufferError: await allocate(buffer(1024)),
    largeBufferError: await allocate(buffer(1610612736)),
    smallTextureError: await allocate(texture(16384, 1)),
    largeTextureError: await allocate(texture(16384, 4096)),
    tooMuch
  };
})()`

const Canvas = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  formats: Schema.Record(Schema.String, Schema.String),
  texels: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
  copied: Schema.Array(Schema.Finite),
  copiedTwoD: Schema.Array(Schema.Finite),
  copiedWebGl: Schema.Array(Schema.Finite),
  uncapturedErrors: Schema.Array(Schema.String),
  deviceLost: Schema.NullOr(Schema.String),
  webGlLost: Schema.Boolean,
  webGlPixel: Schema.Array(Schema.Finite)
})

// Draws red, through a pipeline that targets each canvas's configured format,
// to WebGPU canvases of each format a canvas can have, with storage where the
// format allows it, and reads each one's texture back.
// It then copies the first into a 2D canvas, copies a 2D canvas and a WebGL
// canvas the same way, and lets the canvases be presented beside one that
// nothing draws to. The page also keeps a WebGL context cleared to green and
// a WebGPU device of its own, which a failure in a canvas's swap chain would
// lose with the rest of the renderer's GPU channel.
const drawCanvas = `(async () => {
  const device = await (await navigator.gpu.requestAdapter()).requestDevice();
  const other = await (await navigator.gpu.requestAdapter()).requestDevice();
  let deviceLost = null;
  const uncapturedErrors = [];
  for (const each of [device, other]) {
    each.lost.then((info) => { deviceLost ??= info.reason + ": " + info.message; });
    each.addEventListener("uncapturederror", (event) => uncapturedErrors.push(event.error.message));
  }
  const webGl = document.createElement("canvas").getContext("webgl2", { preserveDrawingBuffer: true });
  let webGlLost = false;
  webGl.canvas.addEventListener("webglcontextlost", () => { webGlLost = true; });
  webGl.clearColor(0, 1, 0, 1);
  webGl.clear(webGl.COLOR_BUFFER_BIT);

  const configured = (format, usage = 0) => {
    const canvas = document.createElement("canvas");
    canvas.width = 100;
    canvas.height = 16;
    document.body.append(canvas);
    const context = canvas.getContext("webgpu");
    context.configure({ device, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | usage });
    return context;
  };
  const module = device.createShaderModule({ code: \`
    @vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
      let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
      return vec4f(corners[index], 0, 1);
    }
    @fragment fn fragment() -> @location(0) vec4f {
      return vec4f(1, 0, 0, 1);
    }\` });
  const formats = {};
  const readers = [];
  const draw = (context, encoder, bytes) => {
    const format = context.getConfiguration().format;
    const texture = context.getCurrentTexture();
    formats[format] = texture.format;
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: texture.createView(), loadOp: "clear", storeOp: "store" }]
    });
    pass.setPipeline(device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vertex" },
      fragment: { module, entryPoint: "fragment", targets: [{ format }] }
    }));
    pass.draw(3);
    pass.end();
    const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyTextureToBuffer({ texture, origin: [50, 8] }, { buffer, bytesPerRow: 256 }, [1, 1]);
    readers.push(async () => {
      await buffer.mapAsync(GPUMapMode.READ);
      return [format, [...new Uint8Array(buffer.getMappedRange())]];
    });
  };
  const storage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
  const preferred = configured(navigator.gpu.getPreferredCanvasFormat());
  device.pushErrorScope("validation");
  const encoder = device.createCommandEncoder();
  draw(preferred, encoder, 4);
  draw(configured("rgba8unorm", storage), encoder, 4);
  draw(configured("rgba16float", storage), encoder, 8);
  device.queue.submit([encoder.finish()]);

  const copy = (source) => {
    const twoD = new OffscreenCanvas(100, 16).getContext("2d");
    twoD.drawImage(source, 0, 0);
    return [...twoD.getImageData(50, 8, 1, 1).data];
  };
  const copied = copy(preferred.canvas);
  const blue = document.createElement("canvas");
  blue.width = 100;
  blue.height = 16;
  const blueContext = blue.getContext("2d");
  blueContext.fillStyle = "#0000ff";
  blueContext.fillRect(0, 0, 100, 16);
  const copiedTwoD = copy(blue);
  const copiedWebGl = copy(webGl.canvas);
  configured(navigator.gpu.getPreferredCanvasFormat()).getCurrentTexture();
  const error = await device.popErrorScope();
  const texels = Object.fromEntries(await Promise.all(readers.map((read) => read())));

  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await device.queue.onSubmittedWorkDone();
  await other.queue.onSubmittedWorkDone();
  const webGlPixel = new Uint8Array(4);
  webGl.readPixels(0, 0, 1, 1, webGl.RGBA, webGl.UNSIGNED_BYTE, webGlPixel);
  return {
    error: error?.message ?? null,
    formats,
    texels,
    copied,
    copiedTwoD,
    copiedWebGl,
    uncapturedErrors,
    deviceLost,
    webGlLost: webGlLost || webGl.isContextLost(),
    webGlPixel: [...webGlPixel]
  };
})()`

const Shown = Schema.Array(Schema.Struct({ where: Schema.String, value: Schema.String }))

// Every string the adapter shows a page, and what a device says of a shader
// that does not compile: the compilation messages and the validation error.
const readShown = `(async () => {
  const adapter = await navigator.gpu.requestAdapter();
  const shown = [];
  for (const key of ["vendor", "architecture", "device", "description"]) {
    shown.push({ where: "info." + key, value: adapter.info[key] });
  }
  for (const feature of adapter.features) shown.push({ where: "feature", value: feature });
  for (const key in adapter.limits) shown.push({ where: "limit", value: key });
  const device = await adapter.requestDevice();
  device.pushErrorScope("validation");
  const module = device.createShaderModule({
    code: "@compute @workgroup_size(1) fn main() { let x: i32 = undefined_name; }"
  });
  for (const message of (await module.getCompilationInfo()).messages) {
    shown.push({ where: "compilation message", value: message.message });
  }
  device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
  shown.push({ where: "validation error", value: (await device.popErrorScope())?.message ?? "" });
  return shown;
})()`

layer(NodeServices.layer, { excludeTestServices: true })("Session WebGPU", (it) => {
  it.effect("a Session's WebGPU canvases draw, keeping the page's other devices, canvases and WebGL", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const host = yield* evaluate(yield* openRegularPage(connection, url), readHostLimits, HostLimits)
      const session = yield* openWindowsSession(connection, url)
      const red = [255, 0, 0, 255]
      assert.deepStrictEqual(yield* evaluate(session, drawCanvas, Canvas), {
        error: null,
        formats: { bgra8unorm: "bgra8unorm", rgba8unorm: "rgba8unorm", rgba16float: "rgba16float" },
        texels: {
          bgra8unorm: [0, 0, 255, 255],
          rgba8unorm: red,
          // Half-precision 1, 0, 0, 1, little-endian.
          rgba16float: [0, 60, 0, 0, 0, 0, 0, 60]
        },
        // A copy Blink makes of a WebGPU canvas needs a GPU raster context,
        // which a renderer gets only when the GPU process runs Skia: not on a
        // host whose regular pages get no adapter, where it reads transparent.
        copied: host === null ? [0, 0, 0, 0] : red,
        copiedTwoD: [0, 0, 255, 255],
        copiedWebGl: [0, 255, 0, 255],
        uncapturedErrors: [],
        deviceLost: null,
        webGlLost: false,
        webGlPixel: [0, 255, 0, 255]
      })
    }).pipe(Effect.scoped))

  it.effect("nothing a Session's adapter shows names Xrio, nor do its shader errors", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const { product } = yield* connection.send("Browser.getVersion", {})
      for (const settings of graphicsSessionsFor(product.slice(product.indexOf("/") + 1))) {
        if (settings.persona.graphics.webgpu === null) continue
        const page = yield* Page.open(yield* BrowserContext.make(connection, { session: settings }))
        yield* Page.navigate(page, url, { maxWait: "10 seconds" })
        const shown = yield* evaluate(page, readShown, Shown)
        const where = settings.persona.id
        assert.isTrue(shown.some((item) => item.where === "compilation message"), where)
        assert.isNotEmpty(shown.find((item) => item.where === "validation error")?.value, where)
        for (const item of shown) assertUnmarked(item.value, `${where} ${item.where}`)
      }
    }).pipe(Effect.scoped))

  it.effect("a Session with an adapter gets one while a regular page keeps Chrome's none", (test) =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url)
      const regular = yield* openRegularPage(connection, url)
      assert.deepStrictEqual(yield* evaluate(session, readAdapter, Adapter), {
        vendor: "intel",
        fallbackAvailable: false,
        preferredCanvasFormat: "bgra8unorm"
      })
      // Chrome's own answer on a host without a GPU, which refuses its CPU
      // adapter. A host with a GPU of its own gives that one.
      if ((yield* evaluate(regular, readHostLimits, HostLimits)) !== null) {
        test.skip("the host has a GPU of its own, which Chrome gives regular pages")
      }
      assert.isNull((yield* evaluate(regular, readAdapter, Adapter)).vendor)
    }).pipe(Effect.scoped))

  it.effect("a Persona without an adapter gets none", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url, (settings) => ({
        ...settings,
        persona: { ...settings.persona, graphics: { ...settings.persona.graphics, webgpu: null } }
      }))
      assert.isNull((yield* evaluate(session, readAdapter, Adapter)).vendor)
    }).pipe(Effect.scoped))

  it.effect("a device gets what it requests and fails as out of memory beyond the host", (test) =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const host = yield* evaluate(yield* openRegularPage(connection, url), readHostLimits, HostLimits)
      if (host !== null && host.maxTextureDimension2D >= 16384 && host.maxBufferSize >= 2147483648) {
        test.skip("the host's own GPU already holds the Persona's allocations")
      }
      const session = yield* openWindowsSession(connection, url)
      assert.deepStrictEqual(yield* evaluate(session, readDevice, Device), {
        maxBufferSize: 2147483648,
        invocations: 1024,
        shaderF16: true,
        smallBufferError: null,
        largeBufferError: "GPUOutOfMemoryError",
        // Too small for any GPU to run out of memory on: Dawn's own error.
        smallTextureError: "GPUValidationError",
        largeTextureError: "GPUOutOfMemoryError",
        // Dawn's own refusal, naming the limit and the adapter's value.
        tooMuch: "OperationError: Failed to execute 'requestDevice' on 'GPUAdapter': " +
          "Required limit (4294967296) is greater than the supported limit (2147483648).\n" +
          " - While validating maxBufferSize\n - While validating required limits\n"
      })
    }).pipe(Effect.scoped))
})
