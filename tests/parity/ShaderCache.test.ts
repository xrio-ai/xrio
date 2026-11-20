// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio/driver"
import { Effect, FileSystem, Option, Ref, Schema } from "effect"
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
    const flood = Number(new URL(location.href).searchParams.get('flood') ?? 0);
    const compile = marker => {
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
    report.setAttribute('data-reading', JSON.stringify(compile(marker)));
    // More programs of the page's own, to fill its program budget.
    for (let index = 1; index <= flood; index++) compile(marker + '-' + index);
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

/**
 * Waits until the page's `#report` holds the fixture's reading for `marker`, which the fixture writes into each
 * shader's source, and returns it. `Page.navigate` can return before the page has loaded, as when the load takes
 * longer than its `maxWait`. Until then the report may not be there yet, and node ids just read can be dropped, as
 * Blink drops a main frame's node ids once its document is parsed. Should `Page.navigate` give up before the
 * browser answers, it stops the navigation, and the page keeps the previous fixture's document, or keeps it until the
 * navigation commits anyway; the marker tells the two apart only when their markers differ.
 */
const readingOf = Effect.fn("ShaderCache.readingOf")(function*(page: Page.Page, marker: string) {
  const lastRead = yield* Ref.make("nothing, since no read finished")
  // Records what this read found, and yields `undefined`, which the loop takes as not yet.
  const notYet = (found: string) => Ref.set(lastRead, found).pipe(Effect.as(undefined))
  const read = Effect.gen(function*() {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
    if (nodeId === 0) return yield* notYet("no report")
    const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
    const index = attributes.indexOf("data-reading")
    const json = index === -1 ? undefined : attributes[index + 1]
    if (json === undefined) return yield* notYet("a report with no reading")
    const reading = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reading))(json)
    if (reading.sources.every((source) => source.includes(`// ${marker}\n`))) return reading
    return yield* notYet("the reading of another marker")
  }).pipe(Effect.catchIf(
    (error) =>
      error._tag === "CdpProtocolError"
      && error.code === -32000 && error.message === "Could not find node with given id",
    () => notYet("dropped node ids")
  ))
  return yield* Effect.gen(function*() {
    while (true) {
      const reading = yield* read
      if (reading !== undefined) return reading
      yield* Effect.sleep("50 millis")
    }
  }).pipe(Effect.timeoutOrElse({
    duration: "10 seconds",
    orElse: () =>
      Effect.flatMap(Ref.get(lastRead), (last) =>
        Effect.fail(
          new ShaderCacheTestError({
            message: `No reading for ${marker} within 10 seconds; the last read found ${last}`
          })
        ))
  }))
})

const measure = Effect.fn("ShaderCache.measure")(
  function*(connection: Connection.Connection, page: Page.Page, url: string) {
    const { result: reading, events } = yield* traceDuring(
      connection,
      ["disabled-by-default-histogram_samples", "blink.user_timing"],
      Effect.gen(function*() {
        yield* Page.navigate(page, url, { maxWait: "10 seconds", until: "load" })
        return yield* readingOf(page, new URL(url).searchParams.get("marker") ?? "")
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

/** Waits until none of the renderer processes `pids` remains. */
const untilRenderersEnd = Effect.fn("ShaderCache.untilRenderersEnd")(
  function*(connection: Connection.Connection, pids: ReadonlyArray<number>) {
    while (true) {
      const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
      if (!processInfo.some((process) => pids.includes(process.id))) return
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout("10 seconds")
)

const Release = Schema.Struct({
  cat: Schema.Literal("gpu"),
  name: Schema.Literal("BrowserContextShaders::Release"),
  args: Schema.Struct({ bytes: Schema.Int, ended_by: Schema.Literals(["browser context", "channel"]) })
})

/** The releases of ended BrowserContexts' entries among `events`. */
const releases = (events: ReadonlyArray<unknown>) =>
  events.flatMap((event) => {
    const release = Schema.decodeUnknownOption(Release)(event)
    return Option.isSome(release) ? [release.value.args] : []
  })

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

    it.effect(`${mode} keeps one BrowserContext's programs when another links many`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const query = `?mode=${mode}&marker=budget-${Date.now()}`
        // A small program budget, which a hundred small programs fill.
        const connection = yield* launch(["--gpu-disk-cache-size-kb=128"])
        const kept = yield* Page.open(yield* BrowserContext.make(connection))
        const linking = yield* Page.open(yield* BrowserContext.make(connection))
        const keptCold = yield* measure(connection, kept, `${base}${query}-kept`)
        const ownCold = yield* measure(connection, linking, `${base}${query}-own`)
        yield* measure(connection, linking, `${base}${query}-many&flood=100`)
        const own = yield* measure(connection, linking, `${base}${query}-own`)
        const keptAgain = yield* measure(connection, kept, `${base}${query}-kept`)
        for (const result of [ownCold, own, keptAgain]) {
          assert.deepEqual(result.gpuPids, keptCold.gpuPids, "the same GPU process remains alive")
        }
        yield* close(connection)
        assert.strictEqual(own.programs, 0, "a BrowserContext's own programs evict its earlier ones")
        assert.isAbove(keptAgain.programs, 0, "another BrowserContext's programs evict none of its")
      }))

    it.effect(`${mode} keeps a Session's programs between its pages, as Chrome keeps a profile's`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const url = `${base}?mode=${mode}&marker=between-${Date.now()}`
        const connection = yield* launch()
        const session = yield* BrowserContext.make(connection)
        const first = yield* Effect.scoped(Effect.flatMap(Page.open(session), (page) => measure(connection, page, url)))
        assert.lengthOf(first.rendererPids, 1)
        // The Session's only page has closed. Another Session's page takes
        // the spare renderer Chrome keeps for the last BrowserContext that
        // navigated, so none of this Session's renderers remains.
        yield* Page.navigate(yield* Page.open(yield* BrowserContext.make(connection)), `${base}blank`, {
          maxWait: "10 seconds",
          until: "load"
        })
        yield* untilRenderersEnd(connection, first.rendererPids)
        const later = yield* measure(connection, yield* Page.open(session), url)
        assert.deepEqual(later.gpuPids, first.gpuPids, "the same GPU process remains alive")
        assert.deepEqual(later.reading, first.reading)
        yield* close(connection)
        assert.isAbove(later.programs, 0, "a later page of the Session loads its program")
      }))

    it.effect(`${mode} releases a Session's programs once it ends`, () =>
      Effect.gen(function*() {
        const base = yield* serve()
        const url = `${base}?mode=${mode}&marker=released-${Date.now()}`
        const connection = yield* launch()
        const session = yield* BrowserContext.make(connection)
        const linked = yield* measure(connection, yield* Page.open(session), url)
        const { events } = yield* traceDuring(
          connection,
          ["gpu"],
          Effect.gen(function*() {
            yield* connection.send("Target.disposeBrowserContext", { browserContextId: session.id })
            yield* untilRenderersEnd(connection, linked.rendererPids)
            // The GPU process releases on its main thread once both the channel
            // and the BrowserContext have ended there.
            yield* Effect.sleep("2 seconds")
          })
        )
        yield* close(connection)
        // Measured, the Session's channels end before the browser ends it, so
        // the release comes at its end: ended_by "browser context".
        assert.isTrue(
          releases(events).some(({ bytes }) => bytes > 0),
          `the ended Session's entries go; releases: ${JSON.stringify(releases(events))}`
        )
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
