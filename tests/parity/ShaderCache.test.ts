// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, FileSystem, Option, Schema } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { launch } from "./Launch.ts"
import { crossSite } from "./Server.ts"
import { markProcesses, traceDuring } from "./Trace.ts"

class ShaderCacheTestError extends Schema.TaggedError<ShaderCacheTestError>()("ShaderCacheTestError", {
  message: Schema.String
}) {}

const serve = Effect.fn("ShaderCache.serve")(function*() {
  const server = createServer((request, response) => {
    if (request.url === "/blank") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>")
      return
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
    <body><script>
    performance.mark('xrio-shader-cache');
    const marker = new URL(location.href).searchParams.get('marker');
    const mode = new URL(location.href).searchParams.get('mode');
    const compile = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      document.body.append(canvas);
      const gl = canvas.getContext(mode);
      if (!gl) return { supported: false };
      const prefix = (mode === 'webgl2' ? '#version 300 es\\n' : '') + '// ' + marker + '\\n';
      const vertexSource = prefix + 'void main() { gl_Position = vec4(0,0,0,1); gl_PointSize = 1.0; }';
      const fragmentSource = prefix + 'precision mediump float; ' + (mode === 'webgl2'
        ? 'out vec4 color; void main() { color = vec4(1,0,1,1); }'
        : 'void main() { gl_FragColor = vec4(1,0,1,1); }');
      const shaders = [gl.createShader(gl.VERTEX_SHADER), gl.createShader(gl.FRAGMENT_SHADER)];
      [vertexSource, fragmentSource].forEach((source, index) => {
        gl.shaderSource(shaders[index], source);
        gl.compileShader(shaders[index]);
      });
      const program = gl.createProgram();
      shaders.forEach(shader => gl.attachShader(program, shader));
      gl.linkProgram(program);
      const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
      if (linked) {
        gl.useProgram(program);
        gl.drawArrays(gl.POINTS, 0, 1);
      }
      const pixels = new Uint8Array(4);
      gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      const reading = {
        supported: true,
        linked,
        compiled: shaders.map(shader => gl.getShaderParameter(shader, gl.COMPILE_STATUS)),
        sources: shaders.map(shader => gl.getShaderSource(shader)),
        shaderLogs: shaders.map(shader => gl.getShaderInfoLog(shader)),
        programLog: gl.getProgramInfoLog(program),
        pixels: Array.from(pixels),
        error: gl.getError(),
        vendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : '',
        renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : '',
        version: gl.getParameter(gl.VERSION)
      };
      if (!new URL(location.href).searchParams.has('retain')) {
        gl.useProgram(null);
        gl.deleteProgram(program);
        shaders.forEach(shader => gl.deleteShader(shader));
      }
      gl.finish();
      return reading;
    };
    const report = document.createElement('pre');
    report.id = 'report';
    report.setAttribute('data-reading', JSON.stringify(compile()));
    document.body.append(report);
    </script>`)
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number, ShaderCacheTestError>((resume) => {
      const onError = (error: Error) => resume(Effect.fail(new ShaderCacheTestError({ message: error.message })))
      server.once("error", onError)
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError)
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new ShaderCacheTestError({ message: "The GPU fixture has no port" }))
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
  supported: Schema.Boolean,
  linked: Schema.Boolean,
  compiled: Schema.Array(Schema.Boolean),
  sources: Schema.Array(Schema.String),
  shaderLogs: Schema.Array(Schema.String),
  programLog: Schema.String,
  pixels: Schema.Array(Schema.Int),
  error: Schema.Int,
  vendor: Schema.String,
  renderer: Schema.String,
  version: Schema.String
})

const CacheSample = Schema.Struct({
  name: Schema.Literal("HistogramSample"),
  cat: Schema.Literal("disabled-by-default-histogram_samples"),
  pid: Schema.Int,
  args: Schema.Struct({
    chrome_histogram_sample: Schema.Struct({
      name: Schema.Literals([
        "Gpu.PassthroughProgramCacheLoadHitInCache",
        "GPU.ANGLE.ProgramCache.ProgramCacheHitTimeUS"
      ]),
      sample: Schema.Int
    })
  })
})

const measure = Effect.fn("ShaderCache.measure")(
  function*(connection: Connection.Connection, page: Page.Page, url: string) {
    const { result: reading, events } = yield* traceDuring(
      connection,
      ["disabled-by-default-histogram_samples", "blink.user_timing"],
      Effect.gen(function*() {
        yield* Page.navigate(page, url, { maxWait: "10 seconds", until: "load" })
        const { root } = yield* page.send("DOM.getDocument", {})
        const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
        assert.isAbove(nodeId, 0, "fixture's native GL result")
        const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
        const attributeIndex = attributes.indexOf("data-reading")
        if (attributeIndex === -1) return yield* new ShaderCacheTestError({ message: "No native GL reading" })
        const jsonReading = attributes[attributeIndex + 1]
        if (jsonReading === undefined) return yield* new ShaderCacheTestError({ message: "No native GL reading" })
        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reading))(jsonReading)
      })
    )
    assert.isTrue(reading.supported)
    assert.isTrue(reading.linked)
    assert.deepEqual(reading.compiled, [true, true])
    assert.deepEqual(reading.pixels, [255, 0, 255, 255])
    assert.strictEqual(reading.error, 0)
    const samples = events.flatMap((event) => {
      const sample = Schema.decodeUnknownOption(CacheSample)(event)
      return Option.isSome(sample) ? [sample.value] : []
    })
    return {
      reading,
      gpuPids: [...new Set(samples.map((event) => event.pid))],
      rendererPids: markProcesses(events, "xrio-shader-cache"),
      misses:
        samples.filter((event) =>
          event.args.chrome_histogram_sample.name === "Gpu.PassthroughProgramCacheLoadHitInCache" &&
          event.args.chrome_histogram_sample.sample === 0
        ).length,
      hits:
        samples.filter((event) =>
          event.args.chrome_histogram_sample.name === "Gpu.PassthroughProgramCacheLoadHitInCache" &&
          event.args.chrome_histogram_sample.sample === 1
        ).length,
      programs:
        samples.filter((event) =>
          event.args.chrome_histogram_sample.name === "GPU.ANGLE.ProgramCache.ProgramCacheHitTimeUS"
        ).length
    }
  }
)

const close = Effect.fn("ShaderCache.close")(
  function*<Failure>(connection: Connection.Connection & { readonly exitCode: Effect.Effect<number, Failure> }) {
    yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
    assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
  }
)

layer(NodeServices.layer, { excludeTestServices: true })("Shader cache", (it) => {
  for (const mode of ["webgl", "webgl2"]) {
    it.effect(`${mode} keeps ephemeral shader and program blobs within the Session`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const url = `${base}?mode=${mode}&marker=fresh-${Date.now()}`
        // Cover the hook even if Chromium later enables its callback feature.
        const connection = yield* launch([], undefined, {}, {
          ...Browser.requestSettings,
          disabledFeatures: [...Browser.requestSettings.disabledFeatures, "ANGLEPerContextBlobCache"]
        })
        const contextA = yield* BrowserContext.make(connection)
        const a = yield* Page.open(contextA)
        const b = yield* Page.open(yield* BrowserContext.make(connection))
        const cold = yield* measure(connection, a, url)
        assert.isAbove(cold.misses, 0, "real cold cache path")
        assert.strictEqual(cold.hits, 0)
        assert.strictEqual(cold.programs, 0)
        const warm = yield* measure(connection, a, url)
        assert.isAbove(warm.hits, 0, "same-renderer caching remains enabled")
        assert.isAbove(warm.programs, 0, "native cached program is accepted")
        const other = yield* measure(connection, b, url)
        const local = yield* measure(connection, b, url)
        assert.isAbove(local.programs, 0, "B can reuse its own program")
        const different = yield* measure(connection, b, `${url}-different`)
        assert.strictEqual(different.hits, 0, "different source remains cold")
        assert.strictEqual(different.programs, 0)
        yield* connection.send("Target.disposeBrowserContext", { browserContextId: contextA.id })
        const c = yield* Page.open(yield* BrowserContext.make(connection))
        const afterDisposal = yield* measure(connection, c, url)
        for (const result of [cold, warm, other, local, different, afterDisposal]) {
          assert.lengthOf(result.gpuPids, 1)
          assert.deepEqual(result.gpuPids, cold.gpuPids, "the same GPU process remains alive")
        }
        for (const result of [warm, other, local, afterDisposal]) assert.deepEqual(result.reading, cold.reading)
        yield* close(connection)
        // Check clean shutdown before reporting the shared-cache failure.
        assert.strictEqual(other.hits, 0, "a different Session cannot read A's blob")
        assert.strictEqual(other.programs, 0, "a different Session cannot load A's program")
        assert.strictEqual(afterDisposal.hits, 0, "a fresh Session cannot read disposed Sessions' blobs")
        assert.strictEqual(afterDisposal.programs, 0)
      }))

    it.effect(`${mode} shares programs between the renderers of one BrowserContext, as Chrome does`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const otherSite = crossSite(base)
        const query = `?mode=${mode}&marker=shared-${Date.now()}`
        const regularQuery = `${query}-regular`
        const connection = yield* launch()
        const session = yield* BrowserContext.make(connection)
        const a = yield* Page.open(session)
        const b = yield* Page.open(session)
        const other = yield* Page.open(yield* BrowserContext.make(connection))
        const regular = yield* openRegularPage(connection, `${base}blank`)
        const regularOtherSite = yield* openRegularPage(connection, `${otherSite}blank`)
        const cold = yield* measure(connection, a, `${base}${query}`)
        assert.isAbove(cold.misses, 0, "real cold cache path")
        assert.strictEqual(cold.hits, 0)
        const shared = yield* measure(connection, b, `${otherSite}${query}`)
        const isolated = yield* measure(connection, other, `${otherSite}${query}`)
        const regularCold = yield* measure(connection, regular, `${base}${regularQuery}`)
        const regularShared = yield* measure(connection, regularOtherSite, `${otherSite}${regularQuery}`)
        for (const result of [shared, isolated, regularCold, regularShared]) {
          assert.deepEqual(result.gpuPids, cold.gpuPids, "the same GPU process remains alive")
        }
        for (const [first, second] of [[cold, shared], [regularCold, regularShared]] as const) {
          assert.lengthOf(first.rendererPids, 1)
          assert.lengthOf(second.rendererPids, 1)
          assert.notDeepEqual(
            second.rendererPids,
            first.rendererPids,
            "the other site's page has a renderer of its own"
          )
        }
        assert.deepEqual(shared.reading, cold.reading)
        assert.deepEqual(isolated.reading, cold.reading)
        assert.deepEqual(regularShared.reading, regularCold.reading)
        yield* close(connection)
        assert.isAbove(shared.hits, 0, "another renderer of the Session reads the page's blob")
        assert.isAbove(shared.programs, 0, "another renderer of the Session loads the page's program")
        assert.strictEqual(isolated.hits, 0, "another Session's renderer of the same site cannot read it")
        assert.strictEqual(isolated.programs, 0)
        assert.strictEqual(regularCold.hits, 0, "the regular profile's program is new")
        assert.isAbove(regularShared.programs, 0, "another renderer of the regular profile loads its program")
      }))

    it.effect(`${mode} keeps Session teardown out of a regular page's cache`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const url = `${base}?mode=${mode}&marker=teardown-${Date.now()}`
        const connection = yield* launch()
        const regular = yield* openRegularPage(connection, `${base}blank`)
        const context = yield* BrowserContext.make(connection)
        const a = yield* Page.open(context)
        const cold = yield* measure(connection, a, `${url}&retain=1`)
        assert.isAbove(cold.misses, 0)
        assert.strictEqual(cold.hits, 0)
        yield* connection.send("Target.disposeBrowserContext", { browserContextId: context.id })
        const other = yield* measure(connection, regular, url)
        const warm = yield* measure(connection, regular, url)
        assert.isAbove(warm.programs, 0, "regular caching remains enabled")
        assert.deepEqual(other.reading, cold.reading)
        assert.deepEqual(other.gpuPids, cold.gpuPids)
        assert.lengthOf(other.gpuPids, 1)
        yield* close(connection)
        // Check clean shutdown before reporting the shared-cache failure.
        assert.strictEqual(other.hits, 0, "disposing a Session cannot publish its blobs to the regular cache")
        assert.strictEqual(other.programs, 0)
      }))

    it.effect(`${mode} retains regular teardown and disk reuse without exposing it to a Session`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const url = `${base}?mode=${mode}&marker=persistent-${Date.now()}`
        const fileSystem = yield* FileSystem.FileSystem
        const userDataDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "shader-cache-test-" })
        const first = yield* launch([], userDataDir)
        const a = yield* openRegularPage(first, `${base}blank`)
        const cold = yield* measure(first, a, `${url}&retain=1`)
        assert.isAbove(cold.misses, 0)
        assert.strictEqual(cold.programs, 0)
        // Navigation releases the bound program through native teardown.
        yield* Page.navigate(a, `${base}blank`, { maxWait: "10 seconds", until: "load" })
        const warm = yield* measure(first, a, url)
        assert.deepEqual(warm.gpuPids, cold.gpuPids)
        assert.lengthOf(warm.gpuPids, 1)
        yield* close(first)
        const second = yield* launch([], userDataDir)
        const b = yield* openRegularPage(second, `${base}blank`)
        const persisted = yield* measure(second, b, url)
        const session = yield* Page.open(yield* BrowserContext.make(second))
        const isolated = yield* measure(second, session, url)
        assert.lengthOf(persisted.gpuPids, 1)
        assert.deepEqual(isolated.gpuPids, persisted.gpuPids)
        yield* close(second)
        assert.isAbove(warm.programs, 0, "regular teardown preserves the cached program")
        assert.deepEqual(persisted.reading, cold.reading)
        assert.deepEqual(isolated.reading, cold.reading)
        assert.isAbove(persisted.programs, 0, "regular disk entries remain usable after browser restart")
        assert.strictEqual(isolated.hits, 0, "a fresh Session cannot read regular-profile blobs")
        assert.strictEqual(isolated.programs, 0, "a fresh Session cannot load a regular-profile program")
      }))
  }
})
