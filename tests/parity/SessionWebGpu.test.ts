// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-ai/driver"
import { Effect, Schema } from "effect"
import { graphicsSessionsFor } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { evaluate, openWindowsSession } from "./GraphicsPages.ts"
import { assertUnmarked } from "./IdentityMarker.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { serveBlankPage } from "./Server.ts"
import { personasHere, withoutPersonas } from "./Skips.ts"

// A Session whose Persona has a WebGPU adapter is given the host's, behind the
// Persona's values, while contexts outside a Session keep Chrome's answer.
// These cases check that its canvases draw on the host and give copies their
// texels, that nothing it shows names Xrio, devices that request more than the
// host has, and how the host's smaller capacity shows.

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

// What a page keeps beside its WebGPU canvases, which a failure in a canvas's
// swap chain or its copies would lose with the rest of the renderer's GPU
// channel: a second WebGPU device, a WebGL 2 context cleared to green, and
// copies of a 2D canvas and of that WebGL canvas.
const Contained = {
  copiedTwoD: Schema.Array(Schema.Finite),
  copiedWebGl: Schema.Array(Schema.Finite),
  uncapturedErrors: Schema.Array(Schema.String),
  deviceLost: Schema.NullOr(Schema.String),
  webGlLost: Schema.Boolean,
  webGlPixel: Schema.Array(Schema.Finite)
}

const contained = {
  copiedTwoD: [0, 0, 255, 255],
  copiedWebGl: [0, 255, 0, 255],
  uncapturedErrors: [],
  deviceLost: null,
  webGlLost: false,
  webGlPixel: [0, 255, 0, 255]
}

// Opens the page's device, the second device and the WebGL context.
const openBeside = `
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
  webGl.clear(webGl.COLOR_BUFFER_BIT);`

// Copies a blue 2D canvas and the WebGL canvas, lets the canvases be
// presented, and reads what the page kept into `contained`.
const readBeside = `
  const firstTexel = (source) => {
    const twoD = new OffscreenCanvas(1, 1).getContext("2d");
    twoD.drawImage(source, 0, 0);
    return [...twoD.getImageData(0, 0, 1, 1).data];
  };
  const blue = document.createElement("canvas").getContext("2d");
  blue.fillStyle = "#0000ff";
  blue.fillRect(0, 0, blue.canvas.width, blue.canvas.height);
  const copiedTwoD = firstTexel(blue.canvas);
  const copiedWebGl = firstTexel(webGl.canvas);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await device.queue.onSubmittedWorkDone();
  await other.queue.onSubmittedWorkDone();
  const webGlPixel = new Uint8Array(4);
  webGl.readPixels(0, 0, 1, 1, webGl.RGBA, webGl.UNSIGNED_BYTE, webGlPixel);
  const contained = {
    copiedTwoD,
    copiedWebGl,
    uncapturedErrors,
    deviceLost,
    webGlLost: webGlLost || webGl.isContextLost(),
    webGlPixel: [...webGlPixel]
  };`

const Canvas = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  formats: Schema.Record(Schema.String, Schema.String),
  texels: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
  copied: Schema.Array(Schema.Finite),
  ...Contained
})

// Draws red, through a pipeline that targets each canvas's configured format,
// to WebGPU canvases of each format a canvas can have, with storage where the
// format allows it, and reads each one's texture back. It copies the first
// into a 2D canvas, and lets the canvases be presented beside one that nothing
// draws to.
const drawCanvas = `(async () => {
  ${openBeside}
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

  const twoD = new OffscreenCanvas(100, 16).getContext("2d");
  twoD.drawImage(preferred.canvas, 0, 0);
  const copied = [...twoD.getImageData(50, 8, 1, 1).data];
  configured(navigator.gpu.getPreferredCanvasFormat()).getCurrentTexture();
  const error = await device.popErrorScope();
  const texels = Object.fromEntries(await Promise.all(readers.map((read) => read())));
  ${readBeside}
  return { error: error?.message ?? null, formats, texels, copied, ...contained };
})()`

