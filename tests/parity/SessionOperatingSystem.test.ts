// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-ai/driver"
import { startOf } from "@xrio-ai/driver/test/Processes"
import { Duration, Effect, Schema } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { expectedPlatform, operatingSystemRefusal } from "../persona/Expected.ts"
import { implemented } from "../persona/implemented.ts"
import { linuxHardwareSessionsFor, linuxSessionsFor, windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { killNetworkService } from "./NetworkService.ts"
import { listen } from "./Server.ts"
import { buildPersonaSkip, personasHere, withoutPersonas } from "./Skips.ts"

class FixtureFailure extends Schema.TaggedError<FixtureFailure>()("FixtureFailure", { cause: Schema.Unknown }) {}

const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const publicKeyHash = createHash("sha256")
  .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" })).digest("base64")

const Brand = Schema.Struct({ brand: Schema.String, version: Schema.String })
const Metadata = Schema.Struct({
  brands: Schema.Array(Brand),
  fullVersionList: Schema.Array(Brand),
  mobile: Schema.Boolean,
  platform: Schema.String,
  platformVersion: Schema.String,
  architecture: Schema.String,
  bitness: Schema.String,
  wow64: Schema.Boolean,
  model: Schema.String,
  formFactors: Schema.Array(Schema.String),
  uaFullVersion: Schema.String
})
const Reading = Schema.Struct({
  platform: Schema.String,
  userAgent: Schema.String,
  appVersion: Schema.String,
  metadata: Metadata,
  nativeGetters: Schema.Boolean
})
const scopes = ["page", "frame", "dedicatedWorker", "sharedWorker", "serviceWorker", "popup"] as const
const Report = Schema.Struct({
  page: Reading,
  frame: Reading,
  dedicatedWorker: Reading,
  sharedWorker: Reading,
  serviceWorker: Reading,
  popup: Reading
})
const hintNames = [
  "Sec-CH-UA",
  "Sec-CH-UA-Mobile",
  "Sec-CH-UA-Platform",
  "Sec-CH-UA-Platform-Version",
  "Sec-CH-UA-Arch",
  "Sec-CH-UA-Bitness",
  "Sec-CH-UA-WoW64",
  "Sec-CH-UA-Model",
  "Sec-CH-UA-Form-Factors",
  "Sec-CH-UA-Full-Version",
  "Sec-CH-UA-Full-Version-List"
]
const probe = `async function readIdentity() {
  const metadata = await navigator.userAgentData.getHighEntropyValues([
    "platformVersion", "architecture", "bitness", "wow64", "model", "formFactors", "uaFullVersion", "fullVersionList"
  ]);
  function getter(name) {
    for (let object = navigator; object; object = Object.getPrototypeOf(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, name);
      if (descriptor) return typeof descriptor.get === "function" && descriptor.configurable && descriptor.enumerable;
    }
    return false;
  }
  return { platform: navigator.platform, userAgent: navigator.userAgent, appVersion: navigator.appVersion,
    metadata, nativeGetters: ["platform", "userAgent", "appVersion", "userAgentData"].every(getter) };
}`

const serve = Effect.fn("SessionOperatingSystem.serve")(function*() {
  const server = createServer()
  const headers = new Map<string, IncomingHttpHeaders>()
  const port = yield* listen(server)
  server.on("request", (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `127.0.0.1:${port}`}`)
    headers.set(`${url.host}${url.pathname}`, request.headers)
    const prefix = url.pathname.slice(0, url.pathname.lastIndexOf("/"))
    const resource = url.pathname.slice(url.pathname.lastIndexOf("/") + 1)
    const workerReply = `${probe}const identity = readIdentity();`
    const pages: Readonly<Record<string, readonly [string, string]>> = {
      page: [
        "text/html",
        `<!doctype html><link rel="icon" href="data:,"><script>${probe}
window.readScopes = async function() {
  const frame = document.createElement("iframe");
  const frameRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === frame.contentWindow && event.origin === "http://localhost:${port}") {
      removeEventListener("message", listener); resolve(event.data);
    }
  }));
  const popup = window.open("${prefix}/popup");
  const popupRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === popup && event.origin === location.origin) {
      removeEventListener("message", listener); popup.close(); resolve(event.data);
    }
  }));
  const dedicatedWorkerRead = new Promise(resolve => {
    const worker = new Worker("${prefix}/dedicated.js");
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
  });
  const sharedWorkerRead = new Promise(resolve => {
    const worker = new SharedWorker("${prefix}/shared.js");
    worker.port.onmessage = event => { worker.port.close(); resolve(event.data); };
    worker.port.start();
  });
  const serviceWorkerRead = navigator.serviceWorker.register("${prefix}/service.js").then(async () => {
    const registration = await navigator.serviceWorker.ready;
    const channel = new MessageChannel();
    const result = new Promise(resolve => { channel.port1.onmessage = event => {
      channel.port1.close(); resolve(event.data);
    }; });
    registration.active.postMessage("read", [channel.port2]);
    return result;
  });
  frame.src = "http://localhost:${port}${prefix}/frame"; document.body.append(frame);
  const [page, frameResult, dedicatedWorker, sharedWorker, serviceWorker, popupResult] = await Promise.all([
    readIdentity(), frameRead, dedicatedWorkerRead, sharedWorkerRead, serviceWorkerRead, popupRead
  ]);
  await fetch("${prefix}/hints");
  return { page, frame: frameResult, dedicatedWorker, sharedWorker, serviceWorker, popup: popupResult };
};</script><body>`
      ],
      frame: [
        "text/html",
        `<!doctype html><script>${probe}readIdentity().then(value=>parent.postMessage(value,"*"));</script>`
      ],
      popup: [
        "text/html",
        `<!doctype html><script>${probe}readIdentity().then(value=>opener.postMessage(value,location.origin));</script>`
      ],
      hints: ["application/json", "{}"],
      "dedicated-hints": ["application/json", "{}"],
      "shared-hints": ["application/json", "{}"],
      "service-hints": ["application/json", "{}"],
      next: ["text/html", `<!doctype html><script>${probe}</script><body>`],
      "dedicated.js": [
        "text/javascript",
        `${workerReply}identity.then(async value=>{await fetch("${prefix}/dedicated-hints");postMessage(value);});`
      ],
      "shared.js": [
        "text/javascript",
        `${workerReply}onconnect=event=>identity.then(async value=>{await fetch("${prefix}/shared-hints");event.ports[0].postMessage(value);});`
      ],
      "service.js": [
        "text/javascript",
        `${probe}onmessage=event=>readIdentity().then(async value=>{await fetch("${prefix}/service-hints");event.ports[0].postMessage(value);});`
      ]
    }
    const page = pages[resource]
    if (resource === "redirect") {
      response.writeHead(302, { location: `http://localhost:${port}${prefix}/next` }).end()
      return
    }
    if (page === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": page[0], "cache-control": "no-store", "accept-ch": hintNames.join(", ") })
      .end(page[1])
  })
  return { url: `http://127.0.0.1:${port}`, headers, port }
})

