// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { openRegularPage } from "../RegularPage.ts"
import { assertUnmarked } from "./IdentityMarker.ts"
import { launch } from "./Launch.ts"

class NativeIdentityFixtureError extends Schema.TaggedError<NativeIdentityFixtureError>()(
  "NativeIdentityFixtureError",
  { message: Schema.String }
) {}

const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const publicKey = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" })
const publicKeyHash = createHash("sha256").update(publicKey).digest("base64")

const fixture = Effect.fn("NativeIdentity.fixture")(function*() {
  const httpRequests: Array<string> = []
  const httpsRequests: Array<string> = []
  const http = createHttpServer((request, response) => {
    httpRequests.push(request.url ?? "")
    if (request.url === "/empty-error") {
      // An empty error response selects Chromium's own error document.
      response.writeHead(503).end()
    } else if (request.url === "/blank") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>Blank fixture</body>")
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><pre id="report"></pre><script>
        const readings = [];
        try {
          for (const mode of ['webgl', 'webgl2']) {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const gl = canvas.getContext(mode);
            if (!gl) throw new Error(mode + ' is unavailable');
            const debug = gl.getExtension('WEBGL_debug_renderer_info');
            if (!debug) throw new Error(mode + ' debug identity is unavailable');
            gl.clearColor(1, 0, 1, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            const pixel = new Uint8Array(4);
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
            const shader = gl.createShader(gl.FRAGMENT_SHADER);
            gl.shaderSource(shader, 'this is not valid GLSL;');
            gl.compileShader(shader);
            const shaderCompiled = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
            const shaderError = gl.getShaderInfoLog(shader);
            gl.deleteShader(shader);
            readings.push({
              mode, vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER),
              version: gl.getParameter(gl.VERSION), shadingVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
              unmaskedVendor: gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
              unmaskedRenderer: gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
              extensions: gl.getSupportedExtensions(), pixel: [...pixel], error: gl.getError(), shaderCompiled, shaderError
            });
          }
          document.querySelector('#report').setAttribute('data-result', JSON.stringify({state: 'complete', readings}));
        } catch (error) {
          document.querySelector('#report').setAttribute('data-result', JSON.stringify({state: 'failed', readings, message: error.message}));
        }
      </script>`)
    }
  })
  const https = createHttpsServer({ key: certificate, cert: certificate }, (request, response) => {
    httpsRequests.push(request.url ?? "")
    // A trusted control must reach this body; the certificate error must not.
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><body>Xrio fixture control</body>")
  })
  const ports: Array<number> = []
  for (const server of [http, https]) {
    ports.push(
      yield* Effect.acquireRelease(
        Effect.callback<number, NativeIdentityFixtureError>((resume) => {
          const onError = (error: Error) =>
            resume(Effect.fail(new NativeIdentityFixtureError({ message: error.message })))
          server.once("error", onError)
          server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", onError)
            const address = server.address()
            resume(
              address === null || typeof address === "string"
                ? Effect.fail(new NativeIdentityFixtureError({ message: "No fixture port" }))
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
    )
  }
  return {
    httpUrl: `http://127.0.0.1:${ports[0]}`,
    httpsUrl: `https://127.0.0.1:${ports[1]}`,
    httpRequests,
    httpsRequests
  }
})

// Lit inserts a random nine-digit decimal marker in these exact comments.
// https://github.com/lit/lit/blob/lit-html%403.3.0/packages/lit-html/src/lit-html.ts#L349
// Chromium resolves that dependency here:
// https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.80/third_party/lit/v3_0/rollup.config.mjs
// Classify new matches before widening this exception: resource data can also
// contain hexadecimal words. Keep every other token checked.
const withoutTemplateMarkers = (html: string): string => html.replace(/<!--\?lit\$\d{9}\$-->/gu, "")

const Graphics = Schema.Struct({
  state: Schema.String,
  message: Schema.optional(Schema.String),
  readings: Schema.Array(Schema.Struct({
    mode: Schema.String,
    vendor: Schema.String,
    renderer: Schema.String,
    version: Schema.String,
    shadingVersion: Schema.String,
    unmaskedVendor: Schema.String,
    unmaskedRenderer: Schema.String,
    extensions: Schema.Array(Schema.String),
    pixel: Schema.Array(Schema.Int),
    error: Schema.Int,
    shaderCompiled: Schema.Boolean,
    shaderError: Schema.String
  }))
})

const graphics = Effect.fn("NativeIdentity.graphics")(function*(page: Page.Page) {
  while (true) {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#report" })
    if (nodeId > 0) {
      const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
      const index = attributes.indexOf("data-result")
      const value = index < 0 ? undefined : attributes[index + 1]
      if (value !== undefined) return yield* Schema.decodeEffect(Schema.fromJsonString(Graphics))(value)
    }
    yield* Effect.sleep("20 millis")
  }
}, Effect.timeout("10 seconds"))

const documentContaining = Effect.fn("NativeIdentity.documentContaining")(
  function*(page: Page.Page, expected: string, selector: string) {
    const read = Effect.gen(function*() {
      const { root } = yield* page.send("DOM.getDocument", {})
      const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector })
      if (nodeId > 0) {
        const element = yield* page.send("DOM.getOuterHTML", { nodeId })
        if (element.outerHTML.includes(expected)) {
          return (yield* page.send("DOM.getOuterHTML", { nodeId: root.nodeId })).outerHTML
        }
      }
      return undefined
    })
    while (true) {
      // A document change invalidates node IDs. Poll again with a fresh root;
      // only the measured missing-node error is transient here.
      const html = yield* read.pipe(Effect.catchIf(
        (error) =>
          error._tag === "CdpProtocolError"
          && error.code === -32000 && error.message === "Could not find node with given id",
        () => Effect.succeed(undefined)
      ))
      if (html !== undefined) return html
      yield* Effect.sleep("20 millis")
    }
  },
  Effect.timeout("10 seconds")
)