const canvasFormats = ["bgra8unorm", "rgba8unorm", "rgba16float"] as const
const alphaModes = ["opaque", "premultiplied"] as const
const copyMethods = [
  "drawImage",
  "toDataURL",
  "toBlob",
  "createImageBitmap",
  "texImage2D",
  "copyExternalImageToTexture"
] as const

// Four texels, as WebGPU's conformance tests draw them to read a canvas back:
// blue, green, red and yellow from the top left, each channel 0.4 with alpha
// 0.4.
const fourTexels = `
  @vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    return vec4f(corners[index], 0, 1);
  }
  @fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let right = position.x > 1;
    let bottom = position.y > 1;
    if (!bottom && !right) { return vec4f(0, 0, 0.4, 0.4); }
    if (!bottom) { return vec4f(0, 0.4, 0, 0.4); }
    if (!right) { return vec4f(0.4, 0, 0, 0.4); }
    return vec4f(0.4, 0.4, 0, 0.4);
  }`

// Configures a 2 by 2 canvas, in a page or a worker, and draws the four
// texels to it.
const drawTexels = `(device, canvas, format, alphaMode) => {
  canvas.width = 2;
  canvas.height = 2;
  const context = canvas.getContext("webgpu");
  context.configure({ device, format, alphaMode });
  const module = device.createShaderModule({ code: ${JSON.stringify(fourTexels)} });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store" }]
  });
  pass.setPipeline(device.createRenderPipeline({
    layout: "auto",
    vertex: { module, entryPoint: "vertex" },
    fragment: { module, entryPoint: "fragment", targets: [{ format }] }
  }));
  pass.draw(3);
  pass.end();
  device.queue.submit([encoder.finish()]);
  return canvas;
}`

// Reads a canvas's or an image's four texels through a 2D OffscreenCanvas, in a
// page or a worker.
const readTexels = `(source) => {
  const twoD = new OffscreenCanvas(2, 2).getContext("2d");
  twoD.drawImage(source, 0, 0);
  return [...twoD.getImageData(0, 0, 2, 2).data];
}`

// A dedicated worker's script: it draws the four texels to an OffscreenCanvas,
// copies it into a 2D canvas there, and encodes it with convertToBlob().
const copyInWorker = `onmessage = async () => {
  const device = await (await navigator.gpu.requestAdapter()).requestDevice();
  const canvas = (${drawTexels})(device, new OffscreenCanvas(2, 2), "rgba8unorm", "premultiplied");
  postMessage({ drawImage: (${readTexels})(canvas), blob: await canvas.convertToBlob() });
};`

// Defines `draw`, for a canvas in the page, and `takeCopies`, which takes
// every copy Blink makes of a canvas at once, as a page would in one task:
// drawn into a 2D canvas, encoded by toDataURL() and toBlob(), made an
// ImageBitmap, uploaded to a WebGL texture, and copied into a WebGPU texture.
// It reads the texels of each copy, and keeps WebGL's errors in
// `webGlErrors`. Needs `device`.
const copying = `
  const drawTexels = ${drawTexels};
  const draw = (format, alphaMode) => {
    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    return drawTexels(device, canvas, format, alphaMode);
  };
  const texels = ${readTexels};
  const decoded = async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return texels(image);
  };
  const upload = document.createElement("canvas").getContext("webgl");
  const webGlErrors = [];
  const uploaded = (canvas) => {
    const texture = upload.createTexture();
    upload.bindTexture(upload.TEXTURE_2D, texture);
    upload.texImage2D(upload.TEXTURE_2D, 0, upload.RGBA, upload.RGBA, upload.UNSIGNED_BYTE, canvas);
    const framebuffer = upload.createFramebuffer();
    upload.bindFramebuffer(upload.FRAMEBUFFER, framebuffer);
    upload.framebufferTexture2D(upload.FRAMEBUFFER, upload.COLOR_ATTACHMENT0, upload.TEXTURE_2D, texture, 0);
    const pixels = new Uint8Array(16);
    upload.readPixels(0, 0, 2, 2, upload.RGBA, upload.UNSIGNED_BYTE, pixels);
    webGlErrors.push(upload.getError());
    upload.deleteFramebuffer(framebuffer);
    upload.deleteTexture(texture);
    return [...pixels];
  };
  const copied = async (canvas) => {
    const texture = device.createTexture({
      size: [2, 2],
      format: "rgba8unorm",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT
    });
    device.queue.copyExternalImageToTexture({ source: canvas }, { texture }, [2, 2]);
    const buffer = device.createBuffer({ size: 264, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: 256 }, [2, 2]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange());
    return [...bytes.slice(0, 8), ...bytes.slice(256, 264)];
  };
  const takeCopies = async (canvas) => {
    const taken = {
      drawImage: texels(canvas),
      toDataURL: decoded(canvas.toDataURL()),
      toBlob: new Promise((resolve) => canvas.toBlob(resolve)).then((blob) => decoded(URL.createObjectURL(blob))),
      createImageBitmap: createImageBitmap(canvas).then(texels),
      texImage2D: uploaded(canvas),
      copyExternalImageToTexture: copied(canvas)
    };
    const read = {};
    for (const method in taken) read[method] = await taken[method];
    return read;
  };`