const servePrefetch = Effect.fn("SessionOperatingSystem.servePrefetch")(function*() {
  const requests = new Map<string, IncomingHttpHeaders>()
  const server = createHttpsServer({ key: certificate, cert: certificate })
  const port = yield* listen(server)
  server.on("request", (request, response) => {
    const url = new URL(request.url ?? "/", `https://${request.headers.host}`)
    requests.set(`${url.host}${url.pathname}`, request.headers)
    if (url.pathname.endsWith("/page")) {
      const prefix = url.pathname.slice(0, -"page".length)
      response.writeHead(200, { "content-type": "text/html", "accept-ch": hintNames.join(", ") }).end(
        `<!doctype html><link rel="icon" href="data:,"><script type="speculationrules">${
          JSON.stringify({
            prefetch: [{
              source: "list",
              eagerness: "immediate",
              urls: [
                `https://source.test:${port}${prefix}same`,
                `https://destination.test:${port}${prefix}cross`
              ]
            }]
          })
        }</script><body>`
      )
    } else {
      response.writeHead(200, {
        "content-type": "text/html",
        "cache-control": "max-age=600",
        "supports-loading-mode": "credentialed-prefetch"
      })
        .end("<!doctype html><title>Prefetch result</title>")
    }
  })
  return { requests, port }
})

const readScopes = Effect.fn("SessionOperatingSystem.readScopes")(function*(page: Page.Page) {
  const result = yield* page.send("Runtime.evaluate", {
    expression: "window.readScopes()",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  }, { timeout: Duration.seconds(20) })
  assert.isUndefined(result.exceptionDetails, result.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(Report)(result.result.value)
})
const readIdentity = Effect.fn("SessionOperatingSystem.readIdentity")(function*(page: Page.Page) {
  const result = yield* page.send("Runtime.evaluate", {
    expression: "readIdentity()",
    awaitPromise: true,
    returnByValue: true
  })
  assert.isUndefined(result.exceptionDetails, result.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(Reading)(result.result.value)
})

const chromiumVersion = readFileSync(new URL("../../browser/chromium_version.txt", import.meta.url), "utf8").trim()
const major = chromiumVersion.split(".")[0] ?? chromiumVersion

// Google Chrome's three brands for 159, from Chromium's
// GenerateBrandVersionList, which seeds them by the major version: the GREASE
// brand takes characters 159 % 11 and 160 % 11 of its list and version
// 159 % 3, and the order is permutation 159 % 6, {1, 2, 0}. Another major
// version needs them derived again from its own source. Chrome for Testing uses
// the two-brand Chromium build, so it is not the branding reference.
const chromeBrands = (version: string) => [
  { brand: "Google Chrome", version },
  { brand: "Not/A)Brand", version: version.includes(".") ? "8.0.0.0" : "8" },
  { brand: "Chromium", version }
]
/** Another version of `version`'s build: the patch before, or the patch after where the patch is 0. */
const otherPatch = (version: string) => {
  const numbers = version.split(".").map(Number)
  const patch = numbers[3]!
  return [...numbers.slice(0, 3), patch > 0 ? patch - 1 : patch + 1].join(".")
}

/** Brands as the `Sec-CH-UA` headers send them. */
const brandHeader = (brands: ReadonlyArray<{ readonly brand: string; readonly version: string }>) =>
  brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(", ")

layer(NodeServices.layer, { excludeTestServices: true })("Session operating system", (it) => {
  for (
    const { name, switches, requestSettings } of [
      { name: "a custom launch User-Agent", switches: ["--user-agent=FixtureAgent/1.0"], requestSettings: undefined },
      {
        name: "disabled User-Agent reduction",
        switches: [],
        requestSettings: {
          ...Browser.requestSettings,
          disabledFeatures: [...Browser.requestSettings.disabledFeatures, "ReduceUserAgentMinorVersion"]
        }
      }
    ]
  ) {
    it.effect(`refuses ${name} before allocating a context and keeps regular identity`, (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch(switches, undefined, {}, requestSettings)
        const { product } = yield* connection.send("Browser.getVersion", {})
        const version = product.slice(product.indexOf("/") + 1)
        assert.strictEqual(version, chromiumVersion)
        const site = yield* serve()
        const regular = yield* openRegularPage(connection, `${site.url}/regular/next`)
        const result = yield* regular.send("Runtime.evaluate", {
          expression: "navigator.userAgent",
          returnByValue: true
        })
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", { persona: windowsSession(version).persona })
          .pipe(Effect.flip)
        assert.include(error.message, "operatingSystem")
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
        const after = yield* regular.send("Runtime.evaluate", {
          expression: "navigator.userAgent",
          returnByValue: true
        })
        assert.deepStrictEqual(after.result.value, result.result.value)
      }).pipe(Effect.scoped))
  }

  it.effect("already-created network contexts supply assigned defaults on the first request and after service restart", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      assert.strictEqual(version, chromiumVersion)
      const site = yield* serve()
      const { persona } = windowsSession(version)
      const pages: Array<Page.Page> = []
      for (let index = 0; index < 4; index++) {
        const context = yield* BrowserContext.make(connection, { session: { persona } })
        const page = yield* Page.open(context)
        pages.push(page)
        const { frameTree } = yield* page.send("Page.getFrameTree", {})
        const { resource } = yield* page.send("Network.loadNetworkResource", {
          frameId: frameTree.frame.id,
          url: `${site.url}/native-${index}/hints`,
          options: { disableCache: true, includeCredentials: false }
        })
        assert.isTrue(resource.success, JSON.stringify(resource))
        assert.strictEqual(resource.httpStatusCode, 200)
        if (resource.stream !== undefined) yield* page.send("IO.close", { handle: resource.stream })
        assert.strictEqual(
          site.headers.get(`127.0.0.1:${site.port}/native-${index}/hints`)?.["user-agent"],
          `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
        )
      }
      const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
      const processes = processInfo.filter((info) => info.type === "network.mojom.NetworkService")
      assert.strictEqual(processes.length, 1)
      const service = processes[0]
      assert.isDefined(service)
      // Its start, read before anything is awaited after the browser named it.
      const started = service === undefined ? undefined : startOf(service.id)
      // Only while it is still this browser's (`killNetworkService`), so that an ID given again once the service ended
      // is not signalled.
      const browser = processInfo.find((info) => info.type === "browser")?.id
      const signalled = yield* Effect.try({
        try: () => service !== undefined && killNetworkService({ id: service.id, browser, started }),
        catch: (cause) => new FixtureFailure({ cause })
      })
      assert.isTrue(signalled, "the network service is this browser's")
      // A request racing native service reconnection can fail in ordinary Chrome
      // too. Wait for an actual successful response, allowing only that observed
      // transient error, and still check every request the fixture receives.
      for (const [index, page] of pages.entries()) {
        const { frameTree } = yield* page.send("Page.getFrameTree", {})
        yield* Effect.gen(function*() {
          while (true) {
            const { resource } = yield* page.send("Network.loadNetworkResource", {
              frameId: frameTree.frame.id,
              url: `${site.url}/restarted-${index}/hints`,
              options: { disableCache: true, includeCredentials: false }
            })
            if (resource.stream !== undefined) yield* page.send("IO.close", { handle: resource.stream })
            const received = site.headers.get(`127.0.0.1:${site.port}/restarted-${index}/hints`)
            if (received !== undefined) {
              assert.strictEqual(
                received["user-agent"],
                `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
              )
            }
            if (resource.success) {
              assert.strictEqual(resource.httpStatusCode, 200)
              assert.isDefined(received)
              return
            }
            assert.strictEqual(resource.netError, -2, JSON.stringify(resource))
            yield* Effect.sleep("20 millis")
          }
        }).pipe(Effect.timeout(browserEventBound))
      }
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))

  it.effect("temporary native overrides retain Session defaults for omitted metadata and restore assigned identity", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      assert.strictEqual(version, chromiumVersion)
      const site = yield* serve()
      const { persona } = windowsSession(version)
      const context = yield* BrowserContext.make(connection, {
        session: {
          persona: {
            ...persona,
            operatingSystem: {
              name: "windows",
              platformVersion: "10.0.0",
              architecture: "x86",
              bitness: "32",
              wow64: false
            }
          }
        }
      })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, `${site.url}/override/next`, { maxWait: "15 seconds" })
      const original = yield* readIdentity(page)
      yield* page.send("Emulation.setUserAgentOverride", {
        userAgent: "FixtureAgent/1.0",
        platform: "FixturePlatform",
        userAgentMetadata: {
          platform: "FixtureOS",
          platformVersion: "1.2.3",
          architecture: "arm",
          model: "",
          mobile: false
        }
      })
      yield* Page.navigate(page, `${site.url}/partial/next`, { maxWait: "15 seconds" })
      const overridden = yield* readIdentity(page)
      assert.strictEqual(overridden.userAgent, "FixtureAgent/1.0")
      assert.strictEqual(overridden.platform, "FixturePlatform")
      assert.deepStrictEqual(overridden.metadata, {
        ...original.metadata,
        platform: "FixtureOS",
        platformVersion: "1.2.3",
        architecture: "arm"
      })
      const partialHeaders = site.headers.get(`127.0.0.1:${site.port}/partial/next`)
      assert.strictEqual(partialHeaders?.["user-agent"], "FixtureAgent/1.0")
      assert.strictEqual(partialHeaders?.["sec-ch-ua-platform"], "\"FixtureOS\"")
      assert.strictEqual(partialHeaders?.["sec-ch-ua-bitness"], "\"32\"")
      assert.strictEqual(
        partialHeaders?.["sec-ch-ua-full-version-list"],
        brandHeader(chromeBrands(chromiumVersion))
      )
      yield* page.send("Emulation.setUserAgentOverride", { userAgent: "FixtureAgent/2.0", platform: "OtherPlatform" })
      yield* Page.navigate(page, `${site.url}/no-metadata/next`, { maxWait: "15 seconds" })
      const withoutMetadata = site.headers.get(`127.0.0.1:${site.port}/no-metadata/next`)
      assert.strictEqual(withoutMetadata?.["user-agent"], "FixtureAgent/2.0")
      for (const hint of hintNames) assert.isUndefined(withoutMetadata?.[hint.toLowerCase()], hint)
      yield* page.send("Emulation.setUserAgentOverride", { userAgent: "" })
      yield* Page.navigate(page, `${site.url}/restored/next`, { maxWait: "15 seconds" })
      assert.deepStrictEqual(yield* readIdentity(page), original)
      assert.strictEqual(site.headers.get(`127.0.0.1:${site.port}/restored/next`)?.["user-agent"], original.userAgent)
    }).pipe(Effect.scoped))

  it.effect(
    "native same-site and isolated cross-site prefetch use assigned identity without expanding hint eligibility",
    (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch([
          `--ignore-certificate-errors-spki-list=${publicKeyHash}`,
          "--host-resolver-rules=MAP *.test 127.0.0.1"
        ])
        const { product } = yield* connection.send("Browser.getVersion", {})
        const version = product.slice(product.indexOf("/") + 1)
        assert.strictEqual(version, chromiumVersion)
        const site = yield* servePrefetch()
        for (let index = 0; index < 2; index++) {
          const { persona } = windowsSession(version)
          const operatingSystem: typeof persona.operatingSystem = index === 0 ?
            persona.operatingSystem
            : { name: "windows", platformVersion: "10.0.0", architecture: "x86", bitness: "32", wow64: false }
          const context = yield* BrowserContext.make(connection, {
            session: { persona: { ...persona, operatingSystem } }
          })
          const page = yield* Page.open(context)
          yield* page.send("Preload.enable", {})
          const navigation = yield* Page.navigate(page, `https://source.test:${site.port}/${index}/page`, {
            maxWait: "15 seconds"
          })
          assert.isTrue(navigation.loaded)
          yield* connection.send("Target.activateTarget", { targetId: page.targetId })
          yield* Effect.gen(function*() {
            while (
              !site.requests.has(`source.test:${site.port}/${index}/same`) ||
              !site.requests.has(`destination.test:${site.port}/${index}/cross`)
            ) {
              yield* Effect.sleep("20 millis")
            }
          }).pipe(Effect.timeout("15 seconds"))
          const { clientHintsPlatform: platform, userAgentPlatform: token } = expectedPlatform(operatingSystem)
          for (const [host, path] of [["source", "same"], ["destination", "cross"]]) {
            const request = site.requests.get(`${host}.test:${site.port}/${index}/${path}`)
            assert.strictEqual(request?.["sec-purpose"], "prefetch", `${host}/${path}`)
            assert.strictEqual(
              request?.["user-agent"],
              `Mozilla/5.0 (${token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
            )
            assert.strictEqual(request?.["sec-ch-ua-platform"], JSON.stringify(platform))
            assert.strictEqual(
              request?.["sec-ch-ua"],
              brandHeader(chromeBrands(major))
            )
          }
          const same = site.requests.get(`source.test:${site.port}/${index}/same`)
          assert.strictEqual(same?.["sec-ch-ua-platform-version"], JSON.stringify(operatingSystem.platformVersion))
          assert.strictEqual(same?.["sec-ch-ua-bitness"], JSON.stringify(operatingSystem.bitness))
          const cross = site.requests.get(`destination.test:${site.port}/${index}/cross`)
          for (const hint of hintNames.slice(3)) assert.isUndefined(cross?.[hint.toLowerCase()], hint)
        }
        yield* connection.send("Browser.close", {})
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      }).pipe(Effect.scoped)
  )

  it.effect("cross-site redirects and subsequent navigations retain assigned identity", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      assert.strictEqual(version, chromiumVersion)
      const site = yield* serve()
      const context = yield* BrowserContext.make(connection, { session: windowsSession(version) })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, `${site.url}/redirected/next`, { maxWait: "15 seconds" })
      const original = yield* readIdentity(page)
      yield* Page.navigate(page, `${site.url}/redirected/redirect`, { maxWait: "15 seconds" })
      assert.deepStrictEqual(yield* readIdentity(page), original)
      const redirected = site.headers.get(`localhost:${site.port}/redirected/next`)
      assert.strictEqual(redirected?.["user-agent"], original.userAgent)
      assert.strictEqual(redirected?.["sec-ch-ua-platform"], "\"Windows\"")
      yield* Page.navigate(page, `http://localhost:${site.port}/redirected/next`, { maxWait: "15 seconds" })
      const subsequent = site.headers.get(`localhost:${site.port}/redirected/next`)
      assert.strictEqual(subsequent?.["sec-ch-ua-platform-version"], "\"19.0.0\"")
      assert.strictEqual(subsequent?.["sec-ch-ua-arch"], "\"x86\"")
      assert.strictEqual(subsequent?.["sec-ch-ua-full-version"], JSON.stringify(version))
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))

  it.effect.skipIf(!implemented.has("operatingSystemAdmission"))(
    "refuses macOS Personas before allocating a context",
    (test) =>
      Effect.gen(function*() {
        const noPersona = yield* buildPersonaSkip
        test.skip(noPersona !== undefined, noPersona)
        const connection = yield* launch()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const base = windowsSession(product.slice(product.indexOf("/") + 1))
        const macos = {
          name: "macos",
          platformVersion: "26.7.0",
          architecture: "arm",
          bitness: "64",
          wow64: false
        } as const
        const fixtures = [
          { id: "os-macos", operatingSystem: macos },
          // The macOS prefetch input retains the id it used before refusal.
          { id: "acceptance-windows", operatingSystem: macos }
        ] satisfies ReadonlyArray<Pick<BrowserContext.SessionSettings["persona"], "id" | "operatingSystem">>
        for (const fixture of fixtures) {
          const before = yield* connection.send("Target.getBrowserContexts", {})
          const error = yield* connection.send("Xrio.createSessionContext", {
            persona: { ...base.persona, ...fixture }
          }).pipe(Effect.flip)
          assert.strictEqual(error.message, operatingSystemRefusal(fixture.operatingSystem.name), fixture.id)
          assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before, fixture.id)
        }
      }).pipe(Effect.scoped)
  )

  it.effect("admits every Linux Session in a browser launched as for any other", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      for (const session of linuxHardwareSessionsFor(product.slice(product.indexOf("/") + 1))) {
        const context = yield* BrowserContext.make(connection, { session })
        const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
        assert.include(browserContextIds, context.id, session.persona.id)
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a Linux Persona without its desktop, or with what Chrome on Linux started without switches does not give pages, before allocating a context", (test) =>
    Effect.gen(function*() {
      const noPersona = yield* buildPersonaSkip
      test.skip(noPersona !== undefined, noPersona)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      const [linux] = linuxSessionsFor(version)
      assert.isDefined(linux)
      const { linuxDesktop: _linuxDesktop, ...withoutDesktop } = linux.persona
      const windows = windowsSession(version).persona
      const software = "media: Chrome on Linux decodes and encodes video in software unless started with switches"
      const cases = [
        { name: "no desktop", persona: withoutDesktop, reason: "linuxDesktop: a Linux Persona must hold its desktop" },
        {
          name: "a voice of the device's",
          persona: {
            ...linux.persona,
            speech: { voices: [{ name: "Microsoft David - English (United States)", lang: "en-US" }] }
          },
          reason: "speech/voices: Chrome on Linux reaches no voice of the device's unless started with a switch"
        },
        {
          name: "hardware video decoders",
          persona: { ...linux.persona, media: { ...linux.persona.media, videoDecoders: windows.media.videoDecoders } },
          reason: software
        },
        {
          name: "hardware video encoders",
          persona: {
            ...linux.persona,
            media: {
              ...linux.persona.media,
              videoEncoders: [{ profile: "h264High", maxWidth: 4096, maxHeight: 2304, maxFramerate: 60 }]
            }
          },
          reason: software
        },
        {
          name: "a Windows audio period",
          persona: { ...linux.persona, audio: { ...linux.persona.audio, periodFrames: 480 } },
          reason: "audio/periodFrames: Chrome on Linux asks PulseAudio for 512 frames"
        }
      ] satisfies ReadonlyArray<{ name: string; persona: BrowserContext.SessionSettings["persona"]; reason: string }>
      for (const { name, persona, reason } of cases) {
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", { persona }).pipe(Effect.flip)
        assert.strictEqual(error.message, reason, name)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before, name)
      }
    }).pipe(Effect.scoped))

  it.effect.skipIf(!implemented.has("operatingSystemAdmission"))(
    "refuses a Linux desktop on a Persona of another operating system before allocating a context",
    (test) =>
      Effect.gen(function*() {
        const noPersona = yield* buildPersonaSkip
        test.skip(noPersona !== undefined, noPersona)
        const connection = yield* launch()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const base = windowsSession(product.slice(product.indexOf("/") + 1))
        const linuxDesktop = {
          displayServer: "wayland",
          fontSet: "ubuntu-26.04",
          systemUiFamily: "Ubuntu Sans",
          frame: { width: 24, height: 112 },
          selection: { background: "#f9ccbc", foreground: "#000000" },
          keyboardLayout: "us"
        } as const
        const systems = [
          base.persona.operatingSystem,
          { name: "macos", platformVersion: "26.7.0", architecture: "arm", bitness: "64", wow64: false }
        ] as const
        for (const operatingSystem of systems) {
          const before = yield* connection.send("Target.getBrowserContexts", {})
          const error = yield* connection.send("Xrio.createSessionContext", {
            persona: { ...base.persona, operatingSystem, linuxDesktop }
          }).pipe(Effect.flip)
          assert.strictEqual(
            error.message,
            "linuxDesktop: only a Linux Persona holds a Linux desktop",
            operatingSystem.name
          )
          assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before, operatingSystem.name)
        }
      }).pipe(Effect.scoped)
  )

  it.effect("each Session supplies native identity in every scope and both header producers", (test) =>
    Effect.gen(function*() {
      test.skip(!personasHere, withoutPersonas)
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.slice(product.indexOf("/") + 1)
      assert.strictEqual(version, chromiumVersion)
      const site = yield* serve()
      const regular = yield* openRegularPage(connection, `${site.url}/regular/next`)
      const before = yield* readIdentity(regular)
      const [linux] = linuxSessionsFor(version)
      assert.isDefined(linux)
      const cases: ReadonlyArray<BrowserContext.SessionSettings> = [
        windowsSession(version),
        ...([
          { name: "windows", platformVersion: "10.0.0", architecture: "x86", bitness: "32", wow64: false },
          { name: "windows", platformVersion: "15.0.0", architecture: "x86", bitness: "64", wow64: true },
          { name: "windows", platformVersion: "19.0.0", architecture: "arm", bitness: "64", wow64: false },
          { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false },
          { name: "linux", platformVersion: "", architecture: "arm", bitness: "64", wow64: false }
        ] satisfies ReadonlyArray<BrowserContext.SessionSettings["persona"]["operatingSystem"]>).map((
          operatingSystem,
          index
        ) => ({
          persona: {
            ...(operatingSystem.name === "linux" ? linux : windowsSession(version)).persona,
            id: `os-variant-${index}`,
            operatingSystem
          }
        })),
        // Chrome's stable channels release one build under another patch
        // number on one system than on another, so a Persona may name any
        // version of the running build, which its Session gives as its own.
        { ...linux, persona: { ...linux.persona, id: "os-variant-other-patch", browserVersion: otherPatch(version) } }
      ]
      yield* Effect.forEach(cases, (settings, index) =>
        Effect.gen(function*() {
          const { platform, userAgentPlatform: token, clientHintsPlatform: hint } = expectedPlatform(
            settings.persona.operatingSystem
          )
          const context = yield* BrowserContext.make(connection, { session: settings })
          const page = yield* Page.open(context)
          const prefix = `/session-${index}`
          yield* Page.navigate(page, `${site.url}${prefix}/page`, { maxWait: "15 seconds" })
          const report = yield* readScopes(page)
          const userAgent =
            `Mozilla/5.0 (${token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
          const fullVersion = settings.persona.browserVersion
          const expected = {
            ...settings.persona.operatingSystem,
            brands: chromeBrands(major),
            fullVersionList: chromeBrands(fullVersion),
            mobile: false,
            platform: hint,
            model: "",
            formFactors: ["Desktop"],
            uaFullVersion: fullVersion
          }
          const { name: _name, ...metadata } = expected
          for (const scope of scopes) {
            assert.deepStrictEqual(report[scope], {
              platform,
              userAgent,
              appVersion: userAgent.slice(8),
              metadata,
              nativeGetters: true
            }, scope)
          }
          yield* Page.navigate(page, `${site.url}${prefix}/next`, { maxWait: "15 seconds" })
          const frameHeaders = site.headers.get(`localhost:${site.port}${prefix}/frame`)
          assert.strictEqual(frameHeaders?.["user-agent"], userAgent, "cross-site frame")
          for (
            const resource of [
              "page",
              "popup",
              "dedicated.js",
              "shared.js",
              "service.js",
              "hints",
              "next",
              "dedicated-hints",
              "shared-hints",
              "service-hints"
            ]
          ) {
            const request = site.headers.get(`127.0.0.1:${site.port}${prefix}/${resource}`)
            assert.strictEqual(request?.["user-agent"], userAgent, resource)
          }
          const initial = site.headers.get(`127.0.0.1:${site.port}${prefix}/page`)
          for (const headerName of hintNames.slice(3)) {
            assert.isUndefined(initial?.[headerName.toLowerCase()], headerName)
          }
          for (const worker of ["dedicated", "shared", "service"]) {
            const workerHeaders = site.headers.get(`127.0.0.1:${site.port}${prefix}/${worker}-hints`)
            for (const headerName of hintNames) {
              assert.isUndefined(workerHeaders?.[headerName.toLowerCase()], `${worker}: ${headerName}`)
            }
          }
          for (const resource of ["hints", "next"]) {
            const request = site.headers.get(`127.0.0.1:${site.port}${prefix}/${resource}`)
            assert.strictEqual(request?.["sec-ch-ua-platform"], JSON.stringify(hint), resource)
            assert.strictEqual(request?.["sec-ch-ua-arch"], JSON.stringify(metadata.architecture), resource)
            assert.strictEqual(
              request?.["sec-ch-ua-platform-version"],
              JSON.stringify(metadata.platformVersion),
              resource
            )
            assert.strictEqual(request?.["sec-ch-ua-bitness"], JSON.stringify(metadata.bitness), resource)
            assert.strictEqual(request?.["sec-ch-ua-wow64"], metadata.wow64 ? "?1" : "?0", resource)
            assert.strictEqual(request?.["sec-ch-ua-model"], "\"\"", resource)
            assert.strictEqual(request?.["sec-ch-ua-form-factors"], "\"Desktop\"", resource)
            assert.strictEqual(request?.["sec-ch-ua-full-version"], JSON.stringify(fullVersion), resource)
            assert.strictEqual(request?.["sec-ch-ua-mobile"], "?0", resource)
            assert.strictEqual(
              request?.["sec-ch-ua"],
              brandHeader(chromeBrands(major)),
              resource
            )
            assert.strictEqual(
              request?.["sec-ch-ua-full-version-list"],
              brandHeader(chromeBrands(fullVersion)),
              resource
            )
          }
        }).pipe(Effect.scoped), { concurrency: "unbounded" })
      assert.deepStrictEqual(yield* readIdentity(regular), before)
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))
})
