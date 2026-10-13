// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio/driver"
import { Arbitrary, Effect, Fiber, FileSystem, Result, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { createServer } from "node:http"
import { dirname } from "node:path"
import { windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"

const LanguageReading = Schema.Struct({
  language: Schema.String,
  languages: Schema.Array(Schema.String),
  locale: Schema.String,
  number: Schema.String,
  explicitEnglish: Schema.String
})
const TextReading = Schema.Struct({ required: Schema.String, email: Schema.String, minimum: Schema.String })
const TextReport = Schema.Struct({ page: TextReading, frame: TextReading, popup: TextReading })
const textProbe = `function readText() {
  const required = document.createElement("input"); required.required = true;
  const email = document.createElement("input"); email.type = "email"; email.value = "x";
  const minimum = document.createElement("input"); minimum.type = "number"; minimum.min = "10"; minimum.value = "1";
  return { required: required.validationMessage, email: email.validationMessage, minimum: minimum.validationMessage };
}`
const scopes = ["page", "frame", "dedicatedWorker", "sharedWorker", "serviceWorker", "popup"] as const
const limitedLanguageSettings: Browser.RequestSettings = {
  ...Browser.requestSettings,
  // Isolate the count limit from experiments that expose only one language.
  disabledFeatures: [...Browser.requestSettings.disabledFeatures, "ReduceAcceptLanguage", "ReduceAcceptLanguageHTTP"],
  enabledFeatures: [...Browser.requestSettings.enabledFeatures, "ReduceAcceptLanguageCount:MaxAcceptLanguage/2"]
}
const reductionSettings = (feature: string): Browser.RequestSettings => ({
  ...Browser.requestSettings,
  disabledFeatures: [
    ...Browser.requestSettings.disabledFeatures,
    ...["ReduceAcceptLanguage", "ReduceAcceptLanguageHTTP"].filter((candidate) => candidate !== feature)
  ],
  enabledFeatures: [...Browser.requestSettings.enabledFeatures, feature]
})
const Report = Schema.Struct({
  page: LanguageReading,
  frame: LanguageReading,
  dedicatedWorker: LanguageReading,
  sharedWorker: LanguageReading,
  serviceWorker: LanguageReading,
  popup: LanguageReading
})
const HeaderReport = Schema.Struct({
  page: Schema.String,
  frame: Schema.String,
  dedicatedWorker: Schema.String,
  sharedWorker: Schema.String,
  serviceWorker: Schema.String,
  popup: Schema.String,
  explicit: Schema.String
})
const headerProbe = `async function readHeader(scope) {
  const label = new URL(location.href).searchParams.get("label");
  return (await fetch("/headers?scope=" + scope + "&label=" + label)).text();
}`
const probe = `function readLanguages() {
  return {
    language: navigator.language,
    languages: navigator.languages,
    locale: new Intl.NumberFormat().resolvedOptions().locale,
    number: new Intl.NumberFormat().format(1234.5),
    explicitEnglish: new Intl.NumberFormat("en-US").format(1234.5)
  };
}`

const serve = Effect.fn("SessionLanguages.serve")(function*() {
  const requests = new Map<string, string>()
  const server = createServer()
  const port = yield* listen(server)
  const frameUrl = `http://localhost:${port}/frame`
  const pages: Readonly<Record<string, readonly [string, string]>> = {
    "/": [
      "text/html",
      `<!doctype html><script>${probe}${textProbe}${headerProbe}
window.readScopes = async function() {
  const frame = document.createElement("iframe");
  const frameRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === frame.contentWindow && event.origin === "http://localhost:${port}") {
      removeEventListener("message", listener); resolve(event.data);
    }
  }));
  const popup = window.open("/popup");
  const popupRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === popup && event.origin === location.origin) {
      removeEventListener("message", listener); popup.close(); resolve(event.data);
    }
  }));
  const dedicatedRead = new Promise(resolve => {
    const worker = new Worker("/dedicated.js");
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
  });
  const sharedRead = new Promise(resolve => {
    const worker = new SharedWorker("/shared.js");
    worker.port.onmessage = event => { worker.port.close(); resolve(event.data); };
    worker.port.start();
  });
  const serviceRead = navigator.serviceWorker.register("/service.js").then(async () => {
    const registration = await navigator.serviceWorker.ready;
    const channel = new MessageChannel();
    const result = new Promise(resolve => { channel.port1.onmessage = event => {
      channel.port1.close(); resolve(event.data);
    }; });
    registration.active.postMessage("read", [channel.port2]);
    return result;
  });
  frame.src = "${frameUrl}"; document.body.append(frame);
  const [frameResult, dedicatedWorker, sharedWorker, serviceWorker, popupResult] = await Promise.all([
    frameRead, dedicatedRead, sharedRead, serviceRead, popupRead
  ]);
  return { page: readLanguages(), frame: frameResult, dedicatedWorker, sharedWorker, serviceWorker, popup: popupResult };
};
window.readTextScopes = async function() {
  const frame = document.createElement("iframe");
  const frameRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === frame.contentWindow && event.origin === "http://localhost:${port}") {
      removeEventListener("message", listener); resolve(event.data);
    }
  }));
  const popup = window.open("/text-popup");
  const popupRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === popup && event.origin === location.origin) {
      removeEventListener("message", listener); popup.close(); resolve(event.data);
    }
  }));
  frame.src = "http://localhost:${port}/text-frame"; document.body.append(frame);
  const [frameResult, popupResult] = await Promise.all([frameRead, popupRead]);
  return { page: readText(), frame: frameResult, popup: popupResult };
};
window.readHeaderScopes = async function() {
  const label = new URL(location.href).searchParams.get("label");
  const frame = document.createElement("iframe");
  const frameRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === frame.contentWindow && event.origin === "http://localhost:${port}") {
      removeEventListener("message", listener); resolve(event.data);
    }
  }));
  const popup = window.open("/header-popup?label=" + label);
  const popupRead = new Promise(resolve => addEventListener("message", function listener(event) {
    if (event.source === popup && event.origin === location.origin) {
      removeEventListener("message", listener); popup.close(); resolve(event.data);
    }
  }));
  const dedicatedRead = new Promise(resolve => {
    const worker = new Worker("/header-dedicated.js?label=" + label);
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
  });
  const sharedRead = new Promise(resolve => {
    const worker = new SharedWorker("/header-shared.js?label=" + label);
    worker.port.onmessage = event => { worker.port.close(); resolve(event.data); }; worker.port.start();
  });
  const serviceRead = navigator.serviceWorker.register("/header-service.js?label=" + label).then(async () => {
    const registration = await navigator.serviceWorker.ready;
    const channel = new MessageChannel();
    const result = new Promise(resolve => { channel.port1.onmessage = event => {
      channel.port1.close(); resolve(event.data);
    }; });
    registration.active.postMessage("read", [channel.port2]); return result;
  });
  frame.src = "http://localhost:${port}/header-frame?label=" + label; document.body.append(frame);
  const [page, frameResult, dedicatedWorker, sharedWorker, serviceWorker, popupResult, explicit] = await Promise.all([
    readHeader("page"), frameRead, dedicatedRead, sharedRead, serviceRead, popupRead,
    fetch("/headers?scope=explicit&label=" + label, { headers: { "Accept-Language": "fr-CA,fr;q=0.4" } }).then(r => r.text())
  ]);
  return { page, frame: frameResult, dedicatedWorker, sharedWorker, serviceWorker, popup: popupResult, explicit };
};</script><body>`
    ],
    "/header-frame": [
      "text/html",
      `<!doctype html><script>${headerProbe}readHeader("frame").then(value => parent.postMessage(value, "*"));</script>`
    ],
    "/header-popup": [
      "text/html",
      `<!doctype html><script>${headerProbe}readHeader("popup").then(value => opener.postMessage(value, location.origin));</script>`
    ],
    "/header-dedicated.js": ["text/javascript", `${headerProbe}readHeader("dedicatedWorker").then(postMessage);`],
    "/header-shared.js": [
      "text/javascript",
      `${headerProbe}onconnect = event => readHeader("sharedWorker").then(value => event.ports[0].postMessage(value));`
    ],
    "/header-service.js": [
      "text/javascript",
      `${headerProbe}onmessage = event => event.waitUntil(readHeader("serviceWorker").then(value => event.ports[0].postMessage(value)));`
    ],
    "/next": ["text/html", "<!doctype html><title>Next navigation</title>"],
    "/text-frame": ["text/html", `<!doctype html><script>${textProbe}parent.postMessage(readText(), "*");</script>`],
    "/text-popup": [
      "text/html",
      `<!doctype html><script>${textProbe}opener.postMessage(readText(), location.origin);</script>`
    ],
    "/frame": ["text/html", `<!doctype html><script>${probe}parent.postMessage(readLanguages(), "*");</script>`],
    "/popup": [
      "text/html",
      `<!doctype html><script>${probe}opener.postMessage(readLanguages(), location.origin);</script>`
    ],
    "/dedicated.js": ["text/javascript", `${probe}postMessage(readLanguages());`],
    "/shared.js": ["text/javascript", `${probe}onconnect = event => event.ports[0].postMessage(readLanguages());`],
    "/service.js": ["text/javascript", `${probe}onmessage = event => event.ports[0].postMessage(readLanguages());`]
  }
  server.on("request", (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    const header = request.headers["accept-language"] ?? ""
    requests.set(`${request.headers.host}${request.url}`, header)
    if (path === "/headers") {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end(header)
      return
    }
    const page = pages[path]
    if (page === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": page[0], "cache-control": "no-store" }).end(page[1])
  })
  return { url: `http://127.0.0.1:${port}/`, frameUrl, requests }
})

const read = Effect.fn("SessionLanguages.read")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.readScopes()",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  }, { timeout: "15 seconds" })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
})

const readPage = Effect.fn("SessionLanguages.readPage")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", { expression: "readLanguages()", returnByValue: true })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(LanguageReading)(evaluation.result.value)
})