const Texels = Schema.Array(Schema.Finite)
const CopiesOfEach = Schema.Record(Schema.String, Schema.Record(Schema.String, Texels))

const Copies = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  copies: CopiesOfEach,
  webGlErrors: Schema.Array(Schema.Finite),
  ...Contained
})

// Draws the four texels to a canvas of each format and alpha mode and takes
// every copy of each canvas in the task that drew it.
const copyCanvases = `(async () => {
  ${openBeside}
  ${copying}
  upload.canvas.addEventListener("webglcontextlost", () => { webGlLost = true; });
  device.pushErrorScope("validation");
  const taking = {};
  for (const format of ${JSON.stringify(canvasFormats)}) {
    for (const alphaMode of ${JSON.stringify(alphaModes)}) {
      taking[format + " " + alphaMode] = takeCopies(draw(format, alphaMode));
    }
  }
  const copies = {};
  for (const key in taking) copies[key] = await taking[key];
  const error = await device.popErrorScope();
  if (upload.isContextLost()) webGlLost = true;
  ${readBeside}
  return { error: error?.message ?? null, copies, webGlErrors, ...contained };
})()`

const Later = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  presented: CopiesOfEach,
  worker: Schema.Struct({ drawImage: Texels, convertToBlob: Texels }),
  destroyed: Schema.Struct({ drawImage: Texels, toDataURL: Texels })
})

// Draws the four texels to a premultiplied canvas of each format, lets the
// frame be presented, and only then takes every copy. Then has a dedicated
// worker draw and copy them (`copyInWorker`). Last, it copies an opaque
// canvas whose device was destroyed.
const copyLater = `(async () => {
  const device = await (await navigator.gpu.requestAdapter()).requestDevice();
  ${copying}
  device.pushErrorScope("validation");
  const canvases = {};
  for (const format of ${JSON.stringify(canvasFormats)}) canvases[format] = draw(format, "premultiplied");
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const presented = {};
  for (const format in canvases) presented[format] = await takeCopies(canvases[format]);
  const error = await device.popErrorScope();

  const worker = new Worker(URL.createObjectURL(
    new Blob([${JSON.stringify(copyInWorker)}], { type: "text/javascript" })
  ));
  const fromWorker = await new Promise((resolve) => {
    worker.onmessage = (event) => resolve(event.data);
    worker.postMessage(null);
  });
  worker.terminate();

  const opaque = draw("rgba8unorm", "opaque");
  device.destroy();
  const destroyed = { drawImage: texels(opaque), toDataURL: await decoded(opaque.toDataURL()) };
  return {
    error: error?.message ?? null,
    presented,
    worker: { drawImage: fromWorker.drawImage, convertToBlob: texels(await createImageBitmap(fromWorker.blob)) },
    destroyed
  };
})()`