layer(NodeServices.layer, { excludeTestServices: true })("Native identity", (it) => {
  for (const regularProfile of [false, true]) {
    it.effect(`native WebGL identity is unmarked in ${regularProfile ? "the regular profile" : "a Session"}`, () =>
      Effect.gen(function*() {
        const site = yield* fixture()
        const connection = yield* launch()
        const page = regularProfile ?
          yield* openRegularPage(connection, `${site.httpUrl}/graphics`)
          : yield* Page.open(yield* BrowserContext.make(connection))
        if (!regularProfile) {
          yield* Page.navigate(page, `${site.httpUrl}/graphics`, { maxWait: "10 seconds", until: "load" })
        }
        const report = yield* graphics(page)
        yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
        assert.strictEqual(report.state, "complete", report.message)
        assert.deepEqual(report.readings.map((reading) => reading.mode), ["webgl", "webgl2"])
        for (const reading of report.readings) {
          assert.deepEqual(reading.pixel, [255, 0, 255, 255])
          assert.strictEqual(reading.error, 0)
          assert.isFalse(reading.shaderCompiled)
          assert.isNotEmpty(reading.shaderError)
          assertUnmarked(reading.shaderError, `${reading.mode}: native shader diagnostic`)
          for (
            const key of [
              "vendor",
              "renderer",
              "version",
              "shadingVersion",
              "unmaskedVendor",
              "unmaskedRenderer"
            ] as const
          ) {
            assert.isNotEmpty(reading[key], key)
            assertUnmarked(reading[key], `${reading.mode}.${key}`)
          }
          assert.isNotEmpty(reading.extensions)
          for (const extension of reading.extensions) assertUnmarked(extension, `${reading.mode}: extension`)
        }
        yield* Effect.logInfo(JSON.stringify(report))
      }))
    for (const certificateError of [false, true]) {
      it.effect(`native ${certificateError ? "certificate" : "HTTP"} error is unmarked in ${regularProfile ? "the regular profile" : "a Session"}`, () =>
        Effect.gen(function*() {
          const site = yield* fixture()
          const connection = yield* launch()
          const page = regularProfile ?
            yield* openRegularPage(connection, `${site.httpUrl}/blank`)
            : yield* Page.open(yield* BrowserContext.make(connection))
          const url = certificateError ? `${site.httpsUrl}/certificate-error` : `${site.httpUrl}/empty-error`
          const navigation = yield* Page.navigate(page, url, { maxWait: "10 seconds", until: "load" }).pipe(
            Effect.catchTag("NavigationError", (error) => Effect.succeed(error))
          )
          if (certificateError) {
            assert.instanceOf(navigation, Page.NavigationError)
            assert.strictEqual(navigation.reason, "net::ERR_CERT_AUTHORITY_INVALID")
          } else {
            assert.notInstanceOf(navigation, Page.NavigationError)
            assert.isTrue(navigation.errorPage)
            assert.strictEqual(navigation.response?.status, 503)
          }
          const html = yield* documentContaining(
            page,
            certificateError ? "ERR_CERT_AUTHORITY_INVALID" : "503",
            ".error-code"
          )
          const { frameTree } = yield* page.send("Page.getFrameTree", {})
          assert.strictEqual(frameTree.frame.unreachableUrl, url)
          if (!certificateError) assert.include(site.httpRequests, "/empty-error")
          yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
          assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
          assertUnmarked(withoutTemplateMarkers(html), "native error document")
          if (certificateError) {
            assert.lengthOf(site.httpsRequests, 0, "certificate error never loaded the fixture body")
          }
          yield* Effect.logInfo(JSON.stringify({ regularProfile, certificateError, documentLength: html.length }))
        }))
    }
  }
  it.effect("trusting the fixture public key loads the endpoint denied by the certificate controls", () =>
    Effect.gen(function*() {
      const site = yield* fixture()
      const connection = yield* launch([`--ignore-certificate-errors-spki-list=${publicKeyHash}`])
      const page = yield* openRegularPage(connection, `${site.httpsUrl}/control`)
      assert.strictEqual(page.navigation.response?.status, 200)
      assert.isFalse(page.navigation.errorPage)
      const html = yield* documentContaining(page, "Xrio fixture control", "body")
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0)
      assert.include(site.httpsRequests, "/control")
      assert.throws(() => assertUnmarked(withoutTemplateMarkers(html), "fixture page control"))
    }))
  it.effect("revision and template controls distinguish native identifiers from project markers", () =>
    Effect.sync(() => {
      for (const revision of ["abc1234", "0123456789abcdef0123456789abcdef01234567", "@{#123456}"]) {
        assert.throws(() => assertUnmarked(`revision/${revision}`, "revision control"))
      }
      assertUnmarked("ANGLE Vulkan 1.3.0; device 0x0000C0DE", "native device identifier control")
      assertUnmarked(withoutTemplateMarkers("<!--?lit$123456789$-->"), "template marker control")
      for (
        const htmlControl of [
          "<!--?lit$123456789$--><body>revision/abc1234</body>",
          "<!--?lit$abc1234$-->",
          "<body>123456789</body>",
          "<!--?lit$123456789$--><body>Xrio</body>"
        ]
      ) assert.throws(() => assertUnmarked(withoutTemplateMarkers(htmlControl), "document revision control"))
    }))
})