const readContext = Effect.fn("SessionLanguages.readContext")(function*(
  context: BrowserContext.BrowserContext,
  site: { readonly url: string; readonly frameUrl: string }
) {
  const page = yield* Page.open(context)
  yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
  const report = yield* read(page)
  const { targetInfos } = yield* context.connection.send("Target.getTargets", {})
  assert.lengthOf(
    targetInfos.filter((target) =>
      target.browserContextId === context.id && target.type === "iframe" && target.url === site.frameUrl
    ),
    1,
    "the cross-site frame has its own target"
  )
  return { page, report }
})

const readText = Effect.fn("SessionLanguages.readText")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.readTextScopes()",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  }, { timeout: "15 seconds" })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(TextReport)(evaluation.result.value)
})

const nativeText = Effect.fn("SessionLanguages.nativeText")(function*(locale: string, required: string) {
  const connection = yield* launch([], undefined, { LANG: locale, LC_ALL: locale, LANGUAGE: locale })
  const site = yield* serve()
  const ordinary = yield* BrowserContext.make(connection)
  const page = yield* Page.open(ordinary)
  yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
  const report = yield* readText(page)
  for (const scope of ["page", "frame", "popup"] as const) {
    assert.strictEqual(report[scope].required, required, scope)
    assert.isNotEmpty(report[scope].email, scope)
    assert.isNotEmpty(report[scope].minimum, scope)
    assert.deepStrictEqual(report[scope], report.page, scope)
  }
  yield* connection.send("Browser.close", {})
  assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean native browser exit")
  return report
}, Effect.scoped)

