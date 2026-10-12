// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { openRegularPage } from "../RegularPage.ts"
import { evaluate, openWindowsSession } from "./GraphicsPages.ts"
import { launch } from "./Launch.ts"
import { serveBlankPage } from "./Server.ts"

// By default a Session gets no WebGPU adapter, as a regular page gets none on
// a host without a GPU: there a WebGPU canvas's swap chain fails in the GPU
// service, which stops the renderer's whole GPU channel. With the presentation
// turned on, a Session whose Persona has an adapter is given the host's,
// behind the Persona's values, while contexts outside a Session keep Chrome's
// answer. Those cases check devices that request more than the host has, and
// how the host's smaller capacity shows.

// Through the request settings, since Chromium keeps only the last feature list.
const presenting: Browser.RequestSettings = {
  ...Browser.requestSettings,
  enabledFeatures: [...Browser.requestSettings.enabledFeatures, "XrioSessionWebGpuAdapters"]
}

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

layer(NodeServices.layer, { excludeTestServices: true })("Session WebGPU", (it) => {
  it.effect("a Session gets a regular page's adapter until the host can draw WebGPU canvases", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serveBlankPage()
      const regular = yield* evaluate(yield* openRegularPage(connection, url), readAdapter, Adapter)
      // Only the canvas format, which a Session presents without an adapter, differs.
      assert.deepStrictEqual(yield* evaluate(yield* openWindowsSession(connection, url), readAdapter, Adapter), {
        ...regular,
        preferredCanvasFormat: "bgra8unorm"
      })
    }).pipe(Effect.scoped))

  it.effect("a Session with an adapter gets one while a regular page keeps Chrome's none", (test) =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, {}, presenting)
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
      const connection = yield* launch([], undefined, {}, presenting)
      const url = yield* serveBlankPage()
      const session = yield* openWindowsSession(connection, url, (settings) => ({
        ...settings,
        persona: { ...settings.persona, graphics: { ...settings.persona.graphics, webgpu: null } }
      }))
      assert.isNull((yield* evaluate(session, readAdapter, Adapter)).vendor)
    }).pipe(Effect.scoped))

  it.effect("a device gets what it requests and fails as out of memory beyond the host", (test) =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, {}, presenting)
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