// What each copy reads, from the top left: blue, green, red and yellow, each
// channel 0x66. An opaque canvas's alpha is 1, and a premultiplied canvas's
// colors come out unpremultiplied, with alpha 0x66.
const copiedTexels = {
  opaque: [0, 0, 0x66, 0xff, 0, 0x66, 0, 0xff, 0x66, 0, 0, 0xff, 0x66, 0x66, 0, 0xff],
  premultiplied: [0, 0, 0xff, 0x66, 0, 0xff, 0, 0x66, 0xff, 0, 0, 0x66, 0xff, 0xff, 0, 0x66]
}

const blank = Array.from({ length: 16 }, () => 0)
const opaqueBlack = Array.from({ length: 16 }, (_, index) => index % 4 === 3 ? 255 : 0)

const everyCopy = (texels: ReadonlyArray<number>) => Object.fromEntries(copyMethods.map((method) => [method, texels]))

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
  it.effect("a Session's WebGPU canvases draw, keeping the page's other devices, canvases and WebGL", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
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
        copied: red,
        ...contained
      })
    }).pipe(Effect.scoped))

  it.effect("every copy of a Session's WebGPU canvas gives its texels, keeping the page's other devices and WebGL", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url)
      assert.deepStrictEqual(yield* evaluate(session, copyCanvases, Copies), {
        error: null,
        copies: Object.fromEntries(
          canvasFormats.flatMap((format) =>
            alphaModes.map((alphaMode) => [`${format} ${alphaMode}`, everyCopy(copiedTexels[alphaMode])])
          )
        ),
        webGlErrors: Array.from({ length: canvasFormats.length * alphaModes.length }, () => 0),
        ...contained
      })
    }).pipe(Effect.scoped))

  it.effect("a Session's WebGPU canvas copies after its frame is presented, in a worker and once its device is destroyed", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url)
      assert.deepStrictEqual(yield* evaluate(session, copyLater, Later), {
        error: null,
        // With no current texture, toDataURL() and toBlob() read the presented
        // frame, and the other copies are blank, as Chrome for Testing of Xrio
        // Browser's Chromium version when they were read gives them on a Mac
        // with GPU compositing. A presented rgba16float frame reads blank,
        // with no error, where that Chrome gives its texels: over software GL
        // the GPU service reads only 8-bit textures back for WebGPU.
        presented: Object.fromEntries(canvasFormats.map((format) => [format, {
          ...everyCopy(blank),
          ...(format === "rgba16float"
            ? {}
            : { toDataURL: copiedTexels.premultiplied, toBlob: copiedTexels.premultiplied })
        }])),
        worker: { drawImage: copiedTexels.premultiplied, convertToBlob: copiedTexels.premultiplied },
        // As Chrome clears it: black, since the canvas is opaque.
        destroyed: { drawImage: opaqueBlack, toDataURL: opaqueBlack }
      })
    }).pipe(Effect.scoped))

  it.effect("nothing a Session's adapter shows names Xrio, nor do its shader errors", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const { product } = yield* connection.send("Browser.getVersion", {})
      for (const settings of graphicsSessionsFor(product.slice(product.indexOf("/") + 1))) {
        if (settings.persona.graphics.webgpu === null) continue
        const page = yield* Page.open(yield* BrowserContext.make(connection, { session: settings }))
        yield* Page.navigate(page, url, { maxWait: browserEventBound })
        const shown = yield* evaluate(page, readShown, Shown)
        const where = settings.persona.id
        assert.isTrue(shown.some((item) => item.where === "compilation message"), where)
        assert.isNotEmpty(shown.find((item) => item.where === "validation error")?.value, where)
        for (const item of shown) assertUnmarked(item.value, `${where} ${item.where}`)
      }
    }).pipe(Effect.scoped))

  it.effect("a Session with an adapter gets one while a regular page keeps Chrome's none", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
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

  it.effect("a Persona without an adapter gets none", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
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
      // Past the host's reading, the case opens a Session with a Persona.
      test.skip(!personasHere, withoutPersonas)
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