class LanguageFixtureError extends Schema.TaggedError<LanguageFixtureError>()("LanguageFixtureError", {
  message: Schema.String
}) {}

const resourceFixture = Effect.fn("SessionLanguages.resourceFixture")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  if (executablePath === undefined) {
    return yield* new LanguageFixtureError({ message: "Name the installed browser in XRIO_BROWSER_PATH" })
  }
  const source = dirname(executablePath)
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "language-resources-" })
  // Copy the executable so native resource paths select this directory.
  // Other resources stay read-only through links to the installed build.
  yield* fileSystem.copyFile(executablePath, `${directory}/chrome`)
  for (const name of yield* fileSystem.readDirectory(source)) {
    if (name !== "chrome" && name !== "locales") {
      yield* fileSystem.symlink(`${source}/${name}`, `${directory}/${name}`)
    }
  }
  yield* fileSystem.makeDirectory(`${directory}/locales`)
  for (const name of yield* fileSystem.readDirectory(`${source}/locales`)) {
    yield* fileSystem.symlink(`${source}/locales/${name}`, `${directory}/locales/${name}`)
  }
  return { directory, source }
})

layer(NodeServices.layer, { excludeTestServices: true })("Session languages", (it) => {
  it.effect("each Session's native language and Intl locale reach every renderer scope", () =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" })
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const site = yield* serve()
      const german = yield* BrowserContext.make(connection, {
        session: { persona, languages: ["de-DE", "de", "en-US", "en"] }
      })
      const english = yield* BrowserContext.make(connection, { session: { persona, languages: ["en-US", "en"] } })
      const unassigned = yield* BrowserContext.make(connection, { session: { persona } })
      const ordinary = yield* BrowserContext.make(connection)
      const [germanResult, englishResult, unassignedResult, ordinaryResult] = yield* Effect.all([
        readContext(german, site),
        readContext(english, site),
        readContext(unassigned, site),
        readContext(ordinary, site)
      ], { concurrency: "unbounded" })
      const regular = yield* openRegularPage(connection, site.url)
      const regularReport = yield* read(regular)
      for (const scope of scopes) {
        assert.deepStrictEqual(regularReport[scope], ordinaryResult.report[scope], scope)
        assert.deepStrictEqual(unassignedResult.report[scope], ordinaryResult.report[scope], scope)
        assert.deepStrictEqual(englishResult.report[scope], {
          language: "en-US",
          languages: ["en-US", "en"],
          locale: "en-US",
          number: "1,234.5",
          explicitEnglish: "1,234.5"
        }, scope)
        assert.deepStrictEqual(germanResult.report[scope], {
          language: "de-DE",
          languages: ["de-DE", "de", "en-US", "en"],
          locale: "de-DE",
          number: "1.234,5",
          explicitEnglish: "1,234.5"
        }, scope)
      }
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("navigator preserves language preferences while native headers expand and deduplicate them", () =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" })
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const site = yield* serve()
      const cases = [
        { languages: ["de-DE", "en", "de-DE"], header: "de-DE,de;q=0.9,en;q=0.8" },
        // Native expansion keeps case, so exact-string deduplication retains both DE and de.
        { languages: ["DE-de", "de", "en"], header: "DE-de,DE;q=0.9,de;q=0.8,en;q=0.7" },
        { languages: ["en-US", "fr", "en"], header: "en-US,en;q=0.9,fr;q=0.8" }
      ] as const
      const first = new URL(site.url)
      for (const entry of cases) {
        const context = yield* BrowserContext.make(connection, { session: { persona, languages: entry.languages } })
        const { report } = yield* readContext(context, site)
        const label = JSON.stringify(entry.languages)
        for (const scope of scopes) {
          assert.strictEqual(report[scope].language, entry.languages[0], `${label}: ${scope}`)
          assert.deepStrictEqual(report[scope].languages, [...entry.languages], `${label}: ${scope}`)
        }
        assert.strictEqual(
          site.requests.get(`${first.host}${first.pathname}`),
          entry.header,
          `${label}: first navigation`
        )
      }
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("native language packs localize ordinary contexts", () =>
    Effect.gen(function*() {
      yield* nativeText("en_US.UTF-8", "Please fill out this field.")
      yield* nativeText("de_DE.UTF-8", "Fülle dieses Feld aus.")
    }).pipe(Effect.scoped))

  it.effect("each Session's native validation text matches its language pack", () =>
    Effect.gen(function*() {
      const nativeGerman = yield* nativeText("de_DE.UTF-8", "Fülle dieses Feld aus.")
      const nativeEnglish = yield* nativeText("en_US.UTF-8", "Please fill out this field.")
      const connection = yield* launch([], undefined, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" })
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const site = yield* serve()
      const german = yield* BrowserContext.make(connection, { session: { persona, languages: ["de-DE", "de", "en"] } })
      const english = yield* BrowserContext.make(connection, { session: { persona, languages: ["en-US", "en"] } })
      const unassigned = yield* BrowserContext.make(connection, { session: { persona } })
      const readContextText = Effect.fn("SessionLanguages.readContextText")(
        function*(context: BrowserContext.BrowserContext) {
          const page = yield* Page.open(context)
          yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
          return { page, report: yield* readText(page) }
        }
      )
      const [de, en, plain] = yield* Effect.all([
        readContextText(german),
        readContextText(english),
        readContextText(unassigned)
      ], { concurrency: "unbounded" })
      assert.deepStrictEqual(de.report, nativeGerman)
      assert.deepStrictEqual(en.report, nativeEnglish)
      assert.deepStrictEqual(plain.report, nativeEnglish)
      assert.deepStrictEqual((yield* readContextText(german)).report, nativeGerman, "a second German page")
      const regular = yield* openRegularPage(connection, site.url)
      assert.deepStrictEqual(yield* readText(regular), nativeEnglish, "the browser keeps its language")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("Spanish regions and Unicode extensions retain their exact native default locale", () =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" })
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const site = yield* serve()
      const cases = [
        { languages: ["es-419", "es", "en"], locale: "es-419", number: "1,234.5" },
        { languages: ["es", "en"], locale: "es", number: "1234,5" },
        { languages: ["de-DE-u-nu-arab", "de", "en"], locale: "de-DE-u-nu-arab", number: "١٬٢٣٤٫٥" }
      ] as const
      for (const entry of cases) {
        const context = yield* BrowserContext.make(connection, { session: { persona, languages: entry.languages } })
        const { report } = yield* readContext(context, site)
        for (const scope of scopes) {
          assert.deepStrictEqual(report[scope], {
            language: entry.languages[0],
            languages: [...entry.languages],
            locale: entry.locale,
            number: entry.number,
            explicitEnglish: "1,234.5"
          }, `${entry.locale}: ${scope}`)
        }
      }
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("clearing and detaching temporary overrides restore the Session locale", () =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" })
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const site = yield* serve()
      const context = yield* BrowserContext.make(connection, {
        session: { persona, languages: ["es-419", "es", "en"] }
      })
      const peer = yield* BrowserContext.make(connection, { session: { persona, languages: ["de-DE", "de", "en"] } })
      const { page, report: before } = yield* readContext(context, site)
      assert.strictEqual(before.page.locale, "es-419")
      const { page: peerPage, report: peerBefore } = yield* readContext(peer, site)
      const regular = yield* openRegularPage(connection, site.url)
      const regularBefore = yield* readPage(regular)
      const temporary = { ...before.page, locale: "de-DE", number: "1.234,5" }

      yield* page.send("Emulation.setLocaleOverride", { locale: "de-DE" })
      assert.deepStrictEqual(yield* readPage(page), temporary)
      yield* page.send("Emulation.setLocaleOverride", { locale: "" })
      assert.deepStrictEqual(yield* read(page), before, "clearing restores every scope")

      const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })
      yield* connection.attached(sessionId).send("Emulation.setLocaleOverride", { locale: "de-DE" })
      assert.deepStrictEqual(yield* readPage(page), temporary)
      yield* connection.send("Target.detachFromTarget", { sessionId })
      assert.deepStrictEqual(yield* read(page), before, "detaching restores every scope")
      assert.deepStrictEqual(yield* read(peerPage), peerBefore, "the peer keeps its language")
      assert.deepStrictEqual(yield* readPage(regular), regularBefore, "the browser keeps its language")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("refuses empty lists and malformed language tags before allocating a context", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const peer = yield* BrowserContext.make(connection, { session: { persona, languages: ["de-DE", "de", "en"] } })
      for (
        const languages of [
          [],
          [""],
          ["de-DE", ""],
          ["de-DE", "en_US"],
          ["de-DE", " en"],
          ["de-DE", "en-US,en"],
          ["de-DE", "en\r\nX-Test: injected"],
          ["de-DE", "en-US-u"],
          ["de-DE", "x-private"],
          ["zz-ZZ", "en"]
        ]
      ) {
        const error = yield* connection.send("Xrio.createSessionContext", { persona, languages }).pipe(Effect.flip)
        assert.include(error.message, "languages", JSON.stringify(languages))
        const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
        assert.deepStrictEqual([...browserContextIds], [peer.id], JSON.stringify(languages))
      }
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("generated unsupported and malformed tags are refused without allocating contexts", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const peer = yield* BrowserContext.make(connection, { session: { persona } })
      const tags = Arbitrary.schema(Schema.Struct({
        prefix: Schema.Literals(["x-", "en_", "de-DE,", "fr "]),
        suffix: Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/))
      }))
      const result = yield* Arbitrary.checkEffect(tags, ({ prefix, suffix }) =>
        Effect.gen(function*() {
          const tag = `${prefix}${suffix}`
          const outcome = yield* connection.send("Xrio.createSessionContext", {
            persona,
            languages: ["de-DE", tag]
          }).pipe(Effect.result)
          assert.isTrue(Result.isFailure(outcome), tag)
          if (Result.isFailure(outcome)) assert.include(outcome.failure.message, "languages", tag)
          const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
          assert.deepStrictEqual([...browserContextIds], [peer.id], tag)
          return true
        }), { runs: 100 })
      assert.isUndefined(Arbitrary.formatCheckFailure(result))
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("ordinary contexts retain the configured native language count", () =>
    Effect.gen(function*() {
      const connection = yield* launch(["--accept-lang=de-DE,de,en"], undefined, {}, limitedLanguageSettings)
      const site = yield* serve()
      const regular = yield* openRegularPage(connection, site.url)
      assert.deepStrictEqual((yield* readPage(regular)).languages, ["de-DE", "de"])
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean native browser exit")
    }).pipe(Effect.scoped))
  it.effect("refuses languages that the configured native count would truncate", () =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, {}, limitedLanguageSettings)
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const peer = yield* BrowserContext.make(connection, { session: { persona, languages: ["de-DE", "de"] } })
      const error = yield* connection.send("Xrio.createSessionContext", {
        persona,
        languages: ["de-DE", "de", "en"]
      }).pipe(Effect.flip)
      assert.include(error.message, "languages")
      const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
      assert.deepStrictEqual([...browserContextIds], [peer.id])
      const site = yield* serve()
      assert.deepStrictEqual((yield* readContext(peer, site)).report.page.languages, ["de-DE", "de"])
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("ordinary language reduction retains native page and header behavior", () =>
    Effect.gen(function*() {
      for (const feature of ["ReduceAcceptLanguage", "ReduceAcceptLanguageHTTP"]) {
        const connection = yield* launch(["--accept-lang=de-DE,de,en"], undefined, {}, reductionSettings(feature))
        const site = yield* serve()
        const regular = yield* openRegularPage(connection, site.url)
        assert.deepStrictEqual(
          (yield* readPage(regular)).languages,
          feature === "ReduceAcceptLanguage" ? ["de-DE"] : ["de-DE", "de", "en"],
          feature
        )
        const first = new URL(site.url)
        assert.strictEqual(site.requests.get(`${first.host}${first.pathname}`), "de-DE,de;q=0.9", feature)
        yield* connection.send("Browser.close", {})
        assert.strictEqual(
          yield* connection.exitCode.pipe(Effect.timeout("10 seconds")),
          0,
          "clean native browser exit"
        )
      }
    }).pipe(Effect.scoped))
  it.effect("refuses assigned languages that active native reduction would alter", () =>
    Effect.gen(function*() {
      for (const feature of ["ReduceAcceptLanguage", "ReduceAcceptLanguageHTTP"]) {
        const connection = yield* launch([], undefined, {}, reductionSettings(feature))
        const { product } = yield* connection.send("Browser.getVersion", {})
        const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
        const peer = yield* BrowserContext.make(connection, { session: { persona } })
        const outcome = yield* connection.send("Xrio.createSessionContext", {
          persona,
          languages: ["de-DE", "de", "en"]
        }).pipe(Effect.result)
        assert.isTrue(Result.isFailure(outcome), feature)
        if (Result.isFailure(outcome)) assert.include(outcome.failure.message, "languages", feature)
        const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
        assert.deepStrictEqual([...browserContextIds], [peer.id], feature)
        yield* connection.send("Browser.close", {})
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
      }
    }).pipe(Effect.scoped))
  it.effect("refuses missing, malformed and binary locale packs before allocating a context", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const fixture = yield* resourceFixture()
      const connection = yield* launch(
        [],
        undefined,
        { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" },
        Browser.requestSettings,
        `${fixture.directory}/chrome`
      )
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const peer = yield* BrowserContext.make(connection, { session: { persona, languages: ["en-US", "en"] } })
      const localePack = `${fixture.directory}/locales/de.pak`
      for (const state of ["binary", "missing", "malformed"] as const) {
        yield* fileSystem.remove(localePack, { force: true })
        if (state === "malformed") yield* fileSystem.writeFileString(localePack, "not a native language pack")
        if (state === "binary") {
          const bytes = yield* fileSystem.readFile(`${fixture.source}/chrome_100_percent.pak`)
          assert.strictEqual(bytes[0], 5, "the installed image pack uses native format version 5")
          // Version 5's encoding byte is at offset four. Keep the native pack's
          // index and payload while declaring binary data rather than strings.
          bytes[4] = 0
          yield* fileSystem.writeFile(localePack, bytes)
        }
        const outcome = yield* connection.send("Xrio.createSessionContext", {
          persona,
          languages: ["de-DE", "de", "en"]
        }).pipe(Effect.result)
        assert.isTrue(Result.isFailure(outcome), `${state} pack is refused`)
        if (Result.isFailure(outcome)) assert.include(outcome.failure.message, "languages", state)
        const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
        assert.deepStrictEqual([...browserContextIds], [peer.id], state)
      }
      yield* fileSystem.remove(localePack)
      yield* fileSystem.symlink(`${fixture.source}/locales/de.pak`, localePack)
      const valid = yield* BrowserContext.make(connection, { session: { persona, languages: ["de-DE", "de", "en"] } })
      const site = yield* serve()
      const { page } = yield* readContext(valid, site)
      assert.strictEqual((yield* readText(page)).page.required, "Fülle dieses Feld aus.")
      const { page: peerPage } = yield* readContext(peer, site)
      assert.strictEqual((yield* readText(peerPage)).page.required, "Please fill out this field.")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("the browser stays responsive while a Session's locale file is blocked", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fixture = yield* resourceFixture()
      const connection = yield* launch(
        [],
        undefined,
        { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" },
        Browser.requestSettings,
        `${fixture.directory}/chrome`
      )
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const peer = yield* BrowserContext.make(connection, { session: { persona } })
      const localePack = `${fixture.directory}/locales/de.pak`
      yield* fileSystem.remove(localePack)
      const maker = yield* spawner.spawn(ChildProcess.make("mkfifo", [localePack]))
      assert.strictEqual(yield* maker.exitCode, 0, "create the delayed native file fixture")
      // The native loader rejects this FIFO without consuming bytes. A write
      // can race its reader closing; opening alone releases the blocked open.
      const opener = yield* spawner.spawn(ChildProcess.make("sh", [
        "-c",
        "sleep 2; : > \"$1\"",
        "locale-opener",
        localePack
      ], { stdout: "ignore", stderr: "ignore" }))
      const started = performance.now()
      const pending = yield* connection.send("Xrio.createSessionContext", {
        persona,
        languages: ["de-DE", "de", "en"]
      }).pipe(Effect.flip, Effect.forkChild)
      yield* Effect.sleep("100 millis")
      const response = yield* connection.send("Target.getBrowserContexts", {}, { timeout: "1 second" }).pipe(
        Effect.result
      )
      const error = yield* Fiber.join(pending)
      assert.isAtLeast(performance.now() - started, 1500, "the language command waited for the native file")
      assert.include(error.message, "languages")
      assert.strictEqual(yield* opener.exitCode, 0, "release the blocked open without writing")
      assert.isTrue(Result.isSuccess(response), "another command completes while the file is blocked")
      if (Result.isSuccess(response)) assert.deepStrictEqual([...response.success.browserContextIds], [peer.id])
      const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
      assert.deepStrictEqual([...browserContextIds], [peer.id], "the refused request allocated nothing")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
  it.effect("Session headers reach first and later navigations and every fetch scope", () =>
    Effect.gen(function*() {
      const connection = yield* launch([], undefined, { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US" })
      const { product } = yield* connection.send("Browser.getVersion", {})
      const persona = windowsSession(product.slice(product.indexOf("/") + 1)).persona
      const site = yield* serve()
      const german = yield* BrowserContext.make(connection, { session: { persona, languages: ["de-DE", "de", "en"] } })
      const english = yield* BrowserContext.make(connection, { session: { persona, languages: ["en-US", "en"] } })
      const unassigned = yield* BrowserContext.make(connection, { session: { persona } })
      const readHeaders = Effect.fn("SessionLanguages.readHeaders")(
        function*(context: BrowserContext.BrowserContext, label: string, expected: string) {
          const page = yield* Page.open(context)
          const first = new URL(`/?label=${label}`, site.url)
          yield* Page.navigate(page, first.href, { maxWait: "15 seconds" })
          assert.strictEqual(
            site.requests.get(`${first.host}${first.pathname}${first.search}`),
            expected,
            "first navigation"
          )
          const evaluation = yield* page.send("Runtime.evaluate", {
            expression: "window.readHeaderScopes()",
            awaitPromise: true,
            returnByValue: true,
            userGesture: true
          }, { timeout: "15 seconds" })
          assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
          const report = yield* Schema.decodeUnknownEffect(HeaderReport)(evaluation.result.value)
          for (const scope of scopes) assert.strictEqual(report[scope], expected, scope)
          assert.strictEqual(report.explicit, "fr-CA,fr;q=0.4", "a page's explicit header stays native")
          const next = new URL(`/next?label=${label}`, site.url)
          yield* Page.navigate(page, next.href, { maxWait: "15 seconds" })
          assert.strictEqual(
            site.requests.get(`${next.host}${next.pathname}${next.search}`),
            expected,
            "later navigation"
          )
        }
      )
      yield* Effect.all([
        readHeaders(german, "german", "de-DE,de;q=0.9,en;q=0.8"),
        readHeaders(english, "english", "en-US,en;q=0.9"),
        readHeaders(unassigned, "unassigned", "en-US,en;q=0.9")
      ], { concurrency: "unbounded" })
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
    }).pipe(Effect.scoped))
})
